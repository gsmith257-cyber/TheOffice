// Cases for the accountability chain. Each one states a rule from docs/spec/14-operating-loop.md, "Accountability".
// `failures` runs every case against an implementation of followups.ts: this model when run directly, and the port in
// packages/core/accountability from its own test, so the model and the port answer each case the same way.
//   node spec/loop/check.ts
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import * as model from "./followups.ts";
import type { FollowUp, KeyResult, Org, Policy, Renewal, Task, Ticket } from "./followups.ts";

export type Implementation = Pick<typeof model, "detect" | "escalate" | "open" | "pace">;

const p: Policy = JSON.parse(readFileSync(new URL("../policy/operating.launch.json", import.meta.url), "utf8")).accountability;
const t = (h: number) => new Date(Date.parse("2026-12-07T00:00:00Z") + h * 3_600_000).toISOString();
const withDirector: Org = { gmOf: { "biz-1": "gm-1" }, directorOf: { "biz-1": "dir-1" }, deptLead: { research: "research-lead" }, ceo: "ceo", owner: "owner" };
const launch: Org = { ...withDirector, directorOf: { "biz-1": null } };
const task = (over: Partial<Task>): Task => ({
	id: "task-1", scope: { business: "biz-1" }, priority: "P1", state: "open", createdAt: t(0), deadline: t(72), lastProgressAt: null, leaseMinutes: 60, ...over,
});
const kr = (over: Partial<KeyResult>): KeyResult => ({
	id: "kr-1", owner: "gm-1", baseline: 0, target: 10, current: 5, startAt: t(0), deadline: t(400), objectiveDeadline: t(400), lastDataAt: t(199), ...over,
});
const none = { tasks: [] as Task[], tickets: [] as Ticket[], keyResults: [] as KeyResult[], renewals: [] as Renewal[] };
const renewal = (over: Partial<Renewal>): Renewal => ({ id: "sub-1", above: "dir-1", by: "deadline", decision: "renew", ...over });

export function failures({ detect, escalate, open, pace }: Implementation): { cases: number; failures: string[] } {
	const failures: string[] = [];
	let cases = 0;
	const expect = (name: string, got: unknown, want: unknown) => {
		cases++;
		if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
	};
	const kinds = (snap: typeof none, org: Org, at: string) => detect(snap, org, p, at).map((f) => `${f.kind}:${f.item}:${f.accountable}`);

	expect("a P1 task unclaimed for 3 hours is not yet flagged", kinds({ ...none, tasks: [task({})] }, launch, t(3)), []);
	expect("a P1 task unclaimed past its limit goes to the GM", kinds({ ...none, tasks: [task({})] }, launch, t(5)), ["unassigned:task-1:gm-1"]);
	expect("a P0 task is flagged after 15 minutes", kinds({ ...none, tasks: [task({ priority: "P0" })] }, launch, t(0.5)), ["unassigned:task-1:gm-1"]);
	expect("a department task goes to its lead", kinds({ ...none, tasks: [task({ scope: { department: "research" } })] }, launch, t(5)), ["unassigned:task-1:research-lead"]);
	expect("the company's own task goes to the CEO", kinds({ ...none, tasks: [task({ scope: { company: true } })] }, launch, t(5)), ["unassigned:task-1:ceo"]);
	expect(
		"a claimed task with no progress for two leases is stalled",
		kinds({ ...none, tasks: [task({ state: "claimed", lastProgressAt: t(1) })] }, launch, t(3.5)),
		["stalled:task-1:gm-1"],
	);
	expect("a claimed task past its deadline is stalled", kinds({ ...none, tasks: [task({ state: "claimed", lastProgressAt: t(80), deadline: t(72) })] }, launch, t(80.2)), [
		"stalled:task-1:gm-1",
	]);
	const five = [1, 2, 3, 4, 5].map((i) => task({ id: `task-${i}` }));
	expect(
		"five unclaimed P1 tasks in one venture raise a capacity follow-up for the GM",
		kinds({ ...none, tasks: five }, launch, t(5)).filter((k) => k.startsWith("capacity")),
		["capacity:biz-1:gm-1"],
	);
	expect(
		"an overdue ticket goes to the GM",
		kinds({ ...none, tickets: [{ id: "tkt-1", business: "biz-1", state: "in_progress", dueAt: t(4) }] }, launch, t(5)),
		["overdue_ticket:tkt-1:gm-1"],
	);
	expect("a closed ticket past its due time is not flagged", kinds({ ...none, tickets: [{ id: "tkt-1", business: "biz-1", state: "closed", dueAt: t(4) }] }, launch, t(5)), []);
	expect("a key result on pace is not flagged", kinds({ ...none, keyResults: [kr({})] }, launch, t(200)), []);
	expect("a key result behind pace past the grace period goes to its owner", kinds({ ...none, keyResults: [kr({ current: 2 })] }, launch, t(200)), [
		"objective_at_risk:kr-1:gm-1",
	]);
	expect("no at-risk call inside the grace period, even 24 points behind", kinds({ ...none, keyResults: [kr({ current: 0, lastDataAt: t(95) })] }, launch, t(96)), []);
	expect(
		"the grace period is a share of the objective's time, so a key result due before its objective ends waits for it",
		[t(150), t(250)].map((at) => kinds({ ...none, keyResults: [kr({ current: 0, deadline: t(200), objectiveDeadline: t(800), lastDataAt: at })] }, launch, at)),
		[[], ["objective_at_risk:kr-1:gm-1"]],
	);
	expect("a key result whose target is below its baseline is judged the same way", pace(kr({ baseline: 20, target: 10, current: 15 }), t(200)), { progress: 0.5, elapsed: 0.5 });
	expect(
		"a key result due before its objective started has used all its time, and one that moved away from its target is behind by the distance",
		[pace(kr({ startAt: t(100), deadline: t(50) }), t(200)), pace(kr({ current: -5 }), t(100))],
		[{ progress: 0.5, elapsed: 1 }, { progress: -0.5, elapsed: 0.25 }],
	);
	expect("a key result due before its objective started is at risk once the grace has passed", kinds({ ...none, keyResults: [kr({ startAt: t(100), deadline: t(50) })] }, launch, t(200)), [
		"objective_at_risk:kr-1:gm-1",
	]);
	expect("a key result with stale data is flagged for data, not pace", kinds({ ...none, keyResults: [kr({ current: 0, lastDataAt: t(0) })] }, launch, t(200)), [
		"objective_no_data:kr-1:gm-1",
	]);

	expect("a renewal the notice deadline renewed goes to the role above the subscription's accountable role", kinds({ ...none, renewals: [renewal({})] }, withDirector, t(0)), [
		"undecided_renewal:sub-1:dir-1",
	]);
	expect("a cancellation the notice deadline gave stands, and opens no follow-up", kinds({ ...none, renewals: [renewal({ decision: "cancel" })] }, withDirector, t(0)), []);
	expect(
		"a role's decision after the default clears it, whether it keeps the renewal or cancels",
		kinds({ ...none, renewals: [renewal({ by: "role" }), renewal({ id: "sub-2", by: "role", decision: "cancel" })] }, withDirector, t(0)),
		[],
	);

	const f = { kind: "stalled" as const, item: "task-1", accountable: "gm-1", priority: "P1" as const };
	const fu = open(f, [], withDirector, p, t(0), "fup-1");
	expect("a follow-up starts with the accountable role and a due time", [fu.accountable, fu.level, fu.dueAt], ["gm-1", 0, t(24)]);
	expect("an acted-on follow-up does not escalate", escalate({ ...fu, acted: true }, withDirector, p, t(30), "P1"), null);
	expect("a follow-up inside its due time does not escalate", escalate(fu, withDirector, p, t(10), "P1"), null);
	const up1 = escalate(fu, withDirector, p, t(25), "P1") as FollowUp;
	expect("a GM who does not act is escalated to the director", [up1.accountable, up1.level], ["dir-1", 1]);
	const up2 = escalate(up1, withDirector, p, t(50), "P1") as FollowUp;
	expect("a director who does not act is escalated to the CEO", [up2.accountable, up2.level], ["ceo", 2]);
	const up3 = escalate(up2, withDirector, p, t(75), "P1") as FollowUp;
	expect("a CEO who does not act is escalated to the owner", up3.accountable, "owner");
	expect("at the owner, a follow-up becomes an owner exception", escalate(up3, withDirector, p, t(100), "P1"), "owner_exception");
	const atLaunch = escalate(open(f, [], launch, p, t(0), "fup-2"), launch, p, t(25), "P1") as FollowUp;
	expect("with no director, a GM who does not act goes to the CEO", atLaunch.accountable, "ceo");
	const history: FollowUp[] = [fu, { ...fu, id: "fup-0", openedAt: t(-48) }];
	expect("a third follow-up on the same item inside the window opens a level up", open(f, history, withDirector, p, t(1), "fup-3").accountable, "dir-1");
	return { cases, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const r = failures(model);
	console.log(r.failures.length ? r.failures.join("\n") : `ok: ${r.cases} accountability chain cases pass`);
	process.exit(r.failures.length ? 1 : 0);
}
