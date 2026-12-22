// Runner jobs (build plan PR-12h, Unit: a runner job refuses to start for another venture's project; gate G-77), and
// the build plan's Result end to end against the fakes: a fixture venture's developer sandbox clones its project,
// opens a merge request, and its pipeline runs on its own runner. The live form is the operator's
// (docs/runbooks/gitlab.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { calls, projectPath, SANDBOX_TOKEN_DAYS } from "../../connectors/gitlab/gitlab.ts";
import { readFileSync } from "node:fs";
import { type BusinessId, newId } from "../../core/ids.ts";
import { ciCalls, headOf } from "../deploy/ci.ts";
import { dispatchPort, gitlabWorker, headReads, venturesOf } from "./runners.ts";
import { OwnerStopped } from "./send.ts";
import { jobOf, runnerImage, registerRunner, world } from "./world.ts";

// A minute control has no GitLab work for.
const NO_WORK = { fixes: [], merges: [], exceptions: [], archives: [], sandboxed: false };

test("PR-17: every business id maps to one valid Container Apps job name, the one infra/gitlab's template gives it", async () => {
	const template = JSON.parse(readFileSync(new URL("../../../infra/gitlab/main.json", import.meta.url), "utf8")) as { resources: { type: string; name: string }[] };
	assert.equal(template.resources.find((r) => r.type === "Microsoft.App/jobs")?.name, "[concat('job-', toLower(last(split(parameters('ventures')[copyIndex()], '_'))))]");
	// The template's expression as ARM evaluates it, on a business id in either case.
	const arm = (b: string) => `job-${String(b.split("_").at(-1)).toLowerCase()}`;
	const ids = [...Array.from({ length: 2000 }, () => newId("business")), "biz_00000000000000000000000000", "biz_7ZZZZZZZZZZZZZZZZZZZZZZZZZ"] as BusinessId[];
	const vm = "/subscriptions/00000000-0000-4000-8000-00000000000a/resourceGroups/rg-office-tools/providers/Microsoft.Compute/virtualMachines/vm-gitlab";
	const read = venturesOf({ pool: { query: async () => ({ rows: ids.map((business) => ({ business })) }) } as never, entity: "ent_a" as never, vm, gitlab: async () => ({ id: 1 }) });
	const names = (await read()).map((v) => String(v.job.split("/").at(-1)));
	assert.equal(names.length, ids.length);
	for (const [i, name] of names.entries()) {
		const b = ids[i] as BusinessId;
		assert.equal(name, arm(b), `the template names ${b}'s job ${arm(b)}`);
		assert.equal(name, arm(b.toLowerCase()), "the same from the id in lower case");
		// Container Apps: lower-case letters, digits and hyphens, a letter first, a letter or digit last, no "--", under 32 characters.
		assert.match(name, /^[a-z][a-z0-9-]*[a-z0-9]$/, name);
		assert.ok(!name.includes("--") && name.length < 32, name);
	}
	assert.equal(new Set(names).size, ids.length, "no two businesses share a runner job");
});

type W = ReturnType<typeof world>;

// Each venture's project, its locked project runner, and its runner job holding the runner's token, as the venture's
// setup leaves them.
async function ventures(w: W, n: number) {
	const tokens = new Map<string, string>();
	const out: { business: BusinessId; project: number; job: string }[] = [];
	await w.tool.use("setup-a", async () => {
		for (let i = 0; i < n; i++) {
			const business = w.newVenture();
			await w.glSend(calls.createProject(business, w.gl.group.id));
			const r = await registerRunner(w.glSend, business, `runner-${business.toLowerCase()}`);
			const job = `job-${business.toLowerCase()}`;
			tokens.set(job, r.token);
			out.push({ business, project: r.project, job: jobOf(job) });
		}
	});
	w.ventures.push(...out);
	return { list: out, tokens };
}

const day = (w: W, days: number) => new Date(w.clock.now() + days * 86_400_000).toISOString().slice(0, 10);

// A developer sandbox's session: a token for its own project, a clone, a branch with CI, and a merge request.
async function sandbox(w: W, business: BusinessId, script: string) {
	return w.tool.use(`sandbox-${business}`, async () => {
		const t = (await w.glSend(calls.sandboxToken(business, `sandbox-${business.toLowerCase()}`, day(w, SANDBOX_TOKEN_DAYS)))) as { token: string };
		const repo = w.gl.clone(t.token, projectPath(business));
		w.gl.push(t.token, projectPath(business), "feature-a", { ...repo.get("main"), ".gitlab-ci.yml": script });
		return (await w.gl.api(t.token, "POST", `/api/v4/projects/${encodeURIComponent(projectPath(business))}/merge_requests`, {}, { source_branch: "feature-a", target_branch: "main", title: "Add the landing page" })) as { iid: number; pipeline: { id: number } | null };
	});
}

test("a runner job refuses to start for another venture's project, before any call to Azure (G-77)", async () => {
	const w = world();
	const { list } = await ventures(w, 2);
	const [a, b] = list as [(typeof list)[0], (typeof list)[0]];
	const mr = await sandbox(w, b.business, "test");
	const jobOfB = { id: w.gl.jobs[0]!.id, status: "pending", pipeline: { id: mr.pipeline!.id, project_id: b.project } };
	const before = w.azure.received.length;
	assert.deepEqual(await w.ci.startRunner(a, jobOfB), { ok: false, business: a.business, ci_job: jobOfB.id, reason: "other_venture" });
	assert.equal(w.azure.received.length, before, "nothing reached Azure");
	assert.equal(w.azure.executions.length, 0);
	// The venture's own job starts its own runner job, with no template override.
	assert.equal((await w.ci.startRunner(b, jobOfB)).ok, true);
	assert.deepEqual(
		w.azure.executions.map((e) => [e.job, e.body]),
		[[`job-${b.business.toLowerCase()}`, null]],
	);
});

test("the poll starts each venture's own runner job once per pending CI job, and none for a venture with none", async () => {
	const w = world();
	const { list } = await ventures(w, 2);
	const [a, b] = list as [(typeof list)[0], (typeof list)[0]];
	// No image yet: executions stay running without taking a job, so a second poll must not start another.
	w.azure.onExecution = () => new Promise(() => undefined);
	await sandbox(w, a.business, "build");
	await w.tool.use("poll-a", async () => {
		assert.deepEqual(
			(await w.ci.dispatch()).map((s) => [s.business, s.ok]),
			[[a.business, true]],
		);
		assert.deepEqual(await w.ci.dispatch(), [], "the execution already waiting covers the pending job");
	});
	assert.equal(w.ci.busy(), true);
	assert.deepEqual(
		w.azure.executions.map((e) => e.job),
		[`job-${a.business.toLowerCase()}`],
	);
	assert.ok(!w.azure.executions.some((e) => e.job === `job-${b.business.toLowerCase()}`));
});

test("the runners.dispatch cycle's port calls nothing while the tool is off, so it never starts it, and dispatches once the tool runs", async () => {
	const w = world({ idleMinutes: 30 });
	const a = (await ventures(w, 1)).list[0]!;
	w.azure.onExecution = () => new Promise(() => undefined);
	await sandbox(w, a.business, "build");
	const port = dispatchPort(w.ci, w.tool);
	w.clock.advance(30 * 60_000);
	await w.tool.tick();
	assert.equal(w.tool.state(), "deallocated");
	const before = w.azure.received.length;
	assert.deepEqual(await port(NO_WORK), { started: [], running: false }, "a deallocated GitLab has no CI job to start");
	assert.equal(w.azure.received.length, before, "no call reached Azure");
	assert.equal(w.azure.power("vm-gitlab"), "deallocated");
	await w.tool.use("sandbox-b", async () => undefined);
	const ran = await port(NO_WORK);
	assert.equal(ran.running, true);
	assert.deepEqual(
		ran.started.map((s) => [s.business, s.ok]),
		[[a.business, true]],
		"the merge request's job, pending since before the stop",
	);
});

test("L141: the dispatch minute reads the image builds whether the VM runs or not, after the heads' CI and before the merges, and names what failed", async () => {
	const did: string[] = [];
	const port = (state: "running" | "backing_up" | "deallocated" | "starting") =>
		dispatchPort({ dispatch: async () => (did.push("dispatch"), []) }, { state: () => state }, async () => (did.push("heads"), { unread: [{ business: "biz_a" as BusinessId, reason: "head" }] }) as never, async () => (did.push("act"), []), undefined, async (running) => (did.push(`images ${running}`), [{ business: "biz_b" as BusinessId, reason: "image" }]))(NO_WORK);
	for (const state of ["running", "backing_up"] as const) {
		did.length = 0;
		assert.deepEqual(await port(state), { started: [], running: true, unread: [{ business: "biz_a", reason: "head" }, { business: "biz_b", reason: "image" }] });
		assert.deepEqual(did, ["dispatch", "heads", "images true", "act"]);
	}
	for (const state of ["deallocated", "starting"] as const) {
		did.length = 0;
		assert.deepEqual(await port(state), { started: [], running: false, unread: [{ business: "biz_b", reason: "image" }] });
		assert.deepEqual(did, ["images false"]);
	}
});

test("L39: the dispatch minute reads CI for each venture's default-branch head that no finished ci_result names, only while the VM runs, and never starts it", async () => {
	const w = world({ idleMinutes: 30 });
	const a = (await ventures(w, 1)).list[0]!;
	// The executor's records: the claimed gitlab.create_project of a, and the commits whose ci_result is of a finished
	// pipeline.
	const finished = new Set<string>();
	const pool = { query: async (sql: string, p: unknown[]) => (sql.includes("gitlab.create_project") ? { rows: [{ business: a.business }], rowCount: 1 } : { rows: [], rowCount: finished.has(`${String(p[0])}:${String(p[1])}`) ? 1 : 0 }) };
	const read: string[] = [];
	const asked: string[] = [];
	const port = dispatchPort(w.ci, w.tool, headReads({ pool: pool as never, entity: "ent_a" as never, head: (b) => (asked.push(b), headOf(w.glSend, b)), readCi: async (b, c) => void read.push(`${b}:${c}`) }));
	const head = async () => {
		const t = (await w.glSend(calls.sandboxToken(a.business, "sandbox-head", day(w, SANDBOX_TOKEN_DAYS)))) as { token: string };
		return [...w.gl.clone(t.token, projectPath(a.business)).entries()].find(([k]) => k === "main")![1];
	};
	w.clock.advance(30 * 60_000);
	await w.tool.tick();
	assert.equal(w.tool.state(), "deallocated");
	assert.deepEqual(await port(NO_WORK), { started: [], running: false });
	assert.deepEqual([asked, read], [[], []], "no head is asked for, and no CI read, while the VM is deallocated");
	assert.equal(w.azure.power("vm-gitlab"), "deallocated", "the read never starts the VM");
	// Started for other work, the minute reads main's head.
	const files = await w.tool.use("sandbox-a", head);
	const sha = (await w.glSend(ciCalls.branch(a.business, "main")) as { commit: { id: string } }).commit.id;
	assert.equal((await port(NO_WORK)).running, true);
	assert.deepEqual(read, [`${a.business}:${sha}`], "the default branch's head is read on the dispatch minute");
	// A head whose finished pipeline a ci_result names is not read again; a new head on main is.
	finished.add(`${a.business}:${sha}`);
	await port(NO_WORK);
	assert.equal(read.length, 1, "a finished head is read once");
	await w.tool.use("sandbox-a", async () => {
		const t = (await w.glSend(calls.sandboxToken(a.business, "sandbox-push", day(w, SANDBOX_TOKEN_DAYS)))) as { token: string };
		w.gl.push(t.token, projectPath(a.business), "main", { ...files, "index.html": "<p>new</p>" });
	});
	await port(NO_WORK);
	assert.equal(read.length, 2);
	assert.notEqual(read[1], read[0], "the new head is read");
});

test("L39: under an owner stop the dispatch minute sends no head read and still completes", async () => {
	const pool = { query: async (sql: string) => (sql.includes("gitlab.create_project") ? { rows: [{ business: "biz_a" }, { business: "biz_b" }], rowCount: 2 } : { rows: [], rowCount: 0 }) };
	const asked: string[] = [];
	const read: string[] = [];
	// The GitLab sender refuses every call while the stop is in force, before anything is sent.
	const head = async (b: BusinessId) => {
		asked.push(b);
		throw new OwnerStopped("branches.get was not sent: an owner stop is in force");
	};
	const port = dispatchPort({ dispatch: async () => [] }, { state: () => "running" }, headReads({ pool: pool as never, entity: "ent_a" as never, head, readCi: async (b, c) => void read.push(`${b}:${c}`) }));
	assert.deepEqual(await port(NO_WORK), { started: [], running: true });
	assert.deepEqual([asked, read], [["biz_a"], []]);
});

test("L45: a venture whose head or CI read fails is skipped and named in the minute's unread, and the minute reads the others", async () => {
	const pool = { query: async (sql: string) => (sql.includes("gitlab.create_project") ? { rows: ["biz_a", "biz_b", "biz_c"].map((business) => ({ business })), rowCount: 3 } : { rows: [], rowCount: 0 }) };
	const read: string[] = [];
	const head = async (b: BusinessId) => {
		if (b === "biz_a") throw new Error("gitlab: 404 Project Not Found");
		return b === "biz_b" ? "b".repeat(40) : "c".repeat(40);
	};
	const readCi = async (b: BusinessId, c: string) => {
		if (b === "biz_b") throw new Error("gitlab: the VM does not answer");
		read.push(`${b}:${c}`);
	};
	const port = dispatchPort({ dispatch: async () => [] }, { state: () => "running" }, headReads({ pool: pool as never, entity: "ent_a" as never, head, readCi }));
	assert.deepEqual(await port(NO_WORK), {
		started: [],
		running: true,
		unread: [
			{ business: "biz_a", reason: "gitlab: 404 Project Not Found" },
			{ business: "biz_b", reason: "gitlab: the VM does not answer" },
		],
	});
	assert.deepEqual(read, [`biz_c:${"c".repeat(40)}`]);
});

test("L138: while the VM runs, the dispatch minute sets each venture's license exceptions and merges each approved fix and reads each ticket's, archives each closed venture's repository, names an item that failed and does the rest, does nothing for another entity's venture, and stops at an owner stop", async () => {
	const did: string[] = [];
	const fix = (business: string, ticket: string) => ({ business: business as BusinessId, ticket: ticket as never, merge_request: 4, commit: "a".repeat(40) });
	let stopped = false;
	const act = gitlabWorker({
		mine: async (b) => b !== "biz_other",
		readFix: async (x) => {
			if (stopped) throw new OwnerStopped("merge_requests.get was not sent: an owner stop is in force");
			if (x.ticket === "tkt_a") throw new Error("gitlab: 404 Not found");
			did.push(`fix ${x.business} ${x.ticket} !${x.merge_request} ${x.commit.slice(0, 7)}`);
		},
		mergeFix: async (x) => void did.push(`merge ${x.business} ${x.review}`),
		setExceptions: async (b, list) => void did.push(`exceptions ${b} ${list.join(",")}`),
		archive: async (b) => void did.push(`archive ${b}`),
	});
	const work = { fixes: [fix("biz_a", "tkt_a"), fix("biz_other", "tkt_c"), fix("biz_b", "tkt_b")], merges: [{ business: "biz_b" as BusinessId, review: "4" }, { business: "biz_other" as BusinessId, review: "5" }], exceptions: [{ business: "biz_a" as BusinessId, exceptions: ["readline-gpl@2.0.0"] }], archives: ["biz_c", "biz_other"] as BusinessId[], sandboxed: false };
	const heads = async () => ({ unread: [{ business: "biz_h", reason: "gitlab: the VM does not answer" }] });
	let starts = 0;
	const at = (state: "deallocated" | "starting") => dispatchPort({ dispatch: async () => [] }, { state: () => state }, heads as never, act, () => void starts++);
	assert.deepEqual(await at("deallocated")({ ...work, merges: [], archives: [] }), { started: [], running: false });
	assert.equal(starts, 0, "no fix read or exception starts the VM");
	assert.deepEqual(await at("deallocated")(work), { started: [], running: false });
	assert.deepEqual(await at("starting")(work), { started: [], running: false });
	assert.equal(starts, 1, "L140: an approved fix starts a deallocated VM, once");
	await at("deallocated")({ ...work, merges: [] });
	assert.equal(starts, 2, "L147: and so does a repository to archive");
	await at("deallocated")({ ...work, archives: [] });
	assert.equal(starts, 3, "or a fix alone");
	assert.deepEqual(did, [], "nothing is asked of a deallocated GitLab");
	const on = dispatchPort({ dispatch: async () => [] }, { state: () => "running" }, heads as never, act);
	assert.deepEqual((await on(work)).unread, [
		{ business: "biz_h", reason: "gitlab: the VM does not answer" },
		{ business: "biz_other", reason: "biz_other is no venture of this entity" },
		{ business: "biz_a", reason: "gitlab: 404 Not found" },
		{ business: "biz_other", reason: "biz_other is no venture of this entity" },
		{ business: "biz_other", reason: "biz_other is no venture of this entity" },
	]);
	assert.deepEqual(did, ["exceptions biz_a readline-gpl@2.0.0", "merge biz_b 4", "fix biz_b tkt_b !4 aaaaaaa", "archive biz_c"]);
	stopped = true;
	did.length = 0;
	assert.deepEqual((await on({ fixes: work.fixes, merges: [], exceptions: [], archives: [], sandboxed: false })).unread, [{ business: "biz_h", reason: "gitlab: the VM does not answer" }], "the stop is no failure");
	assert.deepEqual(did, []);
});

test("Result: a fixture venture's sandbox clones its project, opens a merge request, and its pipeline runs on its own runner", async (t) => {
	const w = world({ idleMinutes: 30 });
	const { list, tokens } = await ventures(w, 2);
	const [a, b] = list as [(typeof list)[0], (typeof list)[0]];
	const ran: { job: string; project: number; ci_job: number }[] = [];
	w.azure.onExecution = runnerImage(w.gl, tokens, ran);
	// The tool sits idle, backs up and deallocates.
	w.clock.advance(30 * 60_000);
	await w.tool.tick();
	assert.equal(w.azure.power("vm-gitlab"), "deallocated");
	// The sandbox's work waits for the start, then clones, pushes and opens its merge request.
	const asked = w.clock.now();
	const mr = await sandbox(w, a.business, "npm test");
	assert.ok(mr.pipeline, "the merge request has a pipeline");
	assert.equal(w.azure.power("vm-gitlab"), "running");
	// The executor's poll starts venture A's runner job, which takes A's job and reports it.
	await w.tool.use("poll-a", async () => {
		const started = await w.ci.dispatch();
		assert.deepEqual(
			started.map((s) => [s.business, s.ok]),
			[[a.business, true]],
		);
	});
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(ran, [{ job: `job-${a.business.toLowerCase()}`, project: a.project, ci_job: w.gl.jobs[0]!.id }]);
	// Perf, against the fakes' boot times (90 s for the VM, 3 minutes for GitLab): the live number is the operator's.
	const toPipeline = w.clock.now() - asked;
	t.diagnostic(`from a deallocated VM to the first pipeline's runner: ${toPipeline / 1000} s of virtual time`);
	assert.ok(toPipeline <= 10 * 60_000, "the first pipeline starts within 10 minutes");
	assert.equal(w.gl.pipelines.find((p) => p.id === mr.pipeline!.id)?.status, "success");
	assert.equal(w.gl.mergeRequests[0]?.state, "opened");
	assert.ok(!w.azure.executions.some((e) => e.job === `job-${b.business.toLowerCase()}`), "venture B's runner never started");
	// With the pipeline done and no lease, the next poll sees no CI work, and the tool stops after its idle minutes.
	await w.tool.use("poll-b", async () => w.ci.dispatch());
	assert.equal(w.ci.busy(), false);
	w.clock.advance(30 * 60_000);
	await w.tool.tick();
	assert.equal(w.azure.power("vm-gitlab"), "deallocated");
});
