// The cycles whose work runs outside control's process (docs/spec/14-operating-loop.md#cycles): an agent's report, or
// the audit job's own events. control still records every run, and only control may write cycle_run (07's who-writes
// table): at the run's planned time it records cycle.started and opens the agent's task, and once the report or the
// audit job's events land it records the run's output, on time or late. A run whose output never lands is the
// watchdog's to record missed at its deadline. The daily bank reconciliation runs here too, in control.
import pg from "pg";
import type { LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { bookInference } from "../ledger/inference.ts";
import { type Ctx, openSuspense } from "../ledger/ledger.ts";
import { type OfferOf, postProcessorEvents, releaseHoldbacks } from "../ledger/processor.ts";
import type { IsoDate } from "../ledger/statement.ts";
import { addDays, dayOf } from "./cycles.ts";

const iso = (t: number) => new Date(t).toISOString() as Instant;
// The month before a local day, YYYY-MM.
export const monthBefore = (day: string): string => addDays(`${day.slice(0, 7)}-01`, -1).slice(0, 7);

// One agent cycle: the task type its run opens, for which owner, with what input, and the cycle's output from the
// task's report.
export type AgentCycle = {
	type: string;
	kind: string;
	owner(business: string | null): Promise<string | null>;
	input(business: string | null, planned: number): Promise<object>;
	output(report: Record<string, unknown>, task: string): object;
};
export type Opener = (o: { type: string; entity: string; business: string | null; owner: string; creator: null; input: unknown; deadline: string }) => Promise<{ ok: true; task: string } | { ok: false; reason: string; message: string }>;

// The run's task: the one of its type, business and deadline, which is the run's own deadline.
async function taskOf(db: pg.Pool, a: AgentCycle, business: string | null, deadline: number): Promise<string | null> {
	const r = await db.query("select t.id from task t join task_type tt on tt.id = t.task_type where tt.name = $1 and t.business is not distinct from $2::text and t.deadline = $3 order by t.id limit 1", [a.type, business, iso(deadline)]);
	return r.rows[0] ? String(r.rows[0].id) : null;
}

// Opens the run's task once, due at the run's deadline. A business or role with no owner opens nothing.
export async function openAgentTask(db: pg.Pool, entity: LegalEntityId, open: Opener, a: AgentCycle, business: string | null, planned: number, deadline: number): Promise<string | null> {
	const had = await taskOf(db, a, business, deadline);
	if (had) return had;
	const owner = await a.owner(business);
	if (!owner) return null;
	const r = await open({ type: a.type, entity, business, owner, creator: null, input: await a.input(business, planned), deadline: iso(deadline) });
	if (!r.ok) throw new Error(`the ${a.type} task was refused: ${r.reason}: ${r.message}`);
	return r.task;
}

// The run's output once its task's report of the type's kind has landed, else null.
export async function agentOutput(db: pg.Pool, a: AgentCycle, business: string | null, deadline: number): Promise<object | null> {
	const r = await db.query(
		`select t.id as task, r.body from task_report r join task t on t.id = r.task join task_type tt on tt.id = t.task_type
		where tt.name = $1 and t.business is not distinct from $2::text and t.deadline = $3 and r.kind = $4 order by r.recorded_at desc, r.n desc limit 1`,
		[a.type, business, iso(deadline), a.kind],
	);
	const row = r.rows[0];
	return row ? a.output(row.body as Record<string, unknown>, String(row.task)) : null;
}

// The audit job's runs, read from its events, since office_audit writes no cycle_run. A segments run writes
// audit.segment_written; a verify run writes one verdict per chain; a purge run writes transcript.purged for each
// transcript it purges, and nothing when none is due, so its run is complete once no transcript past retention is left
// unpurged and unheld.
export async function auditOutput(db: pg.Pool, entity: LegalEntityId, cycle: string, planned: number, deadline: number, at: number, retentionDays: number): Promise<object | null> {
	if (cycle === "audit.segment") {
		const r = await db.query("select payload ->> 'blob' as blob from event where entity = $1 and type = 'audit.segment_written' and at >= $2 and at < $3 order by seq limit 1", [entity, iso(planned), iso(deadline)]);
		return r.rows[0] ? { segment: String(r.rows[0].blob) } : null;
	}
	if (cycle === "audit.verification") {
		const v = (
			await db.query(
				`select distinct on (payload ->> 'chain') type, payload from event where entity = $1 and type in ('audit.verified', 'audit.chain_broken') and at >= $2 and at < $3
				order by payload ->> 'chain', seq desc`,
				[entity, iso(planned), iso(deadline)],
			)
		).rows;
		if (v.length < 2) return null;
		const broken = v.filter((x) => x.type === "audit.chain_broken").map((x) => `audit.chain_broken ${x.payload.chain} ${x.payload.seq} ${x.payload.reason}`);
		const unexplained = (await db.query("select external_ref from event where entity = $1 and type = 'effect.unexplained' and at >= $2 and at < $3 order by seq", [entity, iso(planned), iso(deadline)])).rows.map((x) => `effect.unexplained ${x.external_ref}`);
		return { verified: broken.length === 0, findings: [...broken, ...unexplained] };
	}
	if (cycle === "transcript.purge") {
		const cutoff = iso(planned - retentionDays * 86_400_000);
		const r = (
			await db.query(
				`with past as (select a.id from agent_run a where a.entity = $1 and a.finished_at < $2 and a.transcript_sha256 is not null),
				purged as (select payload ->> 'run' as run from event where entity = $1 and type = 'transcript.purged'),
				held as (select h.payload ->> 'run' as run from event h where h.entity = $1 and h.type = 'transcript.held'
					and not exists (select from event x where x.entity = $1 and x.type = 'transcript.released' and x.payload ->> 'run' = h.payload ->> 'run' and x.payload ->> 'hold' = h.payload ->> 'hold'))
				select (select count(*)::int from past where id not in (select run from purged) and id not in (select run from held)) as due,
					(select count(*)::int from past where id in (select run from held) and id not in (select run from purged)) as held,
					(select count(*)::int from event where entity = $1 and type = 'transcript.purged' and at >= $3 and at <= $4) as purged`,
				[entity, cutoff, iso(planned), iso(at)],
			)
		).rows[0];
		return r.due === 0 ? { purged: r.purged, held: r.held } : null;
	}
	return null;
}

// The daily reconcile (reconciliation.daily). It first posts each processor event the executor stored and control has
// not posted, then releases each holdback due by `at`, both under the processor connector manifest's dispute window
// `disputeDays` (05's receipts and holdbacks), then books what runs on an API key cost to the end of the previous local
// day (05's paid inference), on a session of their own, since each posts in its own transaction. Its output: the statement lines of the run's previous local day that the import matched to a chain, and every item open
// in suspense, each with its owner and deadline. The bank import itself matches each line as it arrives
// (packages/control/ledger importStatement).
export async function reconciled(db: pg.Pool, ctx: Ctx, x: { planned: number; at: Instant; tz: string; offerOf: OfferOf; disputeDays: number }): Promise<{ matched: number; suspense: object[] }> {
	const { entity } = ctx;
	const day = addDays(dayOf(x.planned, x.tz), -1);
	const c = await db.connect();
	try {
		await postProcessorEvents(c, ctx, x.offerOf, x.disputeDays);
		await releaseHoldbacks(c, ctx, x.at, x.offerOf, x.disputeDays);
		await bookInference(c, ctx, day as IsoDate, x.tz);
	} finally {
		c.release();
	}
	const m = await db.query(
		`select count(*)::int as n from statement_line l where l.entity = $1 and l.posted_on = $2::date
		and not exists (select from event e where e.entity = $1 and e.type = 'suspense.opened' and e.payload ->> 'item' = l.key)`,
		[entity, day],
	);
	const suspense = (await openSuspense(db as unknown as pg.ClientBase, entity)).map((s) => ({ item: s.item, amount: s.amount, owner: s.owner, deadline: s.deadline }));
	return { matched: m.rows[0].n, suspense };
}
