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

// The sale a checkout test names: the journal.posted with which control posted a charge.succeeded of the business, taken
// at one of the business's own processor connectors (packages/control/ledger/processor.ts puts `connector/id` in it).
const SALE = `select p.charge, p.customer, p.occurred_at from event e
	join processor_event p on e.payload ->> 'processor_event' = p.connector || '/' || p.id
	join connector c on c.id = p.connector
	where e.id = $1 and e.entity = $2 and e.type = 'journal.posted' and p.type = 'charge.succeeded' and p.business = $3 and c.business = $3`;
// An action request of the business, of one kind, that the executor executed, by its action.executed event.
const EXECUTED = `select e.at, q.action from event e join action_request q on q.id = e.payload ->> 'action_request'
	where e.id = $1 and e.entity = $2 and e.type = 'action.executed' and q.action ->> 'business' = $3 and q.action ->> 'kind' = $4`;
// An accepted mail.inbound task of the business, by its task.judged event.
const SUPPORT = `select from event e join task t on t.id = e.payload ->> 'task' join task_type y on y.id = t.task_type
	where e.id = $1 and e.entity = $2 and e.type = 'task.judged' and (e.payload ->> 'accepted')::boolean and y.name = 'mail.inbound' and t.business = $3`;

type Sale = { charge: string; customer: string | null; occurred_at: Date };
type Scope = { entity: LegalEntityId; business: BusinessId };
type Check = (db: pg.ClientBase, evidence: EventId, x: Scope, sale: Sale | null) => Promise<string | null>;
const executed = async (db: pg.ClientBase, evidence: EventId, x: Scope, kind: string) =>
	(await db.query<{ at: Date; action: Record<string, unknown> }>(EXECUTED, [evidence, x.entity, x.business, kind])).rows[0];
const NO_SALE = "has no checkout test's sale to belong to";

// Each area's check of its event: null when the event shows the area, else what it is not. The refund and the
// fulfillment are of the checkout test's sale: the one this record names, or else the one on file.
const CHECKS: Record<LaunchArea, Check> = {
	checkout: async (_db, _evidence, _x, sale) => (sale ? null : "is not the posting of a charge.succeeded at one of the business's own processor connectors"),
	refund: async (db, evidence, x, sale) => {
		if (!sale) return NO_SALE;
		return (await executed(db, evidence, x, "refund"))?.action.charge === sale.charge ? null : "is not an executed refund of the checkout test's charge";
	},
	fulfillment: async (db, evidence, x, sale) => {
		if (!sale) return NO_SALE;
		if (sale.customer === null) return "has no customer to reach: the checkout test's charge names none";
		const sent = await executed(db, evidence, x, "mail.send");
		const to = sent?.action.to as { customer?: unknown } | undefined;
		return sent && to?.customer === sale.customer && sent.at.getTime() > sale.occurred_at.getTime() ? null : "is not an executed mail.send to the checkout test's customer after its charge";
	},
	support: async (db, evidence, x) => ((await db.query(SUPPORT, [evidence, x.entity, x.business])).rowCount ? null : "is not the acceptance of a mail.inbound task of the business"),
};

// Checks every named area, then writes the new ones, on the caller's connection and in its transaction. An area already
// on file keeps its first event. The answer is every tested area of the business, or each area whose event fails.
export async function recordLaunchTests(
	db: pg.ClientBase,
	x: Scope & { by: RoleId; task: TaskId | null; tests: LaunchTests; at: Instant },
): Promise<{ ok: true; tested: { area: LaunchArea; evidence: EventId }[] } | { ok: false; problems: string[] }> {
	const checkout = x.tests.checkout ?? (await db.query("select evidence from launch_test where business = $1 and area = 'checkout'", [x.business])).rows[0]?.evidence ?? null;
	const sale: Sale | null = checkout === null ? null : ((await db.query<Sale>(SALE, [checkout, x.entity, x.business])).rows[0] ?? null);
	const named = LAUNCH_AREAS.flatMap((area) => (x.tests[area] === undefined ? [] : [{ area, evidence: x.tests[area] as EventId }]));
	const problems: string[] = [];
	for (const { area, evidence } of named) {
		const why = await CHECKS[area](db, evidence, x, sale);
		if (why) problems.push(`${area}: ${evidence} ${why}`);
	}
	if (problems.length) return { ok: false, problems };
	for (const { area, evidence } of named) {
		const r = await db.query("insert into launch_test (business, area, evidence, recorded_at, recorded_by) values ($1, $2, $3, $4, $5) on conflict (business, area) do nothing", [x.business, area, evidence, x.at, x.by]);
		if (r.rowCount)
			await db.query("select append_event($1, 'launch.tested', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, $5, $6)", [newId("event"), x.entity, x.business, { area, evidence }, x.by, x.task]);
	}
	const tested = (await db.query(`select area, evidence from launch_test where business = $1 order by area collate "C"`, [x.business])).rows;
	return { ok: true, tested };
}
