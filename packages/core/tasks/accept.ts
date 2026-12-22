// How a result is accepted (docs/spec/14-operating-loop.md#task-types, gate G-34). The output schema comes first, and a
// result that fails it is rejected with no reviewer call. Then the task type's acceptance decides: a deterministic
// check, a reviewer model on every L1 run and on a sampled share at L2 and L3, or a person. An adhoc result always goes
// to the reviewer. A reviewer who is the claimant is refused.
import { compareVersions } from "../library/library.ts";
import { type LadderPolicy, type Level, sampled } from "./ladder.ts";
import type { Registry, TaskType, Tier } from "./registry.ts";
import { validate } from "./schema.ts";

export type Verdict =
	| { via: "schema"; accepted: false; reason: string }
	// A result of a task type whose output the library holds, without a search record that acceptResult accepts (G-81).
	| { via: "library"; accepted: false; reason: string }
	| { via: "check"; accepted: boolean; reason: string | null }
	| { via: "reviewer"; accepted: boolean; reason: string | null; reviewer: string; draw: number | null }
	// An unsampled L2 or L3 run that passed its schema, with the draw that left it out of the sample.
	| { via: "sample"; accepted: true; reason: null; draw: number }
	| { via: "person"; waiting_on: string }
	// A result a reviewer model accepts, with no reviewer at hand: control parks the run and opens a REVIEW_TYPE task, and
	// the reviewer run's verdict records the acceptance (docs/spec/14-operating-loop.md#task-types). `accepted` is null:
	// the run is neither accepted nor rejected yet.
	| { via: "awaiting_review"; accepted: null; tier: Tier; draw: number | null };

export type Reviewer = (x: { type: TaskType; input: unknown; output: unknown }) => Promise<{ reviewer: string; accepted: boolean; reason: string | null }>;
export class SelfReview extends Error {}

// The task type a reviewer run answers, and its verdict on the run its input names.
export const REVIEW_TYPE = "reviewer.acceptance";
export type ReviewInput = { run: string; task_type: string; tier: Tier; draw_bps?: number; input: string; output: string };
export type ReviewVerdict = { run: string; accepted: boolean; reason: string };

// The deterministic checks, by the name a task-type file gives in acceptance.check. Each returns why it rejects, or null.
type Check = (input: unknown, output: unknown, registry: Pick<Registry, "types">) => string | null;
export const CHECKS: Record<string, Check> = {
	// The GM's report states the business's recorded state, and plans only registered task types or adhoc work.
	"venture.daily_report": (input, output, registry) => {
		const i = input as { state: string };
		const o = output as { state: string; tasks_planned: { task_type: string }[] };
		if (o.state !== i.state) return `the report's state is ${o.state}, and the business is ${i.state}`;
		const unknown = o.tasks_planned.map((t) => t.task_type).filter((t) => t !== "adhoc" && !registry.types.has(t));
		return unknown.length ? `the report plans unregistered task types: ${unknown.join(", ")}` : null;
	},
	// A ticket's fix names its own ticket, adds a regression test that failed before the fix and passes after it, and has
	// green CI (docs/spec/16-objectives-and-delivery.md#development).
	"ticket.fix": (input, output) => {
		const i = input as { ticket: string };
		const o = output as { ticket: string; failed_before: boolean; passed_after: boolean; ci: string };
		if (o.ticket !== i.ticket) return `the report is about ${o.ticket}, and the task fixes ${i.ticket}`;
		if (!o.failed_before || !o.passed_after) return "the regression test must fail before the fix and pass after it";
		return o.ci === "green" ? null : `CI on the pull request is ${o.ci}, not green`;
	},
	// A triage names its task's ticket, and a duplicate names the ticket it duplicates. Migration 0066 accepts it only once
	// the ticket left `new`: the report alone moves nothing. So it is for the fix and the verification below.
	"ticket.triage": (input, output) => {
		const i = input as { ticket: string };
		const o = output as { ticket: string; move: string; duplicate_of?: string };
		if (o.ticket !== i.ticket) return `the report is about ${o.ticket}, and the task triages ${i.ticket}`;
		if (o.duplicate_of === i.ticket) return "a ticket is not its own duplicate";
		return (o.move === "duplicate") === (o.duplicate_of !== undefined) ? null : "a duplicate, and only a duplicate, names the ticket it duplicates";
	},
	// An inbox report answers for each item its task names, once, as done or as left with a reason, and for no other. control
	// then holds `done` against the records (packages/control/tasks/inbox.ts).
	inbox: (input, output) => {
		const { items } = input as { items: string[] };
		const o = output as { done: string[]; left: { item: string }[] };
		const said = [...o.done, ...o.left.map((x) => x.item)];
		const missing = items.filter((i) => !said.includes(i));
		if (missing.length) return `the report says nothing of ${missing.join(", ")}`;
		const twice = said.filter((i, n) => said.indexOf(i) !== n);
		if (twice.length) return `the report names ${twice.join(", ")} twice`;
		const other = said.filter((i) => !items.includes(i));
		return other.length ? `the task never named ${other.join(", ")}` : null;
	},
	// A review is about its task's ticket. Approved or not, it is met once control holds the signed review (0076).
	"ticket.review": (input, output) => {
		const i = input as { ticket: string };
		const o = output as { ticket: string };
		return o.ticket === i.ticket ? null : `the report is about ${o.ticket}, and the task reviews ${i.ticket}`;
	},
	// A verification is about its task's ticket. A failed check reopens it, so either result decides the ticket.
	"ticket.verify": (input, output) => {
		const i = input as { ticket: string };
		const o = output as { ticket: string };
		return o.ticket === i.ticket ? null : `the report is about ${o.ticket}, and the task verifies ${i.ticket}`;
	},
	// A self-hosted tool's upgrade plan upgrades the task's tool to the latest release the version check found, takes a
	// backup first and rolls back by restoring it (docs/spec/18-venture-infrastructure.md#self-hosted-internal-tools).
	"self_hosted.upgrade": (input, output) => {
		const i = input as { tool: string; latest: string };
		const o = output as { tool: string; version: string; backup_first: boolean; restore_rollback: boolean };
		if (o.tool !== i.tool) return `the plan upgrades ${o.tool}, and the task is ${i.tool}'s`;
		if (o.version !== i.latest) return `the plan upgrades to ${o.version}, and the latest release is ${i.latest}`;
		return o.backup_first && o.restore_rollback ? null : "the plan must take a backup first and name the restore as its rollback";
	},
	// A subscription review's note is about the task's subscription. A renewal review is answered only by its role's
	// decision, never by a note: control opens it as the subscription becomes renewal_due and cancels it in the
	// transaction of the decision, the notice deadline's included, so it is open exactly while the subscription waits for
	// that decision, and this check refuses its every note (docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses).
	"subscription.review": (input, output) => {
		const i = input as { subscription: string; reason: string };
		const o = output as { subscription: string };
		if (o.subscription !== i.subscription) return `the note is about ${o.subscription}, and the task reviews ${i.subscription}`;
		return i.reason === "renewal" ? "a renewal review is answered by its role's decision, not by a note" : null;
	},
	// A simulation report is on the task's idea and model record, and its rerun is another run than its base run
	// (docs/spec/10-research-and-ventures.md#the-research-team). control checks the runs themselves when it is filed.
	"research.simulation_report": (input, output) => {
		const i = input as { idea: string; model: string };
		const o = output as { idea: string; model: string; base_run: string; rerun: string };
		if (o.idea !== i.idea || o.model !== i.model) return `the report is on ${o.idea} and ${o.model}, and the task names ${i.idea} and ${i.model}`;
		return o.rerun === o.base_run ? "the rerun names the base run itself" : null;
	},
	// An update task moves its venture to the item's newest approved version, or a newer one approved since
	// (docs/spec/19-company-library.md#versions-and-instances). With no approved successor to a withdrawn version, it
	// waits, and the update job opens a new task once one is approved. Migration 0039 accepts it only once the venture's
	// newest instance is at that version: the report alone moves nothing.
	"library.update": (input, output) => {
		const i = input as { item: string; to?: string };
		const o = output as { item: string; version: string };
		if (o.item !== i.item) return `the report is about ${o.item}, and the task updates ${i.item}`;
		if (i.to === undefined) return "no approved version replaces the withdrawn one yet";
		return compareVersions(o.version, i.to) >= 0 ? null : `the venture moved to ${o.version}, and the newest approved version is ${i.to}`;
	},
	// A reviewer's verdict is on the run its task reviews, and no other.
	"review.verdict": (input, output) => {
		const i = input as ReviewInput;
		const o = output as ReviewVerdict;
		return o.run === i.run ? null : `the verdict is on ${o.run}, and the task reviews ${i.run}`;
	},
};

// review: the reviewer model as a port, which tests give; null where a reviewer run decides, so a result the reviewer
// must see comes back awaiting review.
export async function judge(x: { type: TaskType; level: Level; input: unknown; output: unknown; claimant: string; policy: LadderPolicy; registry: Registry; draw(): number; review: Reviewer | null }): Promise<Verdict> {
	const bad = validate(x.type.output.schema, x.output);
	if (bad.length) return { via: "schema", accepted: false, reason: bad.join("; ") };
	const a = x.type.acceptance;
	if (a.kind === "check") {
		const reason = CHECKS[a.check]!(x.input, x.output, x.registry);
		return { via: "check", accepted: reason === null, reason };
	}
	if (a.kind === "person") return { via: "person", waiting_on: a.role };
	const draw = x.level === "L1" ? null : x.draw();
	if (!x.type.adhoc && draw !== null && !sampled(x.level, draw, x.policy)) return { via: "sample", accepted: true, reason: null, draw };
	if (!x.review) return { via: "awaiting_review", accepted: null, tier: a.tier, draw };
	const r = await x.review({ type: x.type, input: x.input, output: x.output });
	if (r.reviewer === x.claimant) throw new SelfReview(`${x.claimant} may not accept its own result`);
	return { via: "reviewer", accepted: r.accepted, reason: r.reason, reviewer: r.reviewer, draw };
}
