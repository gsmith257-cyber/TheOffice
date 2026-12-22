// Build plan PR-09 and D11 b (L88): the console's own process, the owner's web interface on its public ingress. It holds
// only the office_console pool, the Entra settings and the console key. Every owner command, and every read only control
// makes (the waiting results with their withheld values null, a withheld field, a transcript, the owner-capital limits),
// goes to control's /console routes through controlClient. It never reads the internal key, the signing key or the owner
// key, and imports nothing that opens another pool (docs/spec/adr/0001-postgres-modular-monolith.md).
//   PORT=8080 CONSOLE_HOST=console.example.com CONTROL_INTERNAL=http://control:8443 CONSOLE_KEY=<file> \
//   DATABASE_URL=postgresql://office_console@.../office ENTITY=ent_... ENTITY_TZ=America/Denver \
//   ENTRA_TENANT_ID=<tenant id> ENTRA_CLIENT_ID=<the console app's client id> ENTRA_CLIENT_SECRET=<Key Vault reference> \
//   OWNER_OBJECT_ID=<the owner's Entra object id> node main.ts
// CONSOLE_HOST is the passkeys' relying party and the sign-in's redirect host, https://<CONSOLE_HOST>/auth/callback. The
// operating policy is spec/policy/operating.launch.json, as control's main reads it.
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { LegalEntityId, RoleId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { LIVE_BANKS } from "../control/ledger/upload.ts";
import { controlClient } from "./control.ts";
import { entra } from "./entra.ts";
import { reads } from "./read.ts";
import { consoleServer } from "./server.ts";

const OPERATING = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8"));

// Every variable the console reads, and no other.
export const CONSOLE_ENV = ["PORT", "CONSOLE_HOST", "CONTROL_INTERNAL", "CONSOLE_KEY", "DATABASE_URL", "ENTITY", "ENTITY_TZ", "ENTRA_TENANT_ID", "ENTRA_CLIENT_ID", "ENTRA_CLIENT_SECRET", "OWNER_OBJECT_ID"] as const;
export type ConsoleEnv = Record<(typeof CONSOLE_ENV)[number], string>;

// The console's env from `e`, reading only CONSOLE_ENV's names, or the names that are unset.
export function consoleEnv(e: Readonly<Record<string, string | undefined>>): { ok: true; env: ConsoleEnv } | { ok: false; missing: string[] } {
	const got = CONSOLE_ENV.map((k) => [k, e[k]] as const);
	const missing = got.filter(([, v]) => !v).map(([k]) => k);
	return missing.length ? { ok: false, missing } : { ok: true, env: Object.fromEntries(got) as ConsoleEnv };
}

export class ConsoleRefused extends Error {}

// Starts the console on env.PORT. It refuses a database role other than office_console, and an entity with no owner
// role. `now` is the clock its sessions and sign-ins run on, the wall clock without one: the nightly rehearsal gives its
// offset clock. `entraAuthority` and `secureCookies` replace the tenant's v2.0 authority and HTTPS cookies only in tests.
export async function startConsole(env: ConsoleEnv, o: { get?: typeof fetch; now?: () => Instant; entraAuthority?: string; secureCookies?: boolean } = {}): Promise<{ url: string; stop(): Promise<void> }> {
	const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 8 });
	try {
		const me = (await pool.query<{ who: string; owner: RoleId | null }>("select current_user as who, (select min(id) from role where name = 'owner' and business is null) as owner")).rows[0];
		if (me?.who !== "office_console") throw new ConsoleRefused(`the console reads only as office_console, not ${me?.who}`);
		if (!me.owner) throw new ConsoleRefused("the entity has no owner role");
		const get = o.get ?? fetch;
		const entity = env.ENTITY as LegalEntityId;
		const server = consoleServer({
			entity,
			owner: me.owner,
			reads: reads(pool, entity),
			...controlClient(env.CONTROL_INTERNAL, readFileSync(env.CONSOLE_KEY, "utf8").trim(), get),
			uploadBanks: LIVE_BANKS,
			entra: entra(
				{
					authority: o.entraAuthority ?? `https://login.microsoftonline.com/${env.ENTRA_TENANT_ID}/v2.0`,
					tenantId: env.ENTRA_TENANT_ID,
					clientId: env.ENTRA_CLIENT_ID,
					clientSecret: env.ENTRA_CLIENT_SECRET,
					redirectUri: `https://${env.CONSOLE_HOST}/auth/callback`,
					ownerObjectId: env.OWNER_OBJECT_ID,
				},
				get,
			),
			rpId: env.CONSOLE_HOST,
			secureCookies: o.secureCookies ?? true,
			...(o.now ? { now: o.now } : {}),
			operating: OPERATING,
			tz: env.ENTITY_TZ,
		});
		await new Promise<void>((done) => server.listen(Number(env.PORT), done));
		return {
			url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			stop: async () => {
				await new Promise<void>((done) => server.close(() => done()));
				await pool.end();
			},
		};
	} catch (e) {
		await pool.end();
		throw e;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const parsed = consoleEnv(process.env);
	if (!parsed.ok) {
		console.error(`console: unset: ${parsed.missing.join(", ")}`);
		process.exit(2);
	}
	startConsole(parsed.env).then(
		(c) => {
			const stop = () => void c.stop().then(() => process.exit(0));
			process.once("SIGTERM", stop);
			process.once("SIGINT", stop);
		},
		(e) => {
			if (!(e instanceof ConsoleRefused)) throw e;
			console.error(`console: ${e.message}`);
			process.exit(1);
		},
	);
}
