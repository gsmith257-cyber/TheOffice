// A week of the owner's requests, for the demo and the live script: six renewals that wait, two more approved and
// reserved, and three things only the owner can do, one of them older than 7 days.
import assert from "node:assert/strict";
import { newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Harness, Vendor } from "../harness.ts";

const WAITING: readonly Vendor[] = ["example-analytics", "example-search", "example-hosting", "example-backup", "example-storage", "example-analytics"];
export const OLD_ACT = "Open the backup vendor account: packet attached";
const ACTS = [
	[1, "Confirm the search renewal the CEO escalated", 0],
	[3, OLD_ACT, 9],
	[4, "Confirm the storage plan change made in the provider portal", 1],
] as const;

export async function week(w: Harness) {
	const waiting = [];
	for (const v of WAITING) waiting.push(await w.submit(v));
	for (const v of ["example-hosting", "example-search"] as const) {
		const { request } = await w.submit(v);
		const at = new Date().toISOString() as Instant;
		assert.ok((await w.a.decide({ request, approver: w.role.owner, outcome: { outcome: "approved", expires_at: w.purchase().expires_at as Instant }, at })).ok);
		assert.ok((await w.a.reserve({ request, at })).ok);
	}
	for (const [i, act, days] of ACTS)
		await w.s.admin.query(
			"insert into owner_exception (id, business, deadline, act, action_request, opened_at) values ($1, $2, now() + interval '7 days', $3, $4, now() - make_interval(days => $5))",
			[newId("owner_exception"), w.businesses[0], act, waiting[i]?.request, days],
		);
	return waiting;
}
