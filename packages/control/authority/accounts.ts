// The account directory's command and reads (docs/spec/07-security.md#provider-accounts-belong-to-the-owner): the owner
// says an account at a provider can be recovered, or no longer can. Only this command gives a connector its
// owner_recoverable_verified_at (G-24), which the executor and incubation read (core/connector/directory.ts).
import type pg from "pg";
import { manifestFor, manifests } from "../../core/connector/account.ts";
import { DIRECTORY, type DirectoryRow, recorded, standing } from "../../core/connector/directory.ts";
import { type Manifest, parseManifest } from "../../core/connector/manifest.ts";
import { type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type OwnerSession, withSession } from "./authority.ts";

// Where an account stands: the owner has said nothing yet, can recover it, or has lost it.
export type Standing = { state: "waiting" | "recoverable" | "lost"; said_at: Instant | null; renews_on: string | null };
export type AccountView = Standing & {
	provider: string;
	vendor: string;
	owner_login: string;
	recovery_email: string;
	// Each business with a connector at the provider that is not revoked, and where its own account stands.
	businesses: (Standing & { id: string; name: string })[];
};
export type Confirmation = { provider: string; business: string | null; recoverable: boolean; renews_on: string | null; owner: RoleId; at: Instant; session?: OwnerSession };
export type ConfirmRefusal = "not_owner" | "unknown_provider" | "no_connector" | "bad_date";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (s: string) => DAY.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
// Every Resource Manager manifest runs under the one subscription, which `azure` names, and the public releases read has no
// account.
const held = (m: Manifest) => !m.provider.startsWith("azure-") && !m.account.owner_login.startsWith("none");

export type AccountsConfig = { pool: pg.Pool; entity: LegalEntityId; manifestFor?: (provider: string) => unknown; manifests?: () => unknown[] };
export function accountDirectory(cfg: AccountsConfig) {
	const { pool, entity } = cfg;
	const known = (): Manifest[] =>
		(cfg.manifests ?? manifests)().flatMap((raw) => {
			const m = parseManifest(raw);
			return m.ok && held(m.value) ? [m.value] : [];
		});
	const latest = async (): Promise<DirectoryRow[]> => (await pool.query(DIRECTORY, [entity])).rows;
	const says = (r: DirectoryRow | undefined): Standing =>
		r ? { state: r.recoverable ? "recoverable" : "lost", said_at: new Date(r.confirmed_at).toISOString() as Instant, renews_on: r.renews_on } : { state: "waiting", said_at: null, renews_on: null };

	return {
		// A pitch partner's manifest with the date of the owner's login there: its venture's own account opens under it.
		manifests: async (): Promise<(provider: string) => unknown> => {
			const rows = await latest();
			return (provider) => recorded((cfg.manifestFor ?? manifestFor)(provider), rows, null);
		},

		// Every provider the company has a login at, the ones that wait on the owner first.
		list: async (): Promise<AccountView[]> => {
			const [rows, used] = await Promise.all([
				latest(),
				pool.query("select distinct k.provider, b.id, b.name from connector k join business b on b.id = k.business where b.entity = $1 and k.state <> 'revoked' order by b.name, b.id", [entity]).then((r) => r.rows),
			]);
			return known()
				.map((m) => ({
					provider: m.provider,
					vendor: m.vendor,
					owner_login: m.account.owner_login,
					recovery_email: m.account.recovery_email,
					...says(standing(rows, m.provider, null)),
					businesses: used.filter((u) => u.provider === m.provider).map((u) => ({ id: u.id as string, name: u.name as string, ...says(standing(rows, m.provider, u.id)) })),
				}))
				.sort((a, b) => Number(a.state === "recoverable") - Number(b.state === "recoverable") || b.businesses.length - a.businesses.length || (a.provider < b.provider ? -1 : 1));
		},

		// The owner's word on one account, on the event with their session. The executor holds a lost account's calls from
		// the next one on, and a later word replaces it.
		confirm: async (x: Confirmation): Promise<{ ok: true; value: null } | { ok: false; reason: ConfirmRefusal }> => {
			const m = known().find((k) => k.provider === x.provider);
			if (!m) return { ok: false, reason: "unknown_provider" };
			if (x.renews_on !== null && !isDay(x.renews_on)) return { ok: false, reason: "bad_date" };
			const c = await pool.connect();
			try {
				await c.query("begin");
				await c.query("select lock_chain_heads()");
				const refused: ConfirmRefusal | null = !(await c.query("select from role where id = $1 and name = 'owner'", [x.owner])).rowCount
					? "not_owner"
					: x.business !== null && !(await c.query("select from connector k join business b on b.id = k.business where b.entity = $1 and b.id = $2 and k.provider = $3", [entity, x.business, m.provider])).rowCount
						? "no_connector"
						: null;
				if (refused) {
					await c.query("rollback");
					return { ok: false, reason: refused };
				}
				await c.query(
					"insert into account_directory (entity, provider, business, recoverable, owner_login, recovery_email, machine_identity, vault_refs, renews_on, confirmed_by, confirmed_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
					[entity, m.provider, x.business, x.recoverable, m.account.owner_login, m.account.recovery_email, m.auth.method, [...m.auth.secrets], x.renews_on, x.owner, x.at],
				);
				await c.query("select append_event($1, 'account.confirmed', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, $5)", [
					newId("event"),
					entity,
					x.business,
					{ provider: m.provider, business: x.business, recoverable: x.recoverable, renews_on: x.renews_on, ...withSession(x.session) },
					x.owner,
				]);
				await c.query("commit");
				return { ok: true, value: null };
			} catch (e) {
				await c.query("rollback");
				throw e;
			} finally {
				c.release();
			}
		},
	};
}
export type AccountDirectory = ReturnType<typeof accountDirectory>;
