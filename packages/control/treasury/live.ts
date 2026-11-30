// Live check for PR-05: kill the control process between reserve and settle, restart it, and check that the
// reservation ends released or settled, never open with no task. Runs on a throwaway database.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/treasury/live.ts
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { newId, type ActionRequestId, type BusinessId, type LegalEntityId, type ReservationId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { fund, scratch, world } from "./fixture.ts";
import { treasury } from "./treasury.ts";

const self = fileURLToPath(import.meta.url);
const now = () => new Date().toISOString() as Instant;

// The control process. `reserve` reserves and then waits for the bank, as control does between reserve and
// settle. `recover` is control starting up.
async function child(mode: string, url: string, entity: string, args: string[]): Promise<void> {
	const pool = new pg.Pool({ connectionString: url, max: 2 });
	const t = treasury(pool, entity as LegalEntityId);
	if (mode === "reserve") {
		const [business, actionRequest, reservation] = args as [BusinessId, ActionRequestId, ReservationId];
		const o = await t.reserve({
			key: `live/${reservation}`,
			reservation,
			actionRequest,
			business,
			vendor: "live-vendor" as VendorKey,
			category: "tools",
			ceilings: [],
			terms: { period: "once", unit_cents: 1_200, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 },
			approver: "owner",
			at: now(),
		});
		console.log(`reserved ${o.kind}`);
		setInterval(() => {}, 60_000);
		return;
	}
	console.log(JSON.stringify(await t.recover(now())));
	await pool.end();
}

function run(args: string[], killAfter?: string): Promise<string> {
	const p = spawn(process.execPath, [self, ...args], { stdio: ["ignore", "pipe", "inherit"] });
	let out = "";
	p.stdout.on("data", (d) => {
		out += d;
		if (killAfter && out.includes(killAfter)) p.kill("SIGKILL");
	});
	return once(p, "exit").then(([code, signal]) => {
		if (killAfter ? signal !== "SIGKILL" : code !== 0) throw new Error(`control process ${args[0]} ended with ${code ?? signal}: ${out}`);
		return out.trim();
	});
}

export async function live(): Promise<string[]> {
	const s = await scratch("live");
	const log: string[] = [];
	try {
		const w = await world(s);
		const biz = await w.business();
		await fund(w, 50_000, now(), false);
		const controlUrl = Object.assign(new URL(s.url), { username: "office_control" }).toString();
		const state = async (r: string) => (await s.admin.query("select state, settled_cents from reservation where id = $1", [r])).rows[0];
		for (const bankCharged of [false, true]) {
			const r = newId("reservation");
			const out = await run(["reserve", controlUrl, w.entity, biz, await w.actionRequest(biz), r], "reserved");
			if (!out.includes("reserved applied")) throw new Error(`the reservation was not applied: ${out}`);
			const killed = await state(r);
			if (killed?.state !== "open") throw new Error(`after the kill ${r} is ${killed?.state}, not open`);
			if (bankCharged)
				await s.admin.query("insert into external_transaction (id, entity, provider, provider_ref, amount_cents, posted_at) values ($1, $2, 'bank', $3, -1200, now())", [newId("external_transaction"), w.entity, r]);
			await run(["recover", controlUrl, w.entity]);
			const end = await state(r);
			const want = bankCharged ? "settled" : "released";
			if (end.state !== want) throw new Error(`after the restart ${r} is ${end.state}, not ${want}`);
			log.push(`killed after reserve, bank ${bankCharged ? "charged" : "silent"}: ${r} was open, and after the restart it is ${end.state}${end.settled_cents ? ` at ${end.settled_cents} cents` : ""}`);
		}
		const orphans = await s.admin.query(
			`select r.id from reservation r where r.state = 'open' and r.subscription is null
			and not exists (select from capability k where k.action_request = r.action_request and k.claimed_at is not null)`,
		);
		if (orphans.rowCount) throw new Error(`open reservations with no task: ${orphans.rows.map((r) => r.id).join(", ")}`);
		log.push("no reservation is left open with no task");
		return log;
	} finally {
		await s.drop();
	}
}

const [mode, ...rest] = process.argv.slice(2);
if (process.argv[1] === self) {
	if (mode === "reserve" || mode === "recover") await child(mode, rest[0] as string, rest[1] as string, rest.slice(2));
	else console.log((await live()).join("\n"));
}
