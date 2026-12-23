// The owner stop without the console (docs/spec/07-security.md#the-owner-stop, L162): the owner runs it from a checkout
// on their own machine, with control's own database URL, so it works while the console and control are down. The
// executor reads the stop from the database before each provider call, and nothing else has to run for it to hold.
//   DATABASE_URL=<control's URL> node packages/control/loop/stop.ts                         what is stopped now
//   DATABASE_URL=<control's URL> node packages/control/loop/stop.ts entity                  stop the entity
//   DATABASE_URL=<control's URL> node packages/control/loop/stop.ts portfolio               stop every entity
//   DATABASE_URL=<control's URL> node packages/control/loop/stop.ts business <name or id> [<action kind>]
//   DATABASE_URL=<control's URL> node packages/control/loop/stop.ts resume <hold id>
// It records the same owner.stop and owner.resume the console does, with no console session on them.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { StopScope } from "../../core/authority/hold.ts";
import type { ActionKind } from "../../core/authority/kinds.ts";
import type { BusinessId, HoldId, LegalEntityId, RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { authority } from "../authority/authority.ts";
import { REPO } from "../tasks/load.ts";

export type InForce = { hold: HoldId; scope: string; business: string | null; kind: string | null; since: string };
export type Report = { done: string | null; stops: InForce[]; yours: string[] };

const NAMED = "name a business of this company by its name or id";

// One command: what it did, the stops now in force, and the steps a stop leaves to the owner. Throws what it cannot do.
export async function stopCommand(pool: pg.Pool, args: readonly string[], at: Instant): Promise<Report> {
	const entities = (await pool.query("select id from entity order by id limit 2")).rows;
	if (entities.length !== 1) throw new Error(entities.length ? "this database holds more than one entity" : "this database holds no company");
	const entity = entities[0].id as LegalEntityId;
	const owner = (await pool.query("select id from role where name = 'owner' and business is null")).rows[0]?.id as RoleId | undefined;
	if (!owner) throw new Error("this company has no owner role");
	// Authority verifies signed documents with the one key and signs capabilities with the other. A stop does neither.
	const { publicKey: ownerKey, privateKey: signingKey } = generateKeyPairSync("ed25519");
	const a = authority({ pool, entity, ownerKey, signingKey, operating: JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8")), claims: async () => new Map() });
	const [act, name, kind, ...rest] = args;
	let done: string | null = null;
	if (act === "resume") {
		if (!name || kind) throw new Error("resume takes one hold id, as the list prints it");
		const mine = (await pool.query("select from hold where id = $1 and class = 'stop'", [name])).rowCount;
		if (!mine) throw new Error(`${name} is no owner stop`);
		const r = await a.releaseHold({ hold: name as HoldId, by: owner, at });
		if (!r.ok) throw new Error(r.reason === "open_suspense" ? "resume refused: a reconciliation difference is still open" : `resume refused: ${r.reason}`);
		done = `resumed ${name}`;
	} else if (act !== undefined) {
		let scope: StopScope | null = null;
		if (act === "entity" && !name) scope = { scope: "entity", entity };
		if (act === "portfolio" && !name) scope = { scope: "portfolio" };
		if (act === "business" && name && !rest.length) {
			const found = (await pool.query("select id from business where entity = $1 and (id = $2 or name = $2)", [entity, name])).rows;
			if (found.length !== 1) throw new Error(`${found.length} businesses match ${name}: ${NAMED}`);
			const business = found[0].id as BusinessId;
			scope = kind ? { scope: "action_class", business, kind: kind as ActionKind } : { scope: "business", business, except: [] };
		}
		if (!scope) throw new Error("usage: stop.ts [entity | portfolio | business <name or id> [<action kind>] | resume <hold id>]");
		const r = await a.stop({ scope, owner, at });
		if (!r.ok) throw new Error(`stop refused: ${r.reason}`);
		done = `stopped: hold ${r.value}`;
	}
	const stops = await pool.query(
		"select h.id as hold, h.scope, b.name as business, h.kind, h.placed_at from hold h left join business b on b.id = h.scope_ref where h.class = 'stop' and h.released_at is null order by h.placed_at, h.id",
	);
	const yours = await pool.query(
		"select o.act from owner_exception o join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = o.id where e.entity = $1 and e.payload ? 'stop_step' and o.cleared_at is null order by e.seq",
		[entity],
	);
	return { done, stops: stops.rows.map((s) => ({ hold: s.hold, scope: s.scope, business: s.business, kind: s.kind, since: (s.placed_at as Date).toISOString() })), yours: yours.rows.map((y) => y.act) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is unset: give control's own URL");
		const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
		try {
			console.log(JSON.stringify(await stopCommand(pool, process.argv.slice(2), new Date().toISOString() as Instant), null, "\t"));
		} finally {
			await pool.end();
		}
	} catch (e) {
		console.error(`stop: ${e instanceof Error ? e.message : String(e)}`);
		process.exitCode = 1;
	}
}
