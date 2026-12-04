// Gate G-31: control's start check. In production it exits nonzero, naming each owner decision that is missing or
// past its review date, before control serves anything.
//   DATABASE_URL=... OFFICE_ENV=production OFFICE_ENTITY=ent_... OWNER_PUBLIC_KEY=<path to PEM> [OWNER_PASSKEY=<path to JSON>] node start.ts
// OWNER_PASSKEY is the record the console's passkey page shows once the owner creates a passkey (owner-key.ts).
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import type { IsoDay } from "../../core/authority/owner-decisions.ts";
import { parsePasskey } from "../../core/authority/owner-key.ts";
import type { LegalEntityId } from "../../core/ids.ts";
import { authority } from "./authority.ts";

const env = process.env.OFFICE_ENV ?? "development";
const passkey = process.env.OWNER_PASSKEY ? parsePasskey(JSON.parse(readFileSync(process.env.OWNER_PASSKEY, "utf8"))) : null;
if (passkey && !passkey.ok) throw new Error(`OWNER_PASSKEY: ${passkey.errors.join("; ")}`);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
try {
	const a = authority({
		pool,
		entity: process.env.OFFICE_ENTITY as LegalEntityId,
		ownerKey: createPublicKey(readFileSync(process.env.OWNER_PUBLIC_KEY ?? "", "utf8")),
		ownerPasskey: passkey?.ok ? passkey.value : null,
		// The start check signs nothing.
		signingKey: generateKeyPairSync("ed25519").privateKey,
		operating: { challenge: { funding_share_of_limit_basis_bps: 0, wind_down: true, connector_data_class_change: true }, auto_approve_action_kinds: [] },
		claims: async () => new Map(),
	});
	const refusals = await a.startRefusals(env, new Date().toISOString().slice(0, 10) as IsoDay);
	console.log(refusals.length ? refusals.join("\n") : `ok: control may start in ${env}`);
	process.exitCode = refusals.length ? 1 : 0;
} finally {
	await pool.end();
}
