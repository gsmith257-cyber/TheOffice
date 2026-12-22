// The metric registry, gate G-44 (docs/spec/12-metrics-and-office.md#data-dictionary-entry): every metric has one
// definition, and its query is part of it. readMetrics() is the only way the console, the API and control read a
// metric, and lint.ts holds console code to it. A metric's source is a record of money, orders or the operating loop's
// own work, never the brain. This module stays free of a database driver: it takes anything with pg's query() shape.

export const SOURCES = ["ledger", "processor", "loop"] as const;
export type Source = (typeof SOURCES)[number];
// The view of spec 12's Views a metric shows in. A venture board and its API read the venture view only.
export const VIEWS = ["venture", "loop", "research"] as const;
export type View = (typeof VIEWS)[number];

export type MetricDef = {
	name: string;
	// The display name the console shows.
	label: string;
	view: View;
	definition: string;
	denominator: string;
	window: string;
	inclusion: string;
	source: Source;
	freshness: string;
	owner: string;
	unit: "count" | "cents" | "bps";
	// One row, (value bigint, as_of timestamptz), for $1 entity, $2 business, and the range [$3, $4). A null business is the
	// entity's whole company, as a company or department objective reads it: a venture metric then covers every business.
	sql: string;
};

export type Queryable = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
// A null business is the whole company.
export type Scope = { entity: string; business: string | null };
export type Reading = { metric: string; value: number; as_of: string | null; source: Source };

const OWNER = "the independent reviewer controls the definition; dashboard authors read only";
// Settled ledger postings of the business, by effective day. A day's postings count at the day's end, so a range takes
// the days from its start's up to the day before its end's: a window counts its start day's postings with that day's
// orders, and consecutive ranges never count a day twice.
const ledger = (accounts: string) => `
	select coalesce(-sum(p.amount_cents), 0)::bigint as value, max(j.effective_on)::timestamp at time zone 'UTC' as as_of
	from posting p join journal_entry j on j.id = p.entry
	where j.entity = $1 and p.business is not null and ($2::text is null or p.business = $2) and p.account in (${accounts})
	and j.effective_on >= ($3::timestamptz at time zone 'UTC')::date and j.effective_on < ($4::timestamptz at time zone 'UTC')::date`;
const sales = "select charge, occurred_at from processor_event where entity = $1 and ($2::text is null or business = $2) and type = 'charge.succeeded' and occurred_at >= $3 and occurred_at < $4";
const refunds = `select distinct on (r.charge) r.charge, r.occurred_at from processor_event r join (${sales}) s on s.charge = r.charge
	where r.entity = $1 and ($2::text is null or r.business = $2) and r.type = 'charge.refunded' and r.occurred_at < $4 order by r.charge, r.occurred_at`;
// The loop's own records, for the entity's whole company when $2 is null. A task is the entity's through its business, or
// through the task.created event that opened it, as control's briefings read it.
const taskIn = `coalesce(b.entity, (select e.entity from event e where e.type = 'task.created' and e.correlation = t.id limit 1)) = $1 and ($2::text is null or t.business = $2)`;
const acceptances = (value: string, where: string) => `select ${value} as value, max(x.recorded_at) as as_of
	from task_acceptance x join task t on t.id = x.task left join business b on b.id = t.business
	where ${where} and ${taskIn} and x.recorded_at >= $3 and x.recorded_at < $4`;
const events = (type: string, where: string, counted = "*") => `select count(${counted})::bigint as value, max(e.at) as as_of from event e
	where e.entity = $1 and ($2::text is null or e.business = $2) and e.type = '${type}' and ${where} and e.at >= $3 and e.at < $4`;
// The pipeline's stages in order. An archived idea is in none, so its move is no step forward.
const STAGE = (key: string) => `array_position(array['source', 'screen', 'model', 'simulate', 'test', 'pitch', 'incubate', 'scale'], e.payload ->> '${key}')`;
const LOOP_FRESHNESS = "as of the last record in the range: control writes each as it happens. Shown with its age.";

export const METRICS: readonly MetricDef[] = [
	{
		name: "venture.orders",
		label: "Paid orders",
		view: "venture",
		definition: "paid orders: charges the processor reports as succeeded",
		denominator: "none. It is a count.",
		window: "the range asked for; the watch trigger asks for each sufficiently sampled window",
		inclusion: "processor charge.succeeded events of this business",
		source: "processor",
		freshness: "as of the processor's last synced event. Shown with its age.",
		owner: OWNER,
		unit: "count",
		sql: `select count(*)::bigint as value, max(occurred_at) as as_of from (${sales}) s`,
	},
	{
		name: "venture.refunded_orders",
		label: "Refunded orders",
		view: "venture",
		definition: "paid orders in the range that were refunded in part or in full, by the end of the range",
		denominator: "none. It is a count.",
		window: "the range asked for",
		inclusion: "processor charge.refunded events on this business's charges",
		source: "processor",
		freshness: "as of the processor's last synced event. Shown with its age.",
		owner: OWNER,
		unit: "count",
		sql: `select count(*)::bigint as value, max(occurred_at) as as_of from (${refunds}) r`,
	},
	{
		name: "venture.refund_rate_bps",
		label: "Refund rate",
		view: "venture",
		definition: "refunded orders per paid order, in basis points, rounded down",
		denominator: "paid orders in the range; zero orders gives zero",
		window: "the range asked for",
		inclusion: "venture.orders and venture.refunded_orders over the same range",
		source: "processor",
		freshness: "as of the processor's last synced event. Shown with its age.",
		owner: OWNER,
		unit: "bps",
		sql: `select coalesce((select count(*) from (${refunds}) r) * 10000 / nullif((select count(*) from (${sales}) s), 0), 0)::bigint as value,
			greatest((select max(occurred_at) from (${sales}) s), (select max(occurred_at) from (${refunds}) r)) as as_of`,
	},
	{
		name: "venture.net_revenue",
		label: "Net revenue",
		view: "venture",
		definition: "revenue after refunds and discounts",
		denominator: "none. It is a sum.",
		window: "the range asked for, by the ledger's effective day",
		inclusion: "settled ledger postings with this business dimension on 4000 Revenue and 4900 Refunds and discounts",
		source: "ledger",
		freshness: "as of the last reconciliation. Shown with its age.",
		owner: OWNER,
		unit: "cents",
		sql: ledger("'4000', '4900'"),
	},
	{
		name: "venture.contribution",
		label: "Contribution",
		view: "venture",
		definition: "net revenue after refunds and discounts, minus attributable delivery, payment fees, acquisition and inference",
		denominator: "none. It is a sum. Per-subscriber variants divide by active subscribers.",
		window: "a sufficiently sampled window, as defined in research, or the range asked for",
		// Spec 12's example definition also subtracts support. The chart of accounts has no support account yet, so support
		// costs are not in it until one exists.
		inclusion: "settled ledger postings with this business dimension on 4000, 4900, 5000 Fulfillment, 5100 Payment fees, 5200 Acquisition and 5300 Inference; support has no ledger account yet",
		source: "ledger",
		freshness: "as of the last reconciliation. Shown with its age.",
		owner: OWNER,
		unit: "cents",
		sql: ledger("'4000', '4900', '5000', '5100', '5200', '5300'"),
	},
	// The operating loop's metrics, which the improvement backlog's items move (docs/spec/14-operating-loop.md#improvement-loop).
	{
		name: "loop.adhoc_runs",
		label: "Adhoc runs",
		view: "loop",
		definition: "runs of adhoc work, which no registered task type fits",
		denominator: "none. It is a count.",
		window: "the range asked for, by the run's start",
		inclusion: "agent runs of tasks recorded as adhoc work in this entity, and this business's when one is asked for",
		source: "loop",
		freshness: LOOP_FRESHNESS,
		owner: OWNER,
		unit: "count",
		sql: `select count(*)::bigint as value, max(a.started_at) as as_of from agent_run a join adhoc_work w on w.task = a.task join task t on t.id = a.task
			where w.entity = $1 and ($2::text is null or t.business = $2) and a.started_at >= $3 and a.started_at < $4`,
	},
	{
		name: "loop.l3_run_share_bps",
		label: "Runs at L3",
		view: "loop",
		definition: "judged runs at L3 per judged run, in basis points, rounded down: the loop's main efficiency measure",
		denominator: "runs judged at any automation level in the range; zero runs gives zero",
		window: "the range asked for, by the acceptance's time",
		inclusion: "acceptances of runs that carry the task type's level, for tasks of this entity, and of this business when one is asked for",
		source: "loop",
		freshness: LOOP_FRESHNESS,
		owner: OWNER,
		unit: "bps",
		sql: acceptances("coalesce(count(*) filter (where x.level = 'L3') * 10000 / nullif(count(*), 0), 0)::bigint", "x.level is not null"),
	},
	{
		name: "loop.watchdog_alerts",
		label: "Watchdog alerts",
		view: "loop",
		definition: "watchdog alerts raised, each raise counted once",
		denominator: "none. It is a count.",
		window: "the range asked for, by the alert's event time",
		inclusion: "watchdog.alert events in state open for this entity, and this business when one is asked for",
		source: "loop",
		freshness: LOOP_FRESHNESS,
		owner: OWNER,
		unit: "count",
		sql: events("watchdog.alert", "e.payload ->> 'state' = 'open'"),
	},
	{
		name: "loop.rejected_results",
		label: "Rejected results",
		view: "loop",
		definition: "results their acceptance rejected, by a check, a reviewer or a person",
		denominator: "none. It is a count.",
		window: "the range asked for, by the acceptance's time",
		inclusion: "acceptances recorded as not accepted, for tasks of this entity, and of this business when one is asked for",
		source: "loop",
		freshness: LOOP_FRESHNESS,
		owner: OWNER,
		unit: "count",
		sql: acceptances("count(*)::bigint", "not x.accepted"),
	},
	{
		name: "loop.task_type_incidents",
		label: "Task type incidents",
		view: "loop",
		definition: "money and data incidents recorded against task types",
		denominator: "none. It is a count.",
		window: "the range asked for, by the event time",
		inclusion: "task_type.demoted events that name an incident, which every incident records, for this entity, and this business when one is asked for",
		source: "loop",
		freshness: LOOP_FRESHNESS,
		owner: OWNER,
		unit: "count",
		sql: events("task_type.demoted", "e.payload ->> 'incident' is not null"),
	},
	// The research pipeline's metrics, which the Research lead's objectives name (docs/spec/10-research-and-ventures.md).
	{
		name: "research.ideas_advanced",
		label: "Ideas moved forward",
		view: "research",
		definition: "later pipeline stages that ideas reached, each on the evidence that stage asks for. An idea counts once for each stage, however often it goes back and returns. Archiving an idea is no move forward",
		denominator: "none. It is a count.",
		window: "the range asked for, by the move's time",
		inclusion: "idea.moved events of this entity whose new stage is later than the old one, and this business's when one is asked for",
		source: "loop",
		freshness: LOOP_FRESHNESS,
		owner: OWNER,
		unit: "count",
		sql: events("idea.moved", `${STAGE("to")} > ${STAGE("from")}`, "distinct (e.payload ->> 'idea', e.payload ->> 'to')"),
	},
	{
		name: "research.hypotheses_settled",
		label: "Hypotheses settled",
		view: "research",
		definition: "experiments the independent reviewer graded, passed or failed: each one validated or rejected its hypothesis",
		denominator: "none. It is a count.",
		window: "the range asked for, by the grade's time",
		inclusion: "experiment.graded events of this entity, and this business's when one is asked for",
		source: "loop",
		freshness: LOOP_FRESHNESS,
		owner: OWNER,
		unit: "count",
		sql: events("experiment.graded", "true"),
	},
];

// What makes a registry wrong. A definition is data, so the check runs on what it holds, whatever its type says.
export function checkRegistry(defs: readonly { name: string; source: string; [k: string]: unknown }[]): string[] {
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const d of defs) {
		if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(d.name) || d.name.length > 64) problems.push(`${d.name}: bad_name`);
		if (seen.has(d.name)) problems.push(`${d.name}: duplicate_name`);
		seen.add(d.name);
		if (d.source === "brain") problems.push(`${d.name}: brain_source`);
		else if (!(SOURCES as readonly string[]).includes(d.source)) problems.push(`${d.name}: unknown_source ${d.source}`);
		if (!(VIEWS as readonly unknown[]).includes(d.view)) problems.push(`${d.name}: unknown_view ${d.view}`);
		for (const k of ["label", "definition", "denominator", "window", "inclusion", "freshness", "owner", "sql"]) if (typeof d[k] !== "string" || !(d[k] as string).trim()) problems.push(`${d.name}: missing ${k}`);
	}
	return problems;
}

export const metricNamed = (name: string): MetricDef | undefined => METRICS.find((m) => m.name === name);

const reading = (m: MetricDef, value: unknown, as_of: unknown): Reading => ({ metric: m.name, value: Number(value), as_of: as_of === null ? null : new Date(as_of as string).toISOString(), source: m.source });

// One metric for one venture over [from, to). Cumulative to a time is from -infinity.
export async function readMetric(q: Queryable, name: string, scope: Scope, from: string, to: string): Promise<Reading> {
	const m = metricNamed(name);
	if (!m) throw new Error(`no registered metric ${name}`);
	const row = (await q.query(m.sql, [scope.entity, scope.business, from, to])).rows[0]!;
	return reading(m, row.value, row.as_of);
}

// Every registered metric of one view as of a time, in registry order: a venture board and the API read the venture
// view. One query: each definition gives one row, so their cross join is one row with a value and an as-of per metric.
export async function readMetrics(q: Queryable, scope: Scope, at: string, view: View): Promise<Reading[]> {
	const defs = METRICS.filter((m) => m.view === view);
	const from = defs.map((m, i) => `(${m.sql}) m${i} (v${i}, a${i})`).join(",\n");
	const row = (await q.query(`select * from ${from}`, [scope.entity, scope.business, "-infinity", at])).rows[0]!;
	return defs.map((m, i) => reading(m, row[`v${i}`], row[`a${i}`]));
}

// The one writer of the `metric` table that key results and improvement items name: each registered metric by its
// name, with its definition, all of them unless names are given. A name the registry lacks is an error, so the table
// never gains a name that has no query.
export async function syncRegistry(q: Queryable, names: readonly string[] = METRICS.map((m) => m.name)): Promise<void> {
	const defs = names.map((n) => metricNamed(n) ?? n);
	const missing = defs.filter((d) => typeof d === "string");
	if (missing.length) throw new Error(`no registered metric ${missing.join(", ")}`);
	const ms = defs as MetricDef[];
	await q.query("insert into metric (name, description) select * from unnest($1::text[], $2::text[]) on conflict (name) do nothing", [ms.map((m) => m.name), ms.map((m) => m.definition)]);
}

// A key result's latest stored reading at or before `asOf` (docs/spec/16-objectives-and-delivery.md#objectives), as a
// lateral subquery for a caller's join: the one place outside control that names metric_reading.
export const latestReadingSql = (metric: string, entity: string, business: string, asOf: string) =>
	`select value, as_of from metric_reading r where r.metric = ${metric} and r.entity = ${entity} and r.business is not distinct from ${business} and r.as_of <= ${asOf} order by r.as_of desc, r.recorded_at desc limit 1`;
