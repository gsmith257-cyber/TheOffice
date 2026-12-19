// G-43's launch tests (docs/spec/10-research-and-ventures.md#funding-and-incubation). The GM's launch.tests record names,
// for each area it tested, the event on the log that shows it. control checks every named event before it writes
// anything, and then writes each new area's launch_test row with launch.tested, so a test rests on the log, never on
// the GM's word. The ventures' close sources count the rows (packages/control/ventures/sources.ts, launchUntested).
import type pg from "pg";
import { type BusinessId, type EventId, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";

export const LAUNCH_AREAS = ["checkout", "refund", "fulfillment", "support"] as const;
export type LaunchArea = (typeof LAUNCH_AREAS)[number];
// A launch.tests record: the event of each area tested, one area or more.
export type LaunchTests = Partial<Record<LaunchArea, EventId>>;

const EVENT = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
// The record at the boundary: its kind and at least one area, each naming an event id, and nothing else.
export function parseLaunchTests(rec: Record<string, unknown>): LaunchTests | null {
	const named = Object.entries(rec).filter(([k]) => k !== "kind");
	if (!named.length || named.some(([k, v]) => !LAUNCH_AREAS.includes(k as LaunchArea) || typeof v !== "string" || !EVENT.test(v))) return null;
	return Object.fromEntries(named) as LaunchTests;
}

// An action request of the business, of one kind, that the executor executed, by its action.executed event.
const executed = (entity: string, business: string, kind: string) => `select e.id, e.at, q.action from event e join action_request q on q.id = e.payload ->> 'action_request'
	where e.entity = ${entity} and e.type = 'action.executed' and q.action ->> 'business' = ${business} and q.action ->> 'kind' = '${kind}'`;
// Each area's evidence on the log for a business: the events of the kind its check reads, before the pairing with the
// checkout test's sale, as a query over `event e` whose first columns are the event's id and time. `entity` and
// `business` are SQL: bind parameters here, the business row's columns in the task opener
// (packages/control/delivery/release-tasks.ts), so the check, the GM's view and the opener read one definition.
//   checkout: the journal.posted with which control posted a charge.succeeded of the business, taken at one of the
//             business's own processor connectors (packages/control/ledger/processor.ts puts `connector/id` in it)
//   refund, fulfillment: an executed refund, an executed mail.send
//   support: the task.judged that accepted a mail.inbound task of the business
export const EVIDENCE: Record<LaunchArea, (entity: string, business: string) => string> = {
	checkout: (entity, business) => `select e.id, e.at, p.charge, p.customer, p.occurred_at from event e
	join processor_event p on e.payload ->> 'processor_event' = p.connector || '/' || p.id
	join connector c on c.id = p.connector
	where e.entity = ${entity} and e.type = 'journal.posted' and p.type = 'charge.succeeded' and p.business = ${business} and c.business = ${business}`,
	refund: (entity, business) => executed(entity, business, "refund"),
	fulfillment: (entity, business) => executed(entity, business, "mail.send"),
	support: (entity, business) => `select e.id, e.at from event e join task t on t.id = e.payload ->> 'task' join task_type y on y.id = t.task_type
	where e.entity = ${entity} and e.type = 'task.judged' and (e.payload ->> 'accepted')::boolean and y.name = 'mail.inbound' and t.business = ${business}`,
};

type Sale = { charge: string; customer: string | null; occurred_at: Date };
type Evidence = { id: EventId; at: Date; action?: Record<string, unknown> };
type Scope = { entity: LegalEntityId; business: BusinessId };
const NO_SALE = "has no checkout test's sale to belong to";

// One area's evidence row for an event of the business, or none when the event is not of the area's kind.
async function evidenceOf(db: pg.ClientBase, area: LaunchArea, evidence: EventId, x: Scope): Promise<(Evidence & Partial<Sale>) | undefined> {
	return (await db.query(`${EVIDENCE[area]("$2", "$3")} and e.id = $1`, [evidence, x.entity, x.business])).rows[0];
}

// Each area's check of its evidence row: null when it shows the area, else what it is not. The refund and the
// fulfillment are of the checkout test's sale.
const CHECKS: Record<LaunchArea, (row: Evidence | undefined, sale: Sale | null) => string | null> = {
	checkout: (row) => (row ? null : "is not the posting of a charge.succeeded at one of the business's own processor connectors"),
	refund: (row, sale) => {
		if (!sale) return NO_SALE;
		return row?.action?.charge === sale.charge ? null : "is not an executed refund of the checkout test's charge";
	},
	fulfillment: (sent, sale) => {
		if (!sale) return NO_SALE;
		if (sale.customer === null) return "has no customer to reach: the checkout test's charge names none";
		const to = sent?.action?.to as { customer?: unknown } | undefined;
		return sent && to?.customer === sale.customer && sent.at.getTime() > sale.occurred_at.getTime() ? null : "is not an executed mail.send to the checkout test's customer after its charge";
	},
	support: (row) => (row ? null : "is not the acceptance of a mail.inbound task of the business"),
};

const onFile = async (db: pg.ClientBase, business: BusinessId) =>
	(await db.query<{ area: LaunchArea; evidence: EventId }>(`select area, evidence from launch_test where business = $1 order by area collate "C"`, [business])).rows;
const saleOf = async (db: pg.ClientBase, checkout: EventId | null, x: Scope): Promise<Sale | null> => (checkout === null ? null : ((await evidenceOf(db, "checkout", checkout, x)) as Sale | undefined) ?? null);

// Checks every named area, then writes the new ones, on the caller's connection and in its transaction. An area already
// on file keeps its first event. The sale is the checkout this record names, or else the one on file. The answer is
// every tested area of the business, or each area whose event fails.
export async function recordLaunchTests(
	db: pg.ClientBase,
	x: Scope & { by: RoleId; task: TaskId | null; tests: LaunchTests; at: Instant },
): Promise<{ ok: true; tested: { area: LaunchArea; evidence: EventId }[] } | { ok: false; problems: string[] }> {
	const checkout = x.tests.checkout ?? (await db.query("select evidence from launch_test where business = $1 and area = 'checkout'", [x.business])).rows[0]?.evidence ?? null;
	const sale = await saleOf(db, checkout, x);
	const named = LAUNCH_AREAS.flatMap((area) => (x.tests[area] === undefined ? [] : [{ area, evidence: x.tests[area] as EventId }]));
	const problems: string[] = [];
	for (const { area, evidence } of named) {
		const why = CHECKS[area](await evidenceOf(db, area, evidence, x), sale);
		if (why) problems.push(`${area}: ${evidence} ${why}`);
	}
	if (problems.length) return { ok: false, problems };
	for (const { area, evidence } of named) {
		const r = await db.query("insert into launch_test (business, area, evidence, recorded_at, recorded_by) values ($1, $2, $3, $4, $5) on conflict (business, area) do nothing", [x.business, area, evidence, x.at, x.by]);
		if (r.rowCount)
			await db.query("select append_event($1, 'launch.tested', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, $5, $6)", [newId("event"), x.entity, x.business, { area, evidence }, x.by, x.task]);
	}
	return { ok: true, tested: await onFile(db, x.business) };
}

// The most candidates the view lists for one area.
export const CANDIDATES_SHOWN = 20;
export type LaunchTestsView = { tested: { area: LaunchArea; evidence: EventId }[]; sale: EventId | null; candidates: Record<LaunchArea, EventId[]> };

// The GM's query view `launch_tests` of its own venture: the areas on file, the checkout the other areas pair with (the
// one on file, else the posting of the venture's earliest sale), and for each area not on file the events its check accepts
// against that checkout, newest first. A launch.tests record of `sale` as checkout and any candidate of each other area
// passes.
export async function launchTestsView(db: pg.ClientBase, x: Scope): Promise<LaunchTestsView> {
	const tested = await onFile(db, x.business);
	const on = new Set(tested.map((t) => t.area));
	const checkout =
		tested.find((t) => t.area === "checkout")?.evidence ?? (await db.query(`${EVIDENCE.checkout("$1", "$2")} order by p.occurred_at, e.id collate "C" limit 1`, [x.entity, x.business])).rows[0]?.id ?? null;
	const sale = await saleOf(db, checkout, x);
	const candidates = {} as Record<LaunchArea, EventId[]>;
	for (const area of LAUNCH_AREAS) {
		const rows: Evidence[] = on.has(area) ? [] : (await db.query(`${EVIDENCE[area]("$1", "$2")} order by e.at desc, e.id collate "C" desc limit ${CANDIDATES_SHOWN}`, [x.entity, x.business])).rows;
		candidates[area] = rows.filter((r) => CHECKS[area](r, sale) === null).map((r) => r.id);
	}
	return { tested, sale: checkout, candidates };
}
