// The console with sample data, for a first look: a funded company with two businesses, requests that wait on the owner,
// a venture's board and an office with work on every floor. It runs on a throwaway database with a fake sign-in, holds
// no real credential, and drops the database when you stop it.
//   docker compose up -d --wait db && pnpm install && pnpm demo
import pg from "pg";
import { newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { seed } from "../board/fixture.ts";
import { harness, type Vendor } from "../harness.ts";
import { appender, morning } from "../office/browser.ts";

const w = await harness("demo");
const url = new URL(w.s.url);
url.username = "office_runner";
const runner = new pg.Pool({ connectionString: url.toString(), max: 2 });

for (const vendor of ["example-hosting", "example-search"] as const) {
	const { request } = await w.submit(vendor);
	const at = new Date().toISOString() as Instant;
	await w.a.decide({ request, approver: w.role.owner, outcome: { outcome: "approved", expires_at: w.purchase().expires_at as Instant }, at });
	await w.a.reserve({ request, at });
}
const vendors: Vendor[] = ["example-analytics", "example-search", "example-hosting", "example-backup", "example-storage"];
const waiting = [];
for (const vendor of vendors) waiting.push(await w.submit(vendor));
const acts = [
	["Confirm the search renewal the CEO escalated", 0],
	["Open the backup vendor account: packet attached", 9],
] as const;
for (const [i, [act, days]] of acts.entries())
	await w.s.admin.query(
		"insert into owner_exception (id, business, deadline, act, action_request, opened_at) values ($1, $2, now() + interval '7 days', $3, $4, now() - make_interval(days => $5))",
		[newId("owner_exception"), w.businesses[0], act, waiting[i + 1]?.request, days],
	);
await seed(w);
await morning(w, appender(w, runner));

console.log(`\nThe console is at ${w.base}\nSign in with Microsoft: a fake tenant signs you in as the fixture owner. Forms that need your passkey refuse, since the\nsample owner's passkey is not on your device. Press Ctrl+C to stop and drop the sample database.`);
await new Promise((stop) => {
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
});
await runner.end();
await w.close();
process.exit(0);
