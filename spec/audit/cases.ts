// The fixture log and the tampering cases of spec/audit/check.ts, shared with the audit job's tests, which run each case
// against the database and the job's own verification (build plan PR-09c).
import { append, type Event, GENESIS, hashOf } from "./chain.ts";

// A small day of events: a request, its approval, a capability, the provider call and the receipt.
export const FIXTURE_TYPES = ["action.requested", "approval.decided", "reservation.requested", "capability.issued", "provider.called", "action.executed", "agent.tool_called", "reservation.settled", "agent_run.finished", "audit.segment_written"];
export function fixtureLog(): Event[] {
	let log: Event[] = [];
	for (let i = 0; i < 20; i++)
		log = append(log, {
			chain: "accounting",
			id: `evt_${String(i).padStart(4, "0")}`,
			type: FIXTURE_TYPES[i % FIXTURE_TYPES.length]!,
			at: `2026-11-29T10:${String(i).padStart(2, "0")}:00Z`,
			entity: "ent_launch",
			business: "biz_a",
			actor: i % 2 ? "gm@biz_a" : "executor",
			correlation: `task_${String(i >> 2).padStart(4, "0")}`,
			causation: i === 0 ? null : `evt_${String(i - 1).padStart(4, "0")}`,
			policy_version: "pol_0001",
			external_ref: i % 5 === 4 ? `ch_${i}` : null,
			payload: { amount_cents: 1000 + i, digest: `d${i}` },
		});
	return log;
}

export const copy = (l: readonly Event[]) => l.map((e) => structuredClone(e));
export const rehashFrom = (l: Event[], from: number) => {
	for (let i = from; i < l.length; i++) {
		l[i]!.prev_hash = i === 0 ? GENESIS : l[i - 1]!.hash;
		const { hash, ...u } = l[i]!;
		l[i]!.hash = hashOf(u);
	}
	return l;
};

// Each case takes a log of at least 20 events whose first 15 are anchored in segments of 5, and returns it tampered,
// with the reason and seq the verification must report.
type Payload = { amount_cents: number };
export const TAMPERINGS: [string, (log: readonly Event[]) => Event[], string, number][] = [
	["edit a payload", (log) => { const l = copy(log); (l[6]!.payload as Payload).amount_cents = 1; return l; }, "hash_mismatch", 7],
	["edit an anchored event and rehash the rest", (log) => { const l = copy(log); (l[6]!.payload as Payload).amount_cents = 1; return rehashFrom(l, 6); }, "segment_mismatch", 7],
	["delete an event", (log) => { const l = copy(log); l.splice(9, 1); return l; }, "seq_gap", 10],
	["delete an event and renumber and rehash", (log) => { const l = copy(log); l.splice(9, 1); l.forEach((e, i) => (e.seq = i + 1)); return rehashFrom(l, 9); }, "segment_mismatch", 10],
	["swap two events", (log) => { const l = copy(log); [l[3], l[4]] = [l[4]!, l[3]!]; return l; }, "seq_gap", 4],
	["insert an event inside the anchored range", (log) => { const l = copy(log); const x = structuredClone(l[2]!); x.id = "evt_fake"; l.splice(3, 0, x); l.forEach((e, i) => (e.seq = i + 1)); return rehashFrom(l, 3); }, "segment_mismatch", 4],
	["relink an unanchored event and rehash it alone", (log) => { const l = copy(log); l[17]!.prev_hash = l[15]!.hash; const { hash, ...u } = l[17]!; l[17]!.hash = hashOf(u); return l; }, "prev_mismatch", 18],
	["roll back below the last anchor", (log) => copy(log).slice(0, 12), "missing_after_anchor", 13],
	["change the actor of an anchored event and rehash", (log) => { const l = copy(log); l[0]!.actor = "owner"; return rehashFrom(l, 0); }, "segment_mismatch", 1],
];
