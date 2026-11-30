// Check the audit reference model: every tampering case is caught with the right
// reason, a restore rebuilds the anchored tail, and the one known blind spot stays
// documented.   node spec/audit/check.ts
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { append, canonical, chainFor, deleteAllowed, GENESIS, hashOf, purge, restore, segments, transcriptAction, verify, type Event } from "./chain.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const policy = JSON.parse(readFileSync(join(root, "spec/policy/operating.launch.json"), "utf8"));
const retention: number = policy.audit.transcript_retention_days;

const errors: string[] = [];
const expect = (name: string, ok: boolean, detail = "") => {
	if (!ok) errors.push(`${name}${detail ? `: ${detail}` : ""}`);
};

// A small day of events: a request, its approval, a capability, the provider call and the receipt.
let log: Event[] = [];
const types = ["action.requested", "approval.decided", "reservation.requested", "capability.issued", "provider.called", "action.executed", "agent.tool_called", "reservation.settled", "agent_run.finished", "audit.segment_written"];
for (let i = 0; i < 20; i++)
	log = append(log, {
		chain: "accounting",
		id: `evt_${String(i).padStart(4, "0")}`,
		type: types[i % types.length],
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
const segs = segments(log.slice(0, 15), 5); // events 1 to 15 anchored, 16 to 20 not yet
const copy = (l: Event[]) => l.map((e) => structuredClone(e));
const rehashFrom = (l: Event[], from: number) => {
	for (let i = from; i < l.length; i++) {
		l[i].prev_hash = i === 0 ? GENESIS : l[i - 1].hash;
		const { hash, ...u } = l[i];
		l[i].hash = hashOf(u);
	}
	return l;
};

// 1. Canonical form.
expect("canonical sorts keys", canonical({ b: 1, a: [2, { d: null, c: true }] }) === '{"a":[2,{"c":true,"d":null}],"b":1}');
expect("canonical sorts keys by code point, as the database does, not by UTF-16 code unit", canonical({ "😀": 1, "！": 2 }) === '{"！":2,"😀":1}');
for (const bad of [1.5, Number.NaN, undefined, 2 ** 60])
	expect(`canonical rejects ${String(bad)}`, (() => { try { canonical(bad); return false; } catch { return true; } })());
{
	const { hash, ...unsigned } = log[0];
	expect("key order does not change the hash", hashOf({ ...unsigned, payload: { digest: "d0", amount_cents: 1000 } }) === hash);
}

// Golden vector: any implementation of the chain must reproduce these two hashes for the
// fixture log above, every envelope field included. A second implementation in Python matched
// them on 29 November 2026. The database test hashes stored fixture rows with these values.
expect("golden hash of event 1", log[0].hash === "7efd5f9c69af3077a67648da97ccec339eab2588a546b185fa19199fbcce5bac", log[0].hash);
expect("golden head after event 20", log[19].hash === "42835bc8d0e6ac054c04124d9f6b46bba5a6a78532efb327e9772d2171b58e2c", log[19].hash);

// 2. An intact log verifies.
expect("intact log verifies", verify(log, segs) === null, JSON.stringify(verify(log, segs)));

// 3. Each tampering case is caught with its reason.
const cases: [string, () => Event[], string, number][] = [
	["edit a payload", () => { const l = copy(log); (l[6].payload as any).amount_cents = 1; return l; }, "hash_mismatch", 7],
	["edit an anchored event and rehash the rest", () => { const l = copy(log); (l[6].payload as any).amount_cents = 1; return rehashFrom(l, 6); }, "segment_mismatch", 7],
	["delete an event", () => { const l = copy(log); l.splice(9, 1); return l; }, "seq_gap", 10],
	["delete an event and renumber and rehash", () => { const l = copy(log); l.splice(9, 1); l.forEach((e, i) => (e.seq = i + 1)); return rehashFrom(l, 9); }, "segment_mismatch", 10],
	["swap two events", () => { const l = copy(log); [l[3], l[4]] = [l[4], l[3]]; return l; }, "seq_gap", 4],
	["insert an event inside the anchored range", () => { const l = copy(log); const x = structuredClone(l[2]); x.id = "evt_fake"; l.splice(3, 0, x); l.forEach((e, i) => (e.seq = i + 1)); return rehashFrom(l, 3); }, "segment_mismatch", 4],
	["relink an unanchored event and rehash it alone", () => { const l = copy(log); l[17].prev_hash = l[15].hash; const { hash, ...u } = l[17]; l[17].hash = hashOf(u); return l; }, "prev_mismatch", 18],
	["roll back below the last anchor", () => copy(log).slice(0, 12), "missing_after_anchor", 13],
	["change the actor of an anchored event and rehash", () => { const l = copy(log); l[0].actor = "owner"; return rehashFrom(l, 0); }, "segment_mismatch", 1],
];
for (const [name, make, reason, seq] of cases) {
	const br = verify(make(), segs);
	expect(`caught: ${name}`, br?.reason === reason && br?.seq === seq, `got ${JSON.stringify(br)}, want ${reason} at ${seq}`);
}

// 4. A segment set with a hole, or a segment whose head disagrees with its events, is a break.
expect("segment gap is caught", verify(log, [segs[0], segs[2]])?.reason === "segment_gap");
{
	const bad = segs.map((x) => structuredClone(x));
	bad[1].head_hash = bad[0].head_hash;
	const br = verify(log, bad);
	expect("segment head mismatch is caught", br?.reason === "segment_mismatch" && br.seq === 10, JSON.stringify(br));
}

// 5. A restore that lost anchored events rebuilds them from the segments.
const rolledBack = copy(log).slice(0, 8);
const rebuilt = restore(rolledBack, segs);
expect("restore rebuilds to the last anchor", rebuilt.length === 15 && verify(rebuilt, segs) === null, `length ${rebuilt.length}`);

// 6. Known blind spot: a rewrite after the last anchor, rehashed, passes verification.
// Provider reconciliation (gate G-71) is the control for this window, and
// audit.segment_minutes bounds it.
const tail = copy(log);
(tail[17].payload as any).amount_cents = 1;
rehashFrom(tail, 17);
expect("the unanchored-tail blind spot is still a blind spot, so the spec's claim stays true", verify(tail, segs) === null);
expect("the next segment anchors whatever the log holds then", verify(tail, segments(tail, 5)) === null && verify(log, segments(tail, 5))?.reason === "segment_mismatch");

// 7. Retention: the general chain drops old events at a segment boundary and verifies on
// from the anchored checkpoint, with or without the expired segments.
{
	const { log: kept, checkpoint } = purge(log, segs, 10);
	expect("a purged chain verifies from its checkpoint", kept.length === 10 && verify(kept, segs, checkpoint) === null, JSON.stringify(verify(kept, segs, checkpoint)));
	expect("it still verifies after the purged segments expire", verify(kept, segs.slice(2), checkpoint) === null, JSON.stringify(verify(kept, segs.slice(2), checkpoint)));
	const wrong = { seq: 10, hash: log[3].hash };
	expect("a checkpoint that disagrees with its segment is caught", verify(kept, segs, wrong)?.reason === "checkpoint_mismatch");
	expect("a checkpoint the retained log does not follow is caught", verify(kept, segs.slice(2), wrong)?.reason === "prev_mismatch");
	const edited = copy(kept);
	(edited[2].payload as any).amount_cents = 1;
	expect("tampering after a purge is still caught", verify(edited, segs, checkpoint)?.reason === "hash_mismatch");
	expect("a purge can only cut at a segment boundary", (() => { try { purge(log, segs, 12); return false; } catch (e) { return /not the end of a segment/.test(String(e)); } })());
	const inside = { seq: 12, hash: log[11].hash };
	expect("a checkpoint inside a segment is caught", verify(log.slice(12), segs, inside)?.reason === "checkpoint_mismatch", JSON.stringify(verify(log.slice(12), segs, inside)));
	expect("a restore rebuilds a purged chain from its checkpoint", verify(restore(kept.slice(0, 2), segs, checkpoint), segs, checkpoint) === null && restore(kept.slice(0, 2), segs, checkpoint).length === 5);
}
{
	const types: string[] = policy.audit.accounting_event_types;
	expect("a listed type goes to the accounting chain", chainFor("reservation.settled", false, types) === "accounting");
	expect("a provider call with a money rail goes to the accounting chain", chainFor("provider.called", true, types) === "accounting");
	expect("a tool call goes to the general chain", chainFor("agent.tool_called", false, types) === "general");
	expect("a provider call with no money rail goes to the general chain", chainFor("provider.called", false, types) === "general");
	expect("retention runs transcripts, general, accounting", policy.audit.transcript_retention_days <= policy.audit.general_retention_days && policy.audit.general_retention_days <= policy.audit.accounting_retention_days);
}

// 8. Transcript retention follows the policy.
expect("policy transcript retention is 30 days", retention === 30, String(retention));
expect("a 10-day-old transcript cannot be deleted", !deleteAllowed(10, false, retention));
expect(`a transcript is purged on day ${retention}`, transcriptAction(retention, false, retention) === "purge");
expect("a held transcript survives its retention", transcriptAction(retention + 10, true, retention) === "keep" && !deleteAllowed(retention + 10, true, retention));
expect("a released transcript past retention is purged", transcriptAction(retention + 10, false, retention) === "purge");

console.log(errors.length ? errors.join("\n") : `ok: ${cases.length} tampering cases caught, restore rebuilds the anchored tail, one documented blind spot, retention follows policy`);
process.exit(errors.length ? 1 : 0);
