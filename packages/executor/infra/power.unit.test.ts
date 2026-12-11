// On-demand start and idle deallocation (build plan PR-12h, Unit: a start request while the VM is deallocated starts
// it, and the waiting work resumes; G-79's idle stop), against the fake Azure and the fake GitLab on a virtual clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Disallowed, requestFor } from "../connector.ts";
import { COMPUTE } from "./send.ts";
import { AUTOMATION, GITLAB_BOOT_MS, world } from "./world.ts";

const ops = (w: ReturnType<typeof world>) => w.azure.received.filter((r) => r.method !== "GET").map((r) => (r.path.includes("/runCommands/") ? "backup" : r.path.split("/").at(-1)));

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
	assert.match(String(w.azure.commands.values().next().value?.script), /office-gitlab-backup/);
});

test("CI work keeps the tool up while no lease is held", async () => {
	let busy = true;
	const w = world({ idleMinutes: 30, busy: () => busy });
	await w.tool.use("sandbox-a", async () => undefined);
	w.clock.advance(31 * 60_000);
	await w.tool.tick();
	assert.equal(w.tool.state(), "running", "a pending or running CI job counts as work");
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

test("the compute manifest has no resize: a size change is refused before it is built", () => {
	const params = { subscription: "s", group: "g", vm: "vm-gitlab" };
	assert.throws(() => requestFor(COMPUTE, { operation: "vm.resize", params, query: {}, body: { properties: { hardwareProfile: { vmSize: "Standard_F8s_v2" } } }, key: null }, "t"), Disallowed);
	assert.ok(!Object.values(COMPUTE.operations).some((op) => op.method === "PATCH" || (op.method === "PUT" && !op.path.includes("runCommands"))));
});
