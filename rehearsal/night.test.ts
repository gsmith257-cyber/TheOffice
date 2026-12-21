// The night's composition with stand-ins: a step passes only on its event-log row, never on a main's log; a failure
// names what control lacks; the script acts on its days and checks later; the clock never jumps while control has a
// cycle in flight; and after a restore the mains start only once the reconciliation that follows it passed.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Instant } from "../packages/core/treasury/keys.ts";
import { offsetClock, parkedSleep } from "./clock.ts";
import type { RestoreRecord } from "./drills/restore.ts";
import { FakeStripe } from "../packages/connectors/processor/fake.ts";
import { verify } from "../packages/connectors/processor/webhook.ts";
import { blame, CONTACT_SQL, type Ctx, cyclesOnTime, evidence, HOUR, idleOf, refundWebhooks, restartFailures, restoreInOrder, type RestoreSteps, SALE_SQL, scriptSteps } from "./night.ts";
import { advance, type Driver } from "./run.ts";

const FINDINGS = ["cycle reconcile.daily: no code runs the bank feed sync's reconciliation yet", "port rollback: ExecutorPorts has none"];
// The test's own open questions: QUESTIONS holds none since lane R3a7 deleted its last key (L57).
const ASKED = { "deploy-path": { preview: "Which process previews a commit? Recommended: the executor's preview port." }, signups: "Who records a first address? Recommended: control's /signup." };

test("a step passes on its event-log row and fails without one, whatever the mains' logs say", async () => {
	const rows: Record<string, unknown>[] = [];
	const asked: unknown[][] = [];
	const ctx: Ctx = { q: async (_sql, args) => (asked.push(args), rows), entity: "ent_a", findings: () => FINDINGS, said: () => 3 };
	const x = { type: "obligation.opened", ref: "ch_a", since: "2027-01-04T00:30:00.000Z", needs: ["cycle reconcile.daily"] as const };
	await assert.rejects(evidence(ctx, x), /no obligation\.opened naming ch_a .*name it 3 times, which is not evidence\): control lacks cycle reconcile\.daily: no code runs/);
	rows.push({ ev: "accounting:7 evt_a" });
	assert.deepEqual(await evidence(ctx, x), ["accounting:7 evt_a"]);
	assert.deepEqual(asked[0], ["ent_a", "obligation.opened", "2027-01-04T00:30:00.000Z", "ch_a"]);
});

test("a step's bound on the log is the whole second its instant falls in, since append_event stamps events to the second", async () => {
	const asked: unknown[][] = [];
	const ctx: Ctx = { q: async (_sql, args) => (asked.push(args), [{ ev: "general:7 evt_a" }]), entity: "ent_a", findings: () => FINDINGS, said: () => 0 };
	await evidence(ctx, { type: "release.previewed", ref: "pilot-web--d1c6b5c7170e", since: "2026-12-19T19:30:08.371Z", needs: [] });
	assert.deepEqual(asked, [["ent_a", "release.previewed", "2026-12-19T19:30:08.000Z", "pilot-web--d1c6b5c7170e"]]);
});

test("a failure names control's finding, the owner question the step waits on with its text, or a defect", () => {
	assert.equal(blame(["cycle reconcile.daily"], FINDINGS), "control lacks cycle reconcile.daily: no code runs the bank feed sync's reconciliation yet");
	assert.equal(blame(["question deploy-path/preview"], FINDINGS, ASKED), `owner question: ${ASKED["deploy-path"].preview}`);
	assert.equal(blame(["question signups", "port signup"], FINDINGS, ASKED), `owner question: ${ASKED.signups}`);
	assert.throws(() => blame(["question deploy-path/connector-rows"], FINDINGS), /no owner question deploy-path\/connector-rows is open/, "QUESTIONS holds no answered question");
	assert.equal(blame(["cycle processor.backfill"], FINDINGS), "a defect: control lacks none of cycle processor.backfill");
});

test("the script acts on its day at the fakes and checks a day and ten hours later, on the charge, its stored sale and the message", async () => {
	const done: string[] = [];
	const fakes = {
		pay: async (n: number, email: string) => (done.push(`pay ${n} ${email}`), "ch_a"),
		dispute: async (c: string) => done.push(`dispute ${c}`),
		mail: async (from: string, subject: string) => (done.push(`mail ${from} ${subject}`), "msg-a, 1 notification"),
		signup: async (email: string) => (done.push(`signup ${email}`), "201"),
	};
	const seen: unknown[][] = [];
	const ctx: Ctx = {
		q: async (sql, args) => (seen.push(args), sql === SALE_SQL ? [{ connector: "con_a", id: "evt_s" }] : sql === CONTACT_SQL ? [{ customer: "cust_a", state: "confirmed" }] : [{ ev: "accounting:1 evt_b" }]),
		entity: "ent_a",
		findings: () => [],
		said: () => 0,
	};
	const steps = scriptSteps(ctx, fakes, (t) => new Date(t).toISOString(), [
		{ day: 4, customer: "cus-a", act: { kind: "pay", amount_cents: 2900 } },
		{ day: 5, customer: "cus-a", act: { kind: "ask", subject: "Where?", body: "Where is it?" } },
		{ day: 7, customer: "cus-a", act: { kind: "dispute" } },
	]);
	assert.deepEqual(
		steps.map((s) => [s.name, s.at / HOUR]),
		[
			["day 4: cus-a pays 2900", 96],
			["day 4: cus-a pays 2900, recorded", 130],
			["day 5: cus-a asks a question", 120],
			["day 5: cus-a asks a question, recorded", 154],
			["day 5: cus-a is answered, recorded", 154],
			["day 7: cus-a disputes the charge", 168],
			["day 7: cus-a disputes the charge, recorded", 202],
		],
	);
	for (const s of [...steps].sort((a, b) => a.at - b.at)) await s.act();
	// E3, L61 B: the customer posts the checkout form with their address, and control names the customer it recorded for it.
	assert.deepEqual(done, ["pay 2900 ada@customers.example.com", "mail ada@customers.example.com Where?", "dispute ch_a"]);
	assert.deepEqual(
		seen.map((a) => (a.length === 2 ? a : [a[1], a[2], a[3]])),
		[
			["ent_a", "ch_a"],
			["obligation.opened", new Date(96 * HOUR).toISOString(), "con_a/evt_s/holdback"],
			["task.created", new Date(120 * HOUR).toISOString(), "msg-a"],
			["provider.called", new Date(120 * HOUR).toISOString(), '"operation": "draft.send"'],
			["case.opened", new Date(168 * HOUR).toISOString(), "ch_a"],
		],
	);
});

test("a step that waits on an owner question fails with the question's text, and a sale never stored is a defect", async () => {
	const ctx: Ctx = { q: async () => [], entity: "ent_a", findings: () => [], said: () => 0 };
	const signed: string[] = [];
	const payers: string[] = [];
	const fakes = { pay: async (_n: number, email: string) => (payers.push(email), "ch_a"), dispute: async () => null, mail: async () => "msg-a", signup: async (email: string) => (signed.push(email), "201 thanks") };
	const steps = scriptSteps(ctx, fakes, (t) => new Date(t).toISOString(), [
		{ day: 3, customer: "cus-a", act: { kind: "signup" } },
		{ day: 4, customer: "cus-a", act: { kind: "pay", amount_cents: 2900 } },
	]);
	const step = (name: string) => steps.find((s) => s.name === name)!.act();
	assert.deepEqual(await step("day 3: cus-a signs up"), ["signup 201 thanks"]);
	assert.deepEqual(signed, ["ada@customers.example.com"], "the visitor signs up with the customer's address");
	await assert.rejects(step("day 3: cus-a signs up, recorded"), (e: Error) => e.message.startsWith("no contact.recorded naming ada@customers.example.com") && e.message.includes("no customer_contact holds the address") && e.message.endsWith("a defect: control lacks none of port signup"));
	await step("day 4: cus-a pays 2900");
	assert.deepEqual(payers, ["ada@customers.example.com"], "the payer checks out with their address, whether or not control recorded it");
	await assert.rejects(step("day 4: cus-a pays 2900, recorded"), /ch_a was never stored as a processor event .*a defect: control lacks none of port backfill/);
});

test("every cycle on time: completed runs are the evidence and a missed run fails the step", () => {
	assert.deepEqual(cyclesOnTime([{ cycle: "processor.backfill", type: "cycle.completed", n: 21 }]), { evidence: ["processor.backfill completed 21"], failures: [] });
	assert.deepEqual(cyclesOnTime([{ cycle: "runners.dispatch", type: "cycle.missed", n: 2 }]).failures, ["runners.dispatch missed 2"]);
});

test("L36: every cycle on time: a run missed under the owner stop or the audit hold is a defect: it fails naming the hold, and asks no owner question", () => {
	const r = cyclesOnTime([
		{ cycle: "mail.subscriptions", type: "cycle.completed", n: 400 },
		{ cycle: "mail.subscriptions", type: "cycle.missed", n: 3, held: null },
		{ cycle: "mail.subscriptions", type: "cycle.missed", n: 15, held: "stop" },
		{ cycle: "mail.subscriptions", type: "cycle.missed", n: 47, held: "audit" },
		{ cycle: "self_hosted.version_check", type: "cycle.missed", n: 1, held: "stop" },
	]);
	assert.deepEqual(r.failures, [
		"mail.subscriptions missed 65 (15 under the owner stop, 47 under the audit hold)",
		"self_hosted.version_check missed 1 (1 under the owner stop)",
	]);
	assert.deepEqual(cyclesOnTime([{ cycle: "mail.subscriptions", type: "cycle.missed", n: 24, held: "audit" }]).failures, ["mail.subscriptions missed 24 (24 under the audit hold)"], "a run missed under the audit hold alone fails the step");
	assert.deepEqual(cyclesOnTime([{ cycle: "self_hosted.version_check", type: "cycle.missed", n: 1, held: "stop" }]).failures, ["self_hosted.version_check missed 1 (1 under the owner stop)"], "a run missed under the owner stop alone fails the step");
	assert.deepEqual(cyclesOnTime([{ cycle: "mail.subscriptions", type: "cycle.completed", n: 400 }]).failures, [], "no missed run, no failure");
});

test("the clock never jumps while control has a cycle in flight, even when Postgres is idle", async () => {
	const clock = offsetClock(join(mkdtempSync(join(tmpdir(), "night-")), "offset"));
	const log: string[] = [];
	let cycle: Promise<void> | null = new Promise<void>((resolve) =>
		setTimeout(() => {
			log.push("cycle done");
			cycle = null;
			resolve();
		}, 200),
	);
	const d: Driver = {
		clock: { ...clock, advanceTo: async (t: Instant) => (log.push("jump"), clock.advanceTo(t)) },
		procs: [],
		cron: [],
		maxJump: HOUR,
		idle: idleOf({ settled: async () => cycle, idle: async () => true }),
	};
	await advance(d, clock.nowMs() + HOUR, new Map());
	assert.deepEqual(log, ["cycle done", "jump"]);
});

test("work parked on a virtual sleep lets the clock jump to that sleep, and work that runs holds the clock", async () => {
	const file = join(mkdtempSync(join(tmpdir(), "night-")), "offset");
	const clock = offsetClock(file);
	const start = clock.nowMs();
	const at = (t: number) => `+${Math.round((t - start) / 60_000)}m`;
	const log: string[] = [];
	// A cycle that waits on a VM as power.ts until() does: it sleeps 10 virtual minutes, twice, with Postgres idle.
	let cycle: Promise<void> | null = (async () => {
		for (let i = 0; i < 2; i++) await clock.sleep(600_000);
		log.push(`cycle done at ${at(clock.nowMs())}`);
		cycle = null;
	})();
	let busy = false;
	const d: Driver = {
		clock: { ...clock, advanceTo: async (t: Instant) => (log.push(`jump to ${at(Date.parse(t))}`), clock.advanceTo(t)) },
		procs: [],
		cron: [],
		maxJump: HOUR,
		quietMs: 20_000,
		parkMs: 100,
		idle: idleOf({ settled: async () => cycle, idle: async () => true }),
		// As the night's: nothing is parked while Postgres runs a statement.
		parked: async () => (busy ? null : parkedSleep(file)),
	};
	await advance(d, start + HOUR, new Map());
	assert.deepEqual(log.splice(0), ["jump to +10m", "jump to +20m", "cycle done at +20m", "jump to +60m"]);
	// Work that runs: a sleep waits, but Postgres is busy until the cycle ends, so the clock holds until then.
	const sleeper = clock.sleep(5 * 60_000);
	busy = true;
	cycle = new Promise<void>((resolve) =>
		setTimeout(() => {
			busy = false;
			log.push("busy cycle done");
			cycle = null;
			resolve();
		}, 400),
	);
	await advance(d, start + 2 * HOUR, new Map());
	await sleeper;
	assert.deepEqual(log, ["busy cycle done", "jump to +120m"]);
});

test("L66: a session the virtual clock starts at a cycle's planned time finishes before the driver jumps past it", async () => {
	// The driver and the runner main hold their own clocks on one offset file, as the night's processes do.
	const file = join(mkdtempSync(join(tmpdir(), "night-")), "offset");
	const clock = offsetClock(file);
	const start = clock.nowMs();
	const planned = start + 30 * 60_000;
	const runnerClock = offsetClock(file);
	// A round at or after the cycle's planned time finds the task the cycle opened and runs its session, whose CLI takes
	// a second of wall time with Postgres idle, as a scripted session's child does between its tool calls.
	const ended: number[] = [];
	const round = async () => {
		if (runnerClock.nowMs() < planned || ended.length) return;
		await new Promise((r) => setTimeout(r, 1000));
		ended.push(runnerClock.nowMs());
	};
	// The runner main's answer to `settled` (mains/runner.ts): it fires every tick due by now, then runs one round, then
	// waits on the runner's settled(), here the rounds its ticks started, one after another as startRunner runs them.
	// packages/runner/main.db.test.ts tests startRunner's own settled().
	let inFlight: Promise<void> = Promise.resolve();
	const cancel = runnerClock.every(60_000, () => {
		inFlight = inFlight.then(round);
	});
	const settled = async () => {
		await runnerClock.advanceTo(runnerClock.now());
		inFlight = inFlight.then(round);
		await inFlight;
	};
	const d: Driver = { clock, procs: [], cron: [], maxJump: HOUR, quietMs: 20_000, stops: [planned], idle: idleOf({ settled: async (main) => (main === "runner" ? settled() : undefined), idle: async () => true }) };
	try {
		await advance(d, planned + 3 * HOUR, new Map());
	} finally {
		cancel();
	}
	assert.equal(ended.length, 1, "the session ran once");
	assert.ok(ended[0]! - planned < 60_000, `the session ended ${Math.round((ended[0]! - planned) / 60_000)} virtual minutes after its planned time, so the driver jumped while it ran`);
});

test("after a restore the mains start only once the reconciliation that follows it passed", async () => {
	const record: RestoreRecord = { target: "2027-01-13T00:30:01.000Z", anchored: { general: 2 }, lost: [], after: [], job: [{ type: "audit.restored" }], frozen: false };
	const order: string[] = [];
	const steps = (reconciled: Record<string, unknown>[]): RestoreSteps => ({
		stopMains: async () => void order.push("stop"),
		recover: async () => (order.push("recover"), record),
		reconcile: async () => (order.push("reconcile"), reconciled),
		startMains: async () => void order.push("start"),
	});
	const ok = await restoreInOrder(steps([{ type: "audit.feed_gap" }, { type: "audit.reconciled", matched: 3 }]));
	assert.deepEqual(order.splice(0), ["stop", "recover", "reconcile", "start"]);
	assert.deepEqual(restartFailures(ok), []);
	const unexplained = await restoreInOrder(steps([{ type: "effect.unexplained", ref: "ch_b" }, { type: "audit.reconciled", matched: 3 }]));
	assert.deepEqual(order.splice(0), ["stop", "recover", "reconcile"], "an unexplained effect keeps the mains stopped");
	assert.match(restartFailures(unexplained).join(), /the mains stay stopped: .*ch_b/);
	const frozen = await restoreInOrder({ ...steps([]), recover: async () => (order.push("recover"), { ...record, frozen: true }) });
	assert.deepEqual(order.splice(0), ["stop", "recover"], "a restore that left writes frozen reconciles nothing and starts nothing");
	assert.match(restartFailures(frozen).join(), /could not run under the freeze/);
});

test("L69: a refund made at a venture's fake Stripe account sends its connector Stripe's signed charge.refunded once, before the call's answer, and a replay or a lookup sends none", async () => {
	const now = Date.parse("2026-12-19T12:00:00Z");
	const account = new FakeStripe("whsec_night_fixture", () => now);
	const { charge } = account.pay(2900, "US", "ord-a");
	const sent: { header: string; body: string }[] = [];
	const host = refundWebhooks(account, async (d) => void sent.push(d));
	const refund = { method: "POST", host: "api.stripe.com", path: "/v1/refunds", query: {}, body: { charge, amount: 2900 }, key: "refund-a", credential: "rk_test_a" } as const;
	const answer = (await host.send(refund)) as { id: string; charge: string };
	assert.equal(answer.charge, charge);
	assert.equal(sent.length, 1, "the webhook went out before the answer returned");
	const v = verify("whsec_night_fixture", sent[0]!.header, sent[0]!.body, now / 1000, "development");
	assert.ok(v.ok && v.event.type === "charge.refunded" && "charge" in v.event && v.event.charge === charge, JSON.stringify(v));
	await host.send(refund);
	await host.send({ ...refund, method: "GET", path: `/v1/refunds/${answer.id}`, body: null, key: null });
	assert.equal(sent.length, 1, "a replayed refund call and a lookup send nothing");
});
