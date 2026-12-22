// A seat acts as one agent's session does: at control's /tool, with a run of its role's task that the runner's ledger
// started, so what the night does through it is what a real session can do.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { loadTaskTypes } from "../packages/control/tasks/load.ts";
import { ACCOUNT, Refused, type SeatPorts, seats } from "./seat.ts";

const types = loadTaskTypes().types;
const NOW = "2027-01-04T08:00:00.000Z";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
type Call = { run: string; key: string; tool: string; input: Record<string, unknown> };

// A seat over a stand-in control, whose tools `answers` gives, with the tasks it opened, the runs it started and ended,
// and the calls it made.
function world(o: { waiting?: string; items?: string[]; started?: boolean; opens?: { ok: false; reason: string }; answers?: Record<string, (input: Record<string, unknown>) => unknown>; status?: number } = {}) {
	const seen = { asked: [] as unknown[][], opened: [] as Record<string, unknown>[], started: [] as Record<string, unknown>[], finished: [] as Record<string, unknown>[], calls: [] as Call[], urls: [] as string[] };
	const answers: NonNullable<typeof o.answers> = { query: () => ({ waiting: [], settled: [] }), ...o.answers };
	const p: SeatPorts = {
		q: async (_sql, args) => (seen.asked.push(args as unknown[]), o.waiting ? [{ id: o.waiting, input: { items: o.items ?? [] } }] : []),
		ledger: {
			start: async (r: never) => (seen.started.push(r), o.started ?? true),
			finish: async (r: never) => void seen.finished.push(r),
		} as unknown as SeatPorts["ledger"],
		types,
		entity: "ent_a",
		now: () => NOW,
		open: async (x) => (seen.opened.push(x), o.opens ?? { ok: true, task: "task_new" }),
		control: "http://control.example",
		fetch: (async (url: string, init: { body: string }) => {
			const c = JSON.parse(init.body) as Call;
			seen.urls.push(url);
			seen.calls.push(c);
			const a = answers[c.tool]?.(c.input);
			return new Response(JSON.stringify(a instanceof Refused ? { ok: false, refused: a.reason, message: a.message } : { ok: true, result: a ?? {} }), { status: o.status ?? 200 });
		}) as unknown as typeof fetch,
	};
	return { sit: seats(p), seen };
}
const INBOX = { type: "gm.inbox", role: "role_gm", business: "biz_a" };

test("W6: a seat takes the role's own waiting task, and its run holds the type's tools, its budget and the key every call carries", async () => {
	const { sit, seen } = world({ waiting: "task_waiting", answers: { decide: () => ({ request: "req_a" }) } });
	const got = await sit(INBOX, async (s) => ({ task: s.task, answer: await s.decide("req_a", { outcome: "approved" }) }));
	assert.deepEqual(got, { task: "task_waiting", answer: { request: "req_a" } });
	assert.deepEqual(seen.asked, [["gm.inbox", "role_gm", "biz_a"]], "it looks for a task of that type, role and business");
	assert.deepEqual(seen.opened, [], "a waiting task is taken, and no second one opens");
	const type = types.get("gm.inbox")!;
	const run = seen.started[0]!;
	assert.deepEqual([run.task, run.role, run.business, run.tools, run.estimate_bps, run.account, run.stage, run.sandbox], ["task_waiting", "role_gm", "biz_a", type.tools, type.budget.usage_bps, ACCOUNT, null, false]);
	assert.ok(seen.urls.every((u) => u === "http://control.example/tool"));
	assert.ok(seen.calls.every((c) => c.run === run.run && sha256(c.key) === run.keySha256), "control judges each call by the run's own key");
	assert.deepEqual(seen.calls[0], { run: run.run, key: seen.calls[0]!.key, tool: "decide", input: { request: "req_a", decision: { outcome: "approved" } } });
	assert.deepEqual(seen.finished.map((f) => [f.run, f.outcome, f.used_bps]), [[run.run, "succeeded", 1]]);
});

test("W6: with no waiting task, or with an input of its own, a seat opens one that no role created, due in a day", async () => {
	const bare = world();
	await bare.sit(INBOX, async () => null);
	assert.deepEqual(bare.seen.opened, [{ type: "gm.inbox", entity: "ent_a", business: "biz_a", owner: "role_gm", creator: null, input: { items: [] }, deadline: "2027-01-05T08:00:00.000Z" }]);
	const given = world({ waiting: "task_other" });
	await given.sit({ type: "research.model_record", role: "role_q", business: null, input: { idea: "idea_a" } }, async () => null);
	assert.deepEqual(given.seen.asked, [], "a waiting task of another input is not taken");
	assert.deepEqual(given.seen.opened.map((x) => x.input), [{ idea: "idea_a" }]);
	await assert.rejects(world({ opens: { ok: false, reason: "unknown_role" } }).sit(INBOX, async () => null), /no gm\.inbox task opens for role_gm: unknown_role/);
	await assert.rejects(world().sit({ ...INBOX, type: "gm.nothing" }, async () => null), /gm\.nothing is no task type/);
});

test("W6: an inbox seat ends by answering for each item its task names, done once it waits no longer, and for no other item that waits", async () => {
	const waiting = [{ item: "req_b" }, { item: "biz_a/no_offer" }, { item: "req_b" }];
	const { sit, seen } = world({ waiting: "task_waiting", items: ["req_a", "req_b"], answers: { query: () => ({ waiting, settled: ["req_a"] }) } });
	await sit(INBOX, async () => null);
	assert.deepEqual(seen.calls.at(-1)!.input, { kind: "inbox.worked", body: { done: ["req_a"], left: [{ item: "req_b", reason: "It waits for a later session." }] } });
	const opened = world({ answers: { query: () => ({ waiting, settled: [] }) } });
	await opened.sit(INBOX, async () => null);
	assert.deepEqual(opened.seen.calls.at(-1)!.input, { kind: "inbox.worked", body: { done: [], left: [] } });
	const other = world();
	await other.sit({ type: "research.model_record", role: "role_q", business: null, input: { idea: "idea_a" } }, async () => null);
	assert.deepEqual(other.seen.calls, [], "a task of its own output kind reports it itself");
});

test("W6: a refusal throws naming its reason and what was asked, and the run it ends counts as failed", async () => {
	const { sit, seen } = world({ answers: { submit: () => new Refused("over_allowance", "The hire is above the share.") } });
	await assert.rejects(
		sit(INBOX, (s) => s.submit("staffing.hire", { skill: "qa" })),
		(e: Error) => e instanceof Refused && e.reason === "over_allowance" && e.message === "gm.inbox's submit staffing.hire was refused: over_allowance: The hire is above the share.",
	);
	assert.deepEqual(seen.finished.map((f) => f.outcome), ["failed"]);
	assert.ok(!seen.calls.some((c) => c.tool === "report"), "a session that broke off reports nothing");
	await assert.rejects(world({ status: 503 }).sit(INBOX, (s) => s.query("inbox")), /control's \/tool answered gm\.inbox's query 503/);
});

test("W6: a seat whose run the ledger does not start makes no call", async () => {
	const { sit, seen } = world({ started: false });
	await assert.rejects(sit(INBOX, (s) => s.query("inbox")), /no run of gm\.inbox starts for role_gm: its hire is paused or its allowance is spent/);
	assert.deepEqual([seen.calls, seen.finished], [[], []]);
});
