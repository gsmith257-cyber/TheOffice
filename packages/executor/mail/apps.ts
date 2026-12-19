// Each business's own Microsoft 365 mail app (docs/spec/07-security.md#microsoft-365-isolation, lead decision L61 D).
// The executor serves one mail instance per m365-mail connector it serves (SERVES): the business's own Entra app and
// the shared mailbox that app's scope holds. The app's client id and secret, and the mailbox, are read from the vault
// under the connector's own scope (m365-mail/client-id, m365-mail/client-secret, m365-mail/mailbox), which the operator
// writes when the owner registers the app and creates the mailbox. A secret stays in this process's memory and is never
// logged: every reason names a reference or a connector.
//   load       the served connectors' apps, each refused with its reasons when the vault lacks a reference, its mailbox
//              is not one address, or another connector names the same app, secret or mailbox
//   transport  Graph's host: each request goes through the app whose secret it carries, the credential the executor
//              took from that connector's scope, so a call for one business never mints another business's token
//   isolation  the weekly test (G-27), once per app: its own mailbox read, every other app's mailbox and M365_DENY's
//              denied, and the mailboxes outside the tenant denied
import type pg from "pg";
import type { BusinessId, ConnectorId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Check, isolationReport } from "../../connectors/m365-mail/isolation.ts";
import { ADDRESS } from "../../connectors/m365-mail/mail.ts";
import { graphTransport, LOGIN } from "../../connectors/m365-mail/transport.ts";
import { NoResponse, type Request, type Transport } from "../connector.ts";
import { SERVES } from "../executor.ts";
import { type Vault, VaultMissing } from "../vault.ts";

// The vault references of a business's app, in the connector's scope. The connector's manifest lists all three, so the
// executor's load refuses a connector the vault lacks any of.
export const M365_CLIENT_SECRET = "m365-mail/client-secret";
export const M365_CLIENT_ID = "m365-mail/client-id";
export const M365_MAILBOX = "m365-mail/mailbox";

export type MailApp = { connector: ConnectorId; business: BusinessId; mailbox: string; clientId: string; secret: string };
export type Refused = { connector: ConnectorId; problems: string[] };

const GRAPH = "https://graph.microsoft.com";
const MINUTE_MS = 60_000;

// The apps of the m365-mail connectors the executor serves for `entity`, in connector order. A connector that shares
// its app, its secret or its mailbox with another is refused with that other, since a message for one business must
// never go through another business's app.
export async function loadMailApps(o: { pool: pg.Pool; entity: LegalEntityId; vault: Vault }): Promise<{ apps: MailApp[]; refused: Refused[] }> {
	const rows = (await o.pool.query(`select c.id, c.business from connector c join business b on b.id = c.business where b.entity = $1 and c.provider = 'm365-mail' and ${SERVES} order by c.id`, [o.entity])).rows as { id: ConnectorId; business: BusinessId }[];
	const read: (MailApp | Refused)[] = [];
	for (const r of rows) {
		const problems: string[] = [];
		const secret = async (ref: string): Promise<string> =>
			o.vault(r.id, ref).then(
				(c) => c.secret,
				(e: unknown) => {
					if (!(e instanceof VaultMissing)) throw e;
					problems.push(e.message);
					return "";
				},
			);
		const [clientSecret, clientId, box] = [await secret(M365_CLIENT_SECRET), await secret(M365_CLIENT_ID), await secret(M365_MAILBOX)];
		const mailbox = box.trim().toLowerCase();
		if (box && !ADDRESS.test(mailbox)) problems.push(`${M365_MAILBOX} is not one mail address`);
		read.push(problems.length ? { connector: r.id, problems } : { connector: r.id, business: r.business, mailbox, clientId, secret: clientSecret });
	}
	const ok = read.filter((x): x is MailApp => "secret" in x);
	const refused = read.filter((x): x is Refused => "problems" in x);
	const shared = (a: MailApp, field: "clientId" | "secret" | "mailbox") => ok.filter((b) => b !== a && b[field] === a[field]).map((b) => b.connector);
	const apps: MailApp[] = [];
	for (const a of ok) {
		const problems = [
			...shared(a, "clientId").map((b) => `its app is also ${b}'s`),
			...shared(a, "secret").map((b) => `its client secret is also ${b}'s`),
			...shared(a, "mailbox").map((b) => `its mailbox is also ${b}'s`),
		];
		if (problems.length) refused.push({ connector: a.connector, problems });
		else apps.push(a);
	}
	return { apps, refused };
}

// The executor's view of the apps, read again on each load, with the mailbox of each served connector kept for the
// effects feed's window, which is built without a database read.
export function mailApps(o: { pool: pg.Pool; entity: LegalEntityId; vault: Vault }) {
	let held: MailApp[] = [];
	async function load(): Promise<{ apps: MailApp[]; refused: Refused[] }> {
		const r = await loadMailApps(o);
		held = r.apps;
		return r;
	}
	const mailboxOf = (connector: ConnectorId): string | null => held.find((a) => a.connector === connector)?.mailbox ?? null;
	// Graph's host. Each app has its own token, minted with its own client id and secret; a request goes through the
	// app whose secret it carries. A credential no served app holds, even after the apps are read again, sends nothing.
	function transport(t: { tenant: string; now: () => number; fetchFn?: typeof fetch }): Transport {
		const byApp = new Map<string, { secret: string; transport: Transport }>();
		const of = (secret: string) => {
			const app = held.find((a) => a.secret === secret);
			if (!app) return null;
			let kept = byApp.get(app.connector);
			if (!kept || kept.secret !== secret) byApp.set(app.connector, (kept = { secret, transport: graphTransport({ tenant: t.tenant, clientId: app.clientId, now: t.now, ...(t.fetchFn ? { fetchFn: t.fetchFn } : {}) }) }));
			return kept.transport;
		};
		return {
			async send(r: Request): Promise<unknown> {
				const app = of(r.credential) ?? (await load(), of(r.credential));
				if (!app) throw new NoResponse("m365-mail: no business app the executor serves holds this credential, so the request did not leave");
				return app.send(r);
			},
		};
	}
	return { load, mailboxOf, transport, apps: () => held };
}

// A token for Graph by the client credentials grant, for the isolation test's two apps.
export async function clientToken(fetchFn: typeof fetch, tenant: string, clientId: string, secret: string): Promise<string> {
	const form = new URLSearchParams({ client_id: clientId, client_secret: secret, scope: `${GRAPH}/.default`, grant_type: "client_credentials" });
	const r = await fetchFn(`https://${LOGIN}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString(), signal: AbortSignal.timeout(MINUTE_MS) });
	if (!r.ok) throw new Error(`the token for ${clientId} was refused with ${r.status}`);
	return String(((await r.json()) as { access_token?: unknown }).access_token);
}

// The weekly isolation test's answer: the worst code of its apps, every app's checks each named for its connector, and
// each app's mailbox and code. `mailbox` lists the mailboxes tested, in connector order.
export type AppIsolation = { connector: ConnectorId; mailbox: string; code: 0 | 1 | 2 | 3 };
export type Isolation = { ok: boolean; mailbox: string; code: 0 | 1 | 2 | 3; checks: Check[]; apps: AppIsolation[] };

// A failed check (1) outranks a run the test refused (2), which outranks a result left unknown (3).
const worst = (codes: readonly (0 | 1 | 2 | 3)[]): 0 | 1 | 2 | 3 => ([1, 2, 3] as const).find((c) => codes.includes(c)) ?? 0;

// G-27, once per business app the executor serves: Graph's checks with that app's token, minted from its own client id
// and secret, and the scan app's. Each app must read its own mailbox and be denied every other app's, each mailbox
// M365_DENY names, and each outside the tenant. The Exchange RBAC rows come from the operator's PowerShell step, so the
// report carries Graph's checks only.
export async function isolation(o: {
	apps: readonly MailApp[];
	tenant: string;
	scan: { clientId: string; secret: string };
	deny: readonly string[];
	outside: readonly string[];
	scopeChangedAt: string;
	at: Instant;
	fetchFn: typeof fetch;
}): Promise<Isolation> {
	if (!o.apps.length) throw new Error("no business app to test: the executor serves no m365-mail connector with its app in the vault");
	const get = async (url: string, token: string) => {
		const r = await o.fetchFn(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(MINUTE_MS) });
		return { status: r.status, json: await r.json().catch(() => null) };
	};
	const scanToken = await clientToken(o.fetchFn, o.tenant, o.scan.clientId, o.scan.secret);
	const apps: AppIsolation[] = [];
	const checks: Check[] = [];
	for (const app of o.apps) {
		const appToken = await clientToken(o.fetchFn, o.tenant, app.clientId, app.secret);
		const deny = [...new Set([...o.apps.filter((b) => b.connector !== app.connector).map((b) => b.mailbox), ...o.deny])].filter((box) => box !== app.mailbox);
		const r = await isolationReport(get, { base: GRAPH, appToken, scanToken, mailbox: app.mailbox, deny, outside: o.outside, lastScopeChange: o.scopeChangedAt, now: new Date(Date.parse(o.at)), exchange: null });
		apps.push({ connector: app.connector, mailbox: app.mailbox, code: r.code });
		checks.push(...r.checks.map((c) => ({ ...c, check: `${app.connector}: ${c.check}` })));
	}
	const code = worst(apps.map((a) => a.code));
	return { ok: code === 0, mailbox: apps.map((a) => a.mailbox).join(", "), code, checks, apps };
}
