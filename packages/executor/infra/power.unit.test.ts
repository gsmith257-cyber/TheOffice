// On-demand start and idle deallocation (build plan PR-12h, Unit: a start request while the VM is deallocated starts
// it, and the waiting work resumes; G-79's idle stop), against the fake Azure and the fake GitLab on a virtual clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Disallowed, requestFor } from "../connector.ts";
import type { Backup } from "./power.ts";
import { dispatchPort } from "./runners.ts";
import { COMPUTE, direct, OwnerStopped, RELEASES } from "./send.ts";
import { versionCheck } from "./version.ts";
import { AUTOMATION, GITLAB_BOOT_MS, jobOf, registerRunner, world } from "./world.ts";

const H = 3_600_000;
const triggers = (w: ReturnType<typeof world>) => w.recorded.map((b) => `${b.trigger}:${b.ok ? "ok" : "failed"}`);

// The calls that change the VM, a backup command's delete left out.
const ops = (w: ReturnType<typeof world>) => w.azure.received.filter((r) => r.method !== "GET" && r.method !== "DELETE").map((r) => (r.path.includes("/runCommands/") ? "backup" : r.path.split("/").at(-1)));

test("a start request while the VM is deallocated starts it once, and every waiting work item resumes", async () => {
	const w = world();
	assert.equal(w.azure.power("vm-gitlab"), "deallocated");
	const t0 = w.clock.now();
	const resumed: string[] = [];
	// Three work items ask at once: a sandbox, a merge request read, the version check.
	const work = ["sandbox-a", "console-a", "version-a"].map((h) =>
		w.tool.use(h, async () => {
			resumed.push(h);
			return w.gl.api(AUTOMATION, "GET", "/api/v4/version");
		}),
	);
	const answers = await Promise.all(work);
	assert.deepEqual(resumed.sort(), ["console-a", "sandbox-a", "version-a"]);
	assert.ok(answers.every((a) => (a as { version: string }).version === "17.5.2"));
	assert.deepEqual(ops(w), ["start"], "one start for every waiter");
	assert.equal(w.azure.power("vm-gitlab"), "running");
	assert.equal(w.tool.state(), "running");
	assert.equal(w.tool.version(), "17.5.2");
	assert.ok(w.clock.now() - t0 >= w.azure.bootMs + GITLAB_BOOT_MS, "the work waited for GitLab to answer, not only for the VM");
});

test("a lease on a running tool is granted at once, with no call to Azure", async () => {
	const w = world({ vm: "running" });
	await w.tool.use("first-a", async () => undefined);
	const before = w.azure.received.length;
	const t = w.clock.now();
	await w.tool.use("second-a", async () => undefined);
	assert.equal(w.azure.received.length, before);
	assert.equal(w.clock.now(), t);
	assert.deepEqual(ops(w), [], "a VM found running is not started again");
});

test("after the idle minutes with no lease, the tool backs up, then deallocates (G-79)", async () => {
	const w = world({ idleMinutes: 30 });
	const lease = await w.tool.acquire("sandbox-a");
	w.clock.advance(60 * 60_000);
	await w.tool.tick();
	assert.equal(w.tool.state(), "running", "a held lease keeps it up");
	assert.deepEqual(ops(w), ["start"], "and no backup runs under it");
	w.tool.release(lease);
	w.clock.advance(29 * 60_000);
	await w.tool.tick();
	assert.equal(w.tool.state(), "running", "29 idle minutes are not 30");
	w.clock.advance(60_000);
	await w.tool.tick();
	assert.equal(w.tool.state(), "deallocated");
	assert.equal(w.azure.power("vm-gitlab"), "deallocated");
	assert.deepEqual(ops(w), ["start", "backup", "deallocate"]);
	assert.deepEqual(
		w.tool.backups().map((b) => b.ok),
		[true],
	);
	assert.match(JSON.stringify(w.azure.received.find((r) => r.method === "PUT" && r.path.includes("/runCommands/"))?.body), /office-gitlab-backup/);
});

test("CI work keeps the tool up while no lease is held", async () => {
	let busy = true;
	const w = world({ idleMinutes: 30, busy: () => busy });
	await w.tool.use("sandbox-a", async () => undefined);
	w.clock.advance(31 * 60_000);
	await w.tool.tick();
	assert.equal(w.tool.state(), "running", "a pending or running CI job counts as work");
	for (let i = 0; i < 3; i++) {
		w.clock.advance(60_000);
		await w.tool.tick();
	}
	assert.deepEqual(ops(w), ["start"], "under CI work no minute's check stops the tool or backs it up");
	busy = false;
	await w.tool.tick();
	assert.equal(w.tool.state(), "deallocated", "with no CI work seen, idle means idle");
});

test("work that arrives while the VM deallocates waits for the stop, then starts it again and resumes", async () => {
	const w = world({ idleMinutes: 30 });
	await w.tool.use("sandbox-a", async () => undefined);
	w.clock.advance(30 * 60_000);
	// The work arrives the moment Azure takes the deallocation.
	let late: Promise<string> | null = null;
	const send = w.azure.send.bind(w.azure);
	w.azure.send = async (r) => {
		const answer = await send(r);
		if (r.path.endsWith("/deallocate")) late = w.tool.use("sandbox-b", async () => "resumed");
		return answer;
	};
	await w.tool.tick();
	assert.ok(late, "the work arrived during the stop");
	assert.equal(await late, "resumed");
	assert.equal(w.tool.state(), "running");
	assert.deepEqual(ops(w), ["start", "backup", "deallocate", "start"]);
});

test("work that arrives during the backup keeps the tool up, and the stop is dropped", async () => {
	const w = world({ idleMinutes: 30 });
	await w.tool.use("sandbox-a", async () => undefined);
	w.clock.advance(30 * 60_000);
	let lease: ReturnType<typeof w.tool.acquire> | null = null;
	const send = w.azure.send.bind(w.azure);
	w.azure.send = async (r) => {
		const answer = await send(r);
		if (r.method === "PUT" && r.path.includes("/runCommands/") && !lease) lease = w.tool.acquire("sandbox-b");
		return answer;
	};
	await w.tool.tick();
	assert.ok(lease, "the work arrived during the backup");
	const held = await lease!;
	assert.equal(w.tool.state(), "running");
	assert.deepEqual(ops(w), ["start", "backup"]);
	w.tool.release(held);
	w.clock.advance(30 * 60_000);
	await w.tool.tick();
	assert.equal(w.tool.state(), "deallocated");
	assert.deepEqual(ops(w), ["start", "backup", "backup", "deallocate"], "the work during the first backup is in the second");
});

test("a failed start rejects every waiter, and the next request resumes once the VM runs", async () => {
	const w = world();
	w.azure.bootMs = 60 * 60_000;
	const a = w.tool.acquire("sandbox-a");
	const b = w.tool.acquire("sandbox-b");
	await assert.rejects(a, /did not happen/);
	await assert.rejects(b, /did not happen/);
	w.clock.advance(60 * 60_000);
	assert.equal(await w.tool.use("sandbox-c", async () => "resumed"), "resumed");
	assert.equal(w.tool.state(), "running");
});

test("a VM that never sits idle is backed up once its last backup is 24 hours old, at the first idle moment, and keeps running", async () => {
	const w = world({ idleMinutes: 30 });
	await w.tool.use("sandbox-a", async () => undefined);
	const up = w.clock.now();
	// Work every 20 minutes: the tool is never idle for 30 minutes, so it never stops, and between two pieces of work
	// nothing holds it.
	for (let i = 0; i < 80; i++) {
		w.clock.advance(20 * 60_000);
		await w.tool.use("sandbox-a", async () => undefined);
		await w.tool.tick();
	}
	assert.deepEqual(ops(w), ["start", "backup"]);
	assert.deepEqual(triggers(w), ["idle:ok"]);
	const at = w.recorded[0]!.at;
	assert.ok(at >= up + 24 * H && at < up + 24 * H + 20 * 60_000, "the first idle moment once the last backup, here the start, is 24 hours old");
	assert.equal(w.tool.state(), "running");
});

// SF10: CI jobs write to GitLab (job logs, artifacts, pipeline state), so CI work since the last backup is work the stop
// backs up, as a lease is.
test("CI work alone since the last backup is backed up before the stop", async () => {
	let busy = false;
	const w = world({ idleMinutes: 30, busy: () => busy });
	await w.tool.use("sandbox-a", async () => undefined);
	// Work every 20 minutes until the day's backup runs at an idle moment, which leaves nothing unsaved. The loop is
	// bounded in virtual time: the fakes answer on promises alone, so a test timeout never fires on an endless loop.
	const by = w.clock.now() + 26 * H;
	while (!w.recorded.length && w.clock.now() < by) {
		w.clock.advance(20 * 60_000);
		await w.tool.use("sandbox-a", async () => undefined);
		await w.tool.tick();
	}
	assert.deepEqual(triggers(w), ["idle:ok"]);
	busy = true;
	for (let i = 0; i < 4; i++) {
		w.clock.advance(10 * 60_000);
		await w.tool.tick();
	}
	busy = false;
	await w.tool.tick();
	assert.equal(w.tool.state(), "deallocated");
	assert.deepEqual(triggers(w), ["idle:ok", "stop:ok"], "the CI work is backed up before the VM deallocates");
});

test("a VM whose work never pauses is backed up under the work once the idle minutes pass after the 24 hours", async () => {
	const w = world({ idleMinutes: 30 });
	const lease = await w.tool.acquire("sandbox-a");
	const up = w.clock.now();
	for (let i = 0; i < 25 * 6; i++) {
		w.clock.advance(10 * 60_000);
		await w.tool.tick();
	}
	assert.deepEqual(ops(w), ["start", "backup"]);
	assert.deepEqual(triggers(w), ["forced:ok"]);
	const at = w.recorded[0]!.at;
	assert.ok(at >= up + 24.5 * H && at < up + 24.5 * H + 10 * 60_000, "no idle moment came within 30 minutes of the 24 hours");
	assert.equal(w.tool.state(), "running");
	assert.equal(((await w.glSend({ operation: "version.get", params: {}, query: {}, body: null, key: null })) as { version: string }).version, "17.5.2", "the work under the backup goes on");
	// The work held through the backup changed data after it, so the stop backs up again.
	w.tool.release(lease);
	w.clock.advance(30 * 60_000);
	await w.tool.tick();
	assert.deepEqual(ops(w), ["start", "backup", "backup", "deallocate"]);
	assert.deepEqual(triggers(w), ["forced:ok", "stop:ok"]);
});

// Work every 20 minutes for two hours, so the tool never idles 30 minutes: the backups it took meanwhile.
async function twoHoursOfWork(w: ReturnType<typeof world>): Promise<number> {
	await w.tool.use("sandbox-a", async () => undefined);
	const up = w.clock.now();
	for (let i = 0; i < 6; i++) {
		w.clock.advance(20 * 60_000);
		await w.tool.use("sandbox-a", async () => undefined);
		await w.tool.tick();
	}
	return up;
}

test("a restarted executor counts the day from the last recorded backup: restarted 23 hours after it, a busy VM backs up within the hour, not a day later", async () => {
	const restart = Date.parse("2026-12-11T09:00:00Z");
	const w = world({ idleMinutes: 30, vm: "running", lastBackup: { at: restart - 23 * H, ok: true } });
	assert.equal(w.clock.now(), restart);
	const up = await twoHoursOfWork(w);
	assert.deepEqual(triggers(w), ["idle:ok"]);
	const at = w.recorded[0]!.at;
	assert.ok(at >= restart + H && at <= up + H, "the first quiet moment once the recorded backup is 24 hours old");
	assert.deepEqual(ops(w), ["backup"], "the VM it found running was not started again");
});

test("a restarted executor that finds the VM off counts the day from its start after a good backup, and from the failed one after a failure", async () => {
	const restart = Date.parse("2026-12-11T09:00:00Z");
	const good = world({ idleMinutes: 30, lastBackup: { at: restart - 23 * H, ok: true } });
	await twoHoursOfWork(good);
	assert.deepEqual(triggers(good), [], "the data has not changed since the good backup, so the day counts from the start");
	const failed = world({ idleMinutes: 30, lastBackup: { at: restart - 23 * H, ok: false } });
	const up = await twoHoursOfWork(failed);
	assert.deepEqual(triggers(failed), ["idle:ok"]);
	assert.ok(failed.recorded[0]!.at <= up + 20 * 60_000, "the failed backup left the data unsaved and its hour's retry is past, so the first quiet moment backs up");
});

test("a restarted executor that finds the VM running with no work reads its power state at the first tick: the dispatch port sees it, and it backs up and deallocates after the idle minutes", async () => {
	const restart = Date.parse("2026-12-11T09:00:00Z");
	const w = world({ idleMinutes: 30, vm: "running", lastBackup: { at: restart - H, ok: true } });
	const port = dispatchPort({ dispatch: async () => [{ ok: true, business: w.newVenture(), ci_job: 1, execution: null }] }, w.tool);
	w.clock.advance(60_000);
	await w.tool.tick();
	assert.equal(w.tool.state(), "running");
	assert.equal((await port({ fixes: [], merges: [], exceptions: [], archives: [], sandboxed: false })).started.length, 1, "the runner poll reads GitLab while the VM runs");
	for (let i = 0; i < 48 * 6; i++) {
		w.clock.advance(10 * 60_000);
		await w.tool.tick();
	}
	assert.deepEqual([w.azure.power("vm-gitlab"), w.tool.state()], ["deallocated", "deallocated"]);
	assert.deepEqual(ops(w), ["backup", "deallocate"], "the process before it may have worked on the VM, so the stop backs it up");
	assert.deepEqual(triggers(w), ["stop:ok"]);
	assert.ok(w.recorded[0]!.at <= restart + 41 * 60_000, "the idle minutes count from the first tick");
});

test("a failed backup is recorded as failed, the VM still deallocates, and the stop after the next run backs up again", async () => {
	const w = world({ idleMinutes: 30 });
	w.azure.failCommands = true;
	await w.tool.use("sandbox-a", async () => undefined);
	w.clock.advance(30 * 60_000);
	await w.tool.tick();
	assert.deepEqual(triggers(w), ["stop:failed"]);
	assert.equal(w.tool.state(), "deallocated", "the disk keeps the data");
	w.azure.failCommands = false;
	await w.tool.use("sandbox-b", async () => undefined);
	w.clock.advance(30 * 60_000);
	await w.tool.tick();
	assert.deepEqual(triggers(w), ["stop:failed", "stop:ok"]);
});

// N2: a busy VM whose backup failed is not left a day more without a good one.
test("a failed backup is retried an hour later, not the next day", async () => {
	const w = world({ idleMinutes: 30 });
	const lease = await w.tool.acquire("sandbox-a");
	w.azure.failCommands = true;
	const by = w.clock.now() + 26 * H;
	while (!w.recorded.length && w.clock.now() < by) {
		w.clock.advance(10 * 60_000);
		await w.tool.tick();
	}
	assert.deepEqual(triggers(w), ["forced:failed"]);
	const failed = w.recorded[0]!.at;
	w.azure.failCommands = false;
	while (w.recorded.length < 2 && w.clock.now() < failed + 3 * H) {
		w.clock.advance(10 * 60_000);
		await w.tool.tick();
	}
	assert.deepEqual(triggers(w), ["forced:failed", "forced:ok"]);
	assert.ok(w.recorded[1]!.at <= failed + H + 40 * 60_000, "an hour after the failure, plus the idle minutes' grace under work");
	w.tool.release(lease);
});

test("a backup whose record fails is kept, the tick reports the failure, and the next tick records it", async () => {
	let down = true;
	const got: Backup[] = [];
	const w = world({
		idleMinutes: 30,
		record: async (b) => {
			if (down) throw new Error("the record store is down");
			got.push(b);
		},
	});
	await w.tool.use("sandbox-a", async () => undefined);
	w.clock.advance(30 * 60_000);
	await assert.rejects(w.tool.tick(), /the record store is down/);
	assert.equal(w.tool.state(), "deallocated", "the stop went on");
	down = false;
	await w.tool.tick();
	assert.deepEqual(
		got.map((b) => `${b.trigger}:${b.ok}`),
		["stop:true"],
	);
});

test("a month of daily stops keeps the VM under Azure's 25 managed run commands: each backup command is deleted once it ends", async () => {
	const w = world({ idleMinutes: 30 });
	for (let day = 0; day < 30; day++) {
		await w.tool.use("sandbox-a", async () => undefined);
		w.clock.advance(30 * 60_000);
		await w.tool.tick();
		w.clock.advance(23 * H);
	}
	assert.deepEqual(new Set(triggers(w)), new Set(["stop:ok"]));
	assert.equal(w.recorded.length, 30, "one backup a day");
	assert.equal(w.azure.commands.size, 0);
	assert.equal(w.azure.received.filter((r) => r.method === "DELETE").length, 30);
});

test("a backup first deletes the ended backup commands a process before it left, and leaves a running one alone", async () => {
	const w = world({ idleMinutes: 30 });
	for (let i = 0; i < 24; i++) w.azure.commands.set(`office-backup-old${i}`, { script: "", state: "Succeeded", until: 0, exitCode: 0 });
	w.azure.commands.set("office-backup-running", { script: "", state: "Running", until: Number.MAX_SAFE_INTEGER, exitCode: 0 });
	await w.tool.use("sandbox-a", async () => undefined);
	w.clock.advance(30 * 60_000);
	await w.tool.tick();
	assert.deepEqual(triggers(w), ["stop:ok"], "the VM held 25 commands, so without the sweep this backup could not start");
	assert.deepEqual([...w.azure.commands.keys()], ["office-backup-running"]);
});

test("under an owner stop the tool's start, its minute's check, the runner poll, a runner's registration and the version check send nothing (spec 07)", async () => {
	const w = world({ vm: "running" });
	w.ventures.push({ business: w.newVenture(), project: 1, job: jobOf("job-a") });
	const sent: unknown[] = [];
	const releases = direct(RELEASES, { send: async (r) => void sent.push(r) }, { credential: () => "", stopped: w.stopped });
	const check = versionCheck({ releases, current: async () => "17.5.2", policy: { max_minor_releases_behind: 2, security_patch_days: 7 }, now: w.clock.now });
	w.stop.on = true;
	await assert.rejects(w.tool.tick(), OwnerStopped);
	await assert.rejects(w.tool.acquire("sandbox-a"), OwnerStopped);
	await assert.rejects(w.ci.dispatch(), OwnerStopped);
	await assert.rejects(registerRunner(w.glSend, w.newVenture(), "runner-a"), OwnerStopped);
	await assert.rejects(check(), OwnerStopped);
	assert.deepEqual([w.azure.received.length, w.gl.received.length, sent.length], [0, 0, 0]);
	w.stop.on = false;
	await w.tool.tick();
	assert.equal(w.tool.state(), "running", "once the stop lifts, the check reads the VM again");
});

test("the compute manifest has no resize: a size change is refused before it is built", () => {
	const params = { subscription: "s", group: "g", vm: "vm-gitlab" };
	assert.throws(() => requestFor(COMPUTE, { operation: "vm.resize", params, query: {}, body: { properties: { hardwareProfile: { vmSize: "Standard_F8s_v2" } } }, key: null }, "t"), Disallowed);
	assert.ok(!Object.values(COMPUTE.operations).some((op) => op.method === "PATCH" || (op.method === "PUT" && !op.path.includes("runCommands"))));
});
