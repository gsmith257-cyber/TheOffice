// The metric registry, gate G-44 (docs/spec/12-metrics-and-office.md#data-dictionary-entry): every metric has one
// definition, and its query is part of it. readMetrics() is the only way the console, the API and control read a
// metric, and lint.ts holds console code to it. A metric's source is a record of money or orders, never the brain.
// This module stays free of a database driver: it takes anything with pg's query() shape.

export const SOURCES = ["ledger", "processor"] as const;
export type Source = (typeof SOURCES)[number];

export type MetricDef = {
	name: string;
	// The display name the console shows.
	label: string;
	definition: string;
	denominator: string;
	window: string;
	inclusion: string;
	source: Source;
	freshness: string;
	owner: string;
	unit: "count" | "cents" | "bps";
	// One row, (value bigint, as_of timestamptz), for $1 entity, $2 business, and the range [$3, $4).
	sql: string;
};

export type Queryable = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
export type Scope = { entity: string; business: string };
export type Reading = { metric: string; value: number; as_of: string | null; source: Source };

const OWNER = "the independent reviewer controls the definition; dashboard authors read only";
// Settled ledger postings of the business, by effective day. A day's postings count at the day's end, so a range takes
// the days from its start's up to the day before its end's: a window counts its start day's postings with that day's
// orders, and consecutive ranges never count a day twice.
const ledger = (accounts: string) => `
	select coalesce(-sum(p.amount_cents), 0)::bigint as value, max(j.effective_on)::timestamp at time zone 'UTC' as as_of
	from posting p join journal_entry j on j.id = p.entry
	where j.entity = $1 and p.business = $2 and p.account in (${accounts})
	and j.effective_on >= ($3::timestamptz at time zone 'UTC')::date and j.effective_on < ($4::timestamptz at time zone 'UTC')::date`;
const sales = "select charge, occurred_at from processor_event where entity = $1 and business = $2 and type = 'charge.succeeded' and occurred_at >= $3 and occurred_at < $4";
const refunds = `select distinct on (r.charge) r.charge, r.occurred_at from processor_event r join (${sales}) s on s.charge = r.charge
	where r.entity = $1 and r.business = $2 and r.type = 'charge.refunded' and r.occurred_at < $4 order by r.charge, r.occurred_at`;

export const METRICS: readonly MetricDef[] = [
	{
		name: "venture.orders",
		label: "Paid orders",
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

// Every registered metric for one venture as of a time, in registry order: what the console and the API show. One
// query: each definition gives one row, so their cross join is one row with a value and an as-of per metric.
export async function readMetrics(q: Queryable, scope: Scope, at: string): Promise<Reading[]> {
	const from = METRICS.map((m, i) => `(${m.sql}) m${i} (v${i}, a${i})`).join(",\n");
	const row = (await q.query(`select * from ${from}`, [scope.entity, scope.business, "-infinity", at])).rows[0]!;
	return METRICS.map((m, i) => reading(m, row[`v${i}`], row[`a${i}`]));
}

// A key result's latest stored reading at or before `asOf` (docs/spec/16-objectives-and-delivery.md#objectives), as a
// lateral subquery for a caller's join: the one place outside control that names metric_reading.
export const latestReadingSql = (metric: string, entity: string, business: string, asOf: string) =>
	`select value, as_of from metric_reading r where r.metric = ${metric} and r.entity = ${entity} and r.business is not distinct from ${business} and r.as_of <= ${asOf} order by r.as_of desc, r.recorded_at desc limit 1`;
