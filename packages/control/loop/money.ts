// The daily money invariant check (docs/spec/14-operating-loop.md#watchdog, gate G-15). The live treasury rows must
// pass core's checkInvariants, and they must equal the state that replaying the entity's treasury events through
// core's apply gives, so a row someone changed by hand fails even when it stays consistent. Read-only, on the caller's
// connection.
import type pg from "pg";
import type { LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { CATEGORIES, parsePolicy, type Policy } from "../../core/treasury/policy.ts";
import { apply, checkInvariants, emptyState, EVENT_TYPES, parseEvent, type State } from "../../core/treasury/treasury.ts";
import { stateOn } from "../treasury/treasury.ts";

// The state the entity's treasury events give, each applied under the policy version it names. An event on the chain
// was applied when it was written, so one that no longer applies is a problem too.
export async function replay(c: pg.ClientBase, entity: LegalEntityId): Promise<{ state: State; problems: string[] }> {
	const rows = (
		await c.query(
			`select e.type, e.payload, e.policy_version, p.document from event e join policy_version p on p.id = e.policy_version
			where e.entity = $1 and e.type = any($2) order by e.seq`,
			[entity, EVENT_TYPES],
		)
	).rows;
	const policies = new Map<string, Policy>();
	const problems: string[] = [];
	let state = emptyState();
	for (const r of rows) {
		let p = policies.get(r.policy_version);
		if (!p) {
			const parsed = parsePolicy(r.document);
			if (!parsed.ok) return { state, problems: [`policy version ${r.policy_version} does not parse: ${parsed.errors.join("; ")}`] };
			p = parsed.value;
			policies.set(r.policy_version, p);
		}
		const e = parseEvent({ type: r.type, ...r.payload });
		if (!e.ok) {
			problems.push(`${r.type} ${r.payload?.id} does not parse: ${e.errors.join("; ")}`);
			continue;
		}
		const next = apply(state, p, e.value);
		if (next.outcome.kind !== "applied") problems.push(`${r.type} ${e.value.id} replays as ${next.outcome.kind === "rejected" ? next.outcome.reason : next.outcome.kind}`);
		state = next.state;
	}
	return { state, problems };
}

const time = (t: string | null) => (t === null ? null : Date.parse(t));

// Where the rows differ from the replayed state, field by field.
export function differences(rows: State, replayed: State): string[] {
	const out: string[] = [];
	const same = (what: string, a: unknown, b: unknown) => {
		if (a !== b) out.push(`${what}: ${String(a)} in the rows, ${String(b)} replayed`);
	};
	same("cleared", rows.cleared, replayed.cleared);
	same("reserve share", rows.reserveShare, replayed.reserveShare);
	same("limit basis", rows.limitBasis, replayed.limitBasis);
	same("feed as of", time(rows.feedAsOf), time(replayed.feedAsOf));
	for (const k of CATEGORIES) {
		same(`envelope ${k}`, rows.envelopes[k], replayed.envelopes[k]);
		same(`cut ${k}`, rows.cuts[k], replayed.cuts[k]);
	}
	const maps = <V>(what: string, a: ReadonlyMap<unknown, V>, b: ReadonlyMap<unknown, V>, show: (v: V | undefined) => string) => {
		for (const k of new Set([...a.keys(), ...b.keys()])) same(`${what} ${String(k)}`, show(a.get(k)), show(b.get(k)));
	};
	maps("ceiling", rows.ceilings, replayed.ceilings, (v) => (v ? `${v.used}/${v.limit}` : "none"));
	maps("obligation", rows.obligations, replayed.obligations, (v) => String(v ?? "none"));
	maps("suspense", rows.suspense, replayed.suspense, (v) => String(v ?? "none"));
	maps("reservation", rows.reservations, replayed.reservations, (v) => (v ? String(v.amount) : "none"));
	return out;
}

// Every problem the check finds, or none.
export async function moneyProblems(c: pg.ClientBase, entity: LegalEntityId, at: Instant): Promise<string[]> {
	const { state, policy } = await stateOn(c, entity, at);
	const r = await replay(c, entity);
	return [...checkInvariants(state, policy).map((p) => `invariant: ${p}`), ...r.problems, ...differences(state, r.state)];
}
