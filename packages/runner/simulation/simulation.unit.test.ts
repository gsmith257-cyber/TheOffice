// The simulation runner's code and sandbox (build plan PR-15c, gate G-65). With no holdbacks its code returns what the
// reference model returns, to the bit, and passes the reference's own checks. Holdbacks are exact to the cent. The
// sandbox returns what the code returns, stops a run at its CPU cap, and closes the network, Unix sockets, other
// processes, node:sqlite, file writes, reads outside its folder and child processes. Perf: 20,000 runs of the
// digest example in the sandbox in under 5 seconds.
//   node --test packages/runner/simulation/simulation.unit.test.ts
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism, homedir, loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { type Inputs as ReferenceInputs, simulate as reference } from "../../../spec/research/simulate.ts";
import { inputsOf } from "./run.ts";
import { codeVersion, runSandboxed, sandboxed } from "./sandbox.ts";
import { heldCents, type Holdbacks, type Inputs, simulate } from "./subscription.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
// The research document's $49 digest example, as spec/research/simulate.ts --example runs it.
const EXAMPLE: ReferenceInputs = { price: 49, variable_cost: 9, monthly_spend: 140, months: 3, cac: { low: 30, mode: 60, high: 120 }, monthly_churn: 0.25, first_month_refund: 0.1, signal_sales: 5, runs: 20_000, seed: 42 };
const FIXED = { ...EXAMPLE, cac: { low: 50, mode: 50, high: 50 }, monthly_churn: 0, first_month_refund: 0, months: 1, monthly_spend: 500 };
const plain = (x: ReferenceInputs): Inputs => ({ ...x, holdbacks: null });
// The launch treasury policy's holdbacks, with the digest's 30-day refund window, $15 dispute fee and $49 price.
const H: Holdbacks = { refund_window_days: 30, refund_window_share_bps: 10_000, dispute_share_bps: 1_000, dispute_days: 120, dispute_fee_cents: 1_500, price_cents: 4_900 };
// A digest model record whose simulation is the research document's example, with a pass rule of five paid orders,
// which is the simulation's signal.
const DIGEST = {
	simulation: {
		price_cents: { low: 3_900, base: 4_900, high: 5_900, source: "forecast" },
		variable_cost_cents: { low: 700, base: 900, high: 1_200, source: "forecast" },
		cac_cents: { low: 3_000, base: 6_000, high: 12_000, source: "forecast" },
		monthly_churn_bps: { low: 1_500, base: 2_500, high: 4_000, source: "forecast" },
		first_month_refund_bps: { low: 500, base: 1_000, high: 2_000, source: "forecast" },
		monthly_spend_cents: 14_000,
		months: 3,
		refund_window_days: 30,
		dispute_fee_cents: 1_500,
	},
	test: { pass_at_least: 5 },
};
const POLICY = { refund_window_share_bps: 10_000, dispute_share_bps: 1_000, dispute_days: 120 };
// A sandbox outcome without a failure's detail, which names exit codes and times that vary.
const failureOf = (o: { ok: true } | { ok: false; failure: string }) => (o.ok ? o : { ok: false, failure: o.failure });

test("with no holdbacks the runner's code returns exactly what the reference model returns", () => {
	const cases: ReferenceInputs[] = [EXAMPLE, FIXED, { ...EXAMPLE, cac: { low: 60, mode: 90, high: 150 } }, { ...FIXED, months: 2, monthly_churn: 0.2 }, { ...FIXED, first_month_refund: 0.5 }];
	for (let seed = 0; seed < 20; seed++) cases.push({ ...EXAMPLE, seed: seed * 2_654_435_761, runs: 500 });
	for (const x of cases) assert.deepEqual(simulate(plain(x)), { ...reference(x), mean_held: 0 }, JSON.stringify(x));
});

test("the reference's --check passes, and its cases pass on the runner's code", () => {
	const run = spawnSync(process.execPath, ["spec/research/simulate.ts", "--check"], { cwd: ROOT, encoding: "utf8" });
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.equal(run.stdout.trim(), "ok: deterministic, accurate on the fixed case, and monotonic in acquisition cost");
	const a = simulate(plain(EXAMPLE));
	assert.deepEqual(simulate(plain(EXAMPLE)), a);
	// A fixed $50 CAC, $500 spend, one month: 10 subscribers expected, so -$100, and P(at least 5 sales) = 0.9707.
	const fixed = simulate(plain(FIXED));
	assert.ok(Math.abs(fixed.mean_net + 100) <= 3, String(fixed.mean_net));
	assert.ok(Math.abs(fixed.p_signal - 0.9707) <= 0.01, String(fixed.p_signal));
	// Half refunded: -$300. 20% churn over two months: +$120.
	assert.ok(Math.abs(simulate(plain({ ...FIXED, first_month_refund: 0.5 })).mean_net + 300) <= 3);
	assert.ok(Math.abs(simulate(plain({ ...FIXED, monthly_churn: 0.2, months: 2 })).mean_net - 120) <= 5);
	assert.ok(simulate(plain({ ...FIXED, cac: { low: 20, mode: 50, high: 80 } })).mean_net - fixed.mean_net > 10);
	const dearer = simulate(plain({ ...EXAMPLE, cac: { low: 60, mode: 90, high: 150 } }));
	assert.ok(dearer.mean_net < a.mean_net && dearer.p_signal < a.p_signal);
});

test("a payment holds its refund share until the refund window closes, then its dispute share and fee until day 120, each rounded up", () => {
	assert.deepEqual([0, 29, 30, 119, 120, 400].map((age) => heldCents(H, age, false)), [4_900, 4_900, 1_990, 1_990, 0, 0]);
	// A payment refunded in full holds the fee alone until the dispute window closes.
	assert.deepEqual([0, 30, 119, 120].map((age) => heldCents(H, age, true)), [1_500, 1_500, 1_500, 0]);
	// Shares round up to the cent: 10% of $49.99 is 499.9 cents, so 500, and half of it 2,499.5, so 2,500.
	assert.equal(heldCents({ ...H, price_cents: 4_999 }, 30, false), 500 + 1_500);
	assert.equal(heldCents({ ...H, price_cents: 4_999, refund_window_share_bps: 5_000 }, 0, false), 2_500);
	// No refund window: the dispute share from the first day.
	assert.equal(heldCents({ ...H, refund_window_days: 0 }, 0, false), 1_990);
});

test("a payment refunded in full holds its dispute fee for the dispute window from its refund, not from its payment", () => {
	// Five months of about ten $50 sales, each refunded in its first month. The refund falls by the end of that month at
	// the latest, so the fee of a payment made 120 days before the window's end, refunded 90 days before it, is still
	// held. Only the first month's, refunded 120 days before, is not: four months of ten fees of $15.
	const held = simulate({ ...FIXED, months: 5, first_month_refund: 1, holdbacks: H }).mean_held;
	assert.ok(Math.abs(held - 4 * 10 * 15) < 5, String(held));
});

test("holdbacks lower each run's net by what is still held at the window's end, and move nothing else", () => {
	for (const x of [EXAMPLE, FIXED, { ...EXAMPLE, months: 6, seed: 7 }]) {
		const [without, held] = [simulate(plain(x)), simulate({ ...x, holdbacks: H })];
		assert.ok(held.mean_held > 0);
		assert.ok(Math.abs(held.mean_net - (without.mean_net - held.mean_held)) < 1e-9, JSON.stringify(x));
		assert.equal(held.p_signal, without.p_signal);
		assert.ok(held.expected_loss <= without.expected_loss);
	}
	// One month at a fixed CAC with no refunds: each subscriber's payment is 30 days old at the window's end, past the
	// refund window, so it holds 10% of $49 and the $15 fee, $19.90. The mean held is $19.90 a subscriber, and the mean
	// subscriber count is (mean net + $500) / $40.
	const [without, held] = [simulate(plain(FIXED)), simulate({ ...FIXED, holdbacks: H })];
	assert.ok(Math.abs(held.mean_held - (19.9 * (without.mean_net + 500)) / 40) < 1e-9, String(held.mean_held));
});

test("the inputs come from the model record: cents to dollars, basis points to shares, and one assumption moved for a sensitivity run", () => {
	const base = inputsOf(DIGEST, { kind: "base" }, 42, 20_000, POLICY);
	assert.deepEqual(base, { ...EXAMPLE, holdbacks: H });
	// With no holdbacks the digest record runs as the research document's example does.
	assert.deepEqual(simulate({ ...base, holdbacks: null }), { ...reference(EXAMPLE), mean_held: 0 });
	assert.deepEqual(inputsOf(DIGEST, { kind: "sensitivity", assumption: "cac_cents", at: "low" }, 42, 20_000, POLICY).cac, { low: 30, mode: 30, high: 30 });
	const dear = inputsOf(DIGEST, { kind: "sensitivity", assumption: "price_cents", at: "high" }, 42, 20_000, POLICY);
	assert.deepEqual([dear.price, dear.holdbacks!.price_cents, dear.cac], [59, 5_900, EXAMPLE.cac]);
	assert.equal(inputsOf(DIGEST, { kind: "sensitivity", assumption: "monthly_churn_bps", at: "high" }, 42, 20_000, POLICY).monthly_churn, 0.4);
});

test("the sandbox returns exactly what the code returns, with the CPU time it used, under one code version", async () => {
	const x: Inputs = { ...EXAMPLE, runs: 2_000, holdbacks: H };
	const out = await runSandboxed(x, 60);
	assert.ok(out.ok, JSON.stringify(out));
	assert.deepEqual(out.result, simulate(x));
	assert.ok(Number.isSafeInteger(out.cpu_ms) && out.cpu_ms >= 0);
	assert.match(codeVersion(), /^[0-9a-f]{64}$/);
	assert.equal(codeVersion(), codeVersion());
	// The Node version that runs the code is part of it, since its floating point and sort may change.
	assert.equal(codeVersion(), codeVersion(process.version));
	assert.notEqual(codeVersion(), codeVersion("v0.0.0"));
});

test("a host that refuses the sandbox's namespaces fails the run closed as sandbox_unavailable, and never runs it unsandboxed", async () => {
	// `false` stands in for unshare on a host whose user namespaces are off: it refuses whatever it is asked.
	const out = await runSandboxed({ ...EXAMPLE, runs: 2_000, holdbacks: H }, 60, { unshare: "false" });
	assert.deepEqual(failureOf(out), { ok: false, failure: "sandbox_unavailable" });
});

test("Unit: a run past its CPU cap is stopped by the kernel and reported cpu_cap, before the wall-clock backstop", async () => {
	const started = Date.now();
	const out = await runSandboxed({ ...EXAMPLE, runs: 100_000_000, holdbacks: H }, 1);
	assert.deepEqual(failureOf(out), { ok: false, failure: "cpu_cap" });
	assert.ok(Date.now() - started < 12_000, `${Date.now() - started} ms`);
});

test("a SIGKILL reads cpu_cap only when the process used its CPU cap: the kernel's is, and a process's own or 1 GiB is a crash", async () => {
	// The kernel's SIGKILL, one CPU second past the cap, for a process that ignores SIGXCPU. The collector's threads add
	// CPU time beside its own, so it gets there in less wall time than CPU time.
	const spun = await sandboxed("probe.ts", ["spin"], "", 1);
	assert.deepEqual(failureOf(spun), { ok: false, failure: "cpu_cap" });
	assert.match(spun.ok ? "" : spun.detail, /exit 137 /);
	// Its own SIGKILL after it used the cap, past the SIGXCPU it ignored, is the cap's too.
	assert.deepEqual(failureOf(await sandboxed("probe.ts", ["spin", "1.5"], "", 1)), { ok: false, failure: "cpu_cap" });
	// Its own, with almost no CPU time but more wall time than the cap plus a second.
	assert.deepEqual(failureOf(await sandboxed("probe.ts", ["kill", "2500"], "", 1)), { ok: false, failure: "crashed" });
	assert.deepEqual(failureOf(await sandboxed("probe.ts", ["alloc"], "", 5)), { ok: false, failure: "crashed" });
});

// An unshare that runs the real one with `shims` first on PATH, so that one step of the sandbox's setup fails as it
// might on another host. Each shim is a shell script that fails or runs the real command.
function shimmed(shims: Record<string, string>): { unshare: string; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "theoffice-sandbox-shim-"));
	mkdirSync(join(dir, "bin"));
	for (const [name, body] of Object.entries(shims)) writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\nPATH=/usr/bin:/bin:/usr/sbin:/sbin exec ${name} "$@"\n`, { mode: 0o755 });
	writeFileSync(join(dir, "unshare"), `#!/bin/sh\nPATH=${join(dir, "bin")}:$PATH exec unshare "$@"\n`, { mode: 0o755 });
	return { unshare: join(dir, "unshare"), dir };
}

test("a setup step that fails, in any pass of the loop or in binding Node's folder, fails the run closed as sandbox_unavailable", async (t) => {
	const x: Inputs = { ...EXAMPLE, runs: 2_000, holdbacks: H };
	// The loop's first pass, /bin, fails whether the host has it as a link or a folder; the passes after it succeed.
	const loop = shimmed(Object.fromEntries(["ln", "mkdir"].map((c) => [c, 'for a; do last=$a; done; [ "$last" = bin ] && exit 1'])));
	const node = dirname(process.execPath);
	const bind = shimmed({ mount: `for a; do [ "$a" = "${node}" ] && exit 32; done` });
	try {
		assert.deepEqual(failureOf(await runSandboxed(x, 60, loop)), { ok: false, failure: "sandbox_unavailable" });
		if (node.startsWith("/usr/")) return t.skip("Node's folder is under /usr, which every setup binds");
		assert.deepEqual(failureOf(await runSandboxed(x, 60, bind)), { ok: false, failure: "sandbox_unavailable" });
	} finally {
		for (const s of [loop, bind]) rmSync(s.dir, { recursive: true, force: true });
	}
});

test("an old root with a mount stacked on it is detached whole, so the run starts and returns what the code returns", async () => {
	// A host's root can hold mounts stacked on one another. pivot_root's shim stacks one on the old root at /old, inside
	// the sandbox's own mount namespace, so a single umount of /old would leave the old root and fail the setup.
	const x: Inputs = { ...EXAMPLE, runs: 2_000, holdbacks: H };
	const stacked = shimmed({ pivot_root: 'PATH=/usr/bin:/bin:/usr/sbin:/sbin pivot_root "$@" || exit 1\nexec mount -n -t tmpfs -o size=4k tmpfs /old' });
	try {
		const out = await runSandboxed(x, 60, stacked);
		assert.ok(out.ok, JSON.stringify(out));
		assert.deepEqual(out.result, simulate(x));
	} finally {
		rmSync(stacked.dir, { recursive: true, force: true });
	}
});

test("the CPU cap is the run's own: about 2 CPU seconds of work stops at a cap of 1 and finishes at a cap of 3", async () => {
	// 2,500,000 runs of the example take about 1.8 CPU seconds here, whatever the machine's load.
	const x: Inputs = { ...EXAMPLE, runs: 2_500_000, holdbacks: null };
	const tight = await runSandboxed(x, 1);
	assert.deepEqual(failureOf(tight), { ok: false, failure: "cpu_cap" });
	const room = await runSandboxed(x, 3);
	assert.ok(room.ok, JSON.stringify(room));
	assert.ok(room.cpu_ms > 1_000 && room.cpu_ms < 3_000, `${room.cpu_ms} ms`);
});

test("Unit: a run that waits without using CPU is stopped at the wall-clock backstop, and nothing of it is left running", { timeout: 90_000 }, async () => {
	// The probe's block mode waits for at most a minute, so a missing backstop fails this test rather than hanging it.
	const mark = `wall-${process.pid}-${Date.now()}`;
	const started = Date.now();
	const out = await sandboxed("probe.ts", ["block", mark], "", 1);
	assert.deepEqual(failureOf(out), { ok: false, failure: "wall_cap" });
	// Twice the cap plus 10 seconds: 12 seconds for a cap of 1.
	assert.ok(Date.now() - started >= 12_000 && Date.now() - started < 20_000, `${Date.now() - started} ms`);
	// The kernel kills the process-id namespace once unshare is stopped, so no process with the mark remains.
	const left = () =>
		readdirSync("/proc")
			.filter((p) => /^\d+$/.test(p))
			.filter((p) => {
				try {
					return readFileSync(`/proc/${p}/cmdline`, "utf8").includes(mark);
				} catch {
					return false;
				}
			});
	for (let i = 0; i < 20 && left().length; i++) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(left(), []);
});

test("the sandbox closes the network, Unix sockets, other processes, node:sqlite, file writes, reads outside its folder and child processes, and passes no environment", async () => {
	// What the probe tries to reach is this test's own: a TCP port, a Unix socket in each folder where the runner's user
	// can write (the temporary folders, shared memory and its home), and a process it started. In each folder the
	// probe also listens on a socket of its own.
	const server = createServer((socket) => socket.end());
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const dirs = ["/tmp/", "/var/tmp/", "/dev/shm/", join(homedir(), ".")].filter((d) => existsSync(d)).map((d) => mkdtempSync(`${d}theoffice-sandbox-`));
	const unix = dirs.map(() => createServer((socket) => socket.end()));
	await Promise.all(unix.map((u, i) => new Promise<void>((resolve) => u.listen(join(dirs[i]!, "probe.sock"), resolve))));
	const listens = dirs.map((d) => join(d, "listen.sock"));
	// The probe's socket in its own folder, which the sandbox binds read-only.
	const own = fileURLToPath(new URL("listen.sock", import.meta.url));
	const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
	const args = [String((server.address() as { port: number }).port), dirs.map((d) => join(d, "probe.sock")).join(","), String(sleeper.pid), listens.join(",")];
	const all = (v: string) => dirs.map(() => v);
	try {
		// The same probe outside the sandbox reaches each of them, so the sandbox is what closes them. A run of this test
		// that was killed can leave its own socket behind.
		rmSync(own, { force: true });
		const child = spawn(process.execPath, [fileURLToPath(new URL("probe.ts", import.meta.url)), ...args], { cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
		assert.equal(await new Promise((resolve) => child.on("close", resolve)), 0);
		const { tcp, unix: sockets, listen, own: mine, kill, sqlite } = JSON.parse(out);
		assert.deepEqual({ tcp, sockets, listen, mine, kill, sqlite }, { tcp: "allowed", sockets: all("allowed"), listen: all("allowed"), mine: "allowed", kill: "allowed", sqlite: "allowed" });
		assert.deepEqual([...listens, own].filter((p) => existsSync(p)), [...listens, own]);
		for (const p of [...listens, own]) rmSync(p);
		// Inside, through the path every run takes. No socket outside the sandbox's own read-only folders is there, nor
		// under the host's old root, and nothing is writable, its own folder included, so no socket file is made.
		const ran = await sandboxed("probe.ts", args, "", 10);
		assert.ok(ran.ok, JSON.stringify(ran));
		const inside = JSON.parse(ran.output);
		assert.notEqual(inside.tcp, "allowed");
		assert.ok([...inside.listen, inside.own].every((r: string) => r !== "allowed"), JSON.stringify([...inside.listen, inside.own]));
		assert.deepEqual([...listens, own].filter((p) => existsSync(p)), []);
		const closed = { unix: all("ENOENT"), old: all("ENOENT"), kill: "ESRCH", sqlite: "ERR_UNKNOWN_BUILTIN_MODULE", write: "ERR_ACCESS_DENIED", read: "ERR_ACCESS_DENIED", spawn: "ERR_ACCESS_DENIED" };
		assert.deepEqual({ ...inside, tcp: null, listen: null, own: null }, { tcp: null, listen: null, own: null, ...closed, env: ["PATH"] });
	} finally {
		sleeper.kill("SIGKILL");
		server.close();
		for (const u of unix) u.close();
		for (const d of dirs) rmSync(d, { recursive: true, force: true });
		rmSync(own, { force: true });
		rmSync("/tmp/theoffice-sandbox-probe", { force: true });
	}
});

test("Perf: 20,000 runs of the digest example finish in the sandbox in under 5 seconds", async (t) => {
	const x = inputsOf(DIGEST, { kind: "base" }, 42, 20_000, POLICY);
	const started = performance.now();
	const out = await runSandboxed(x, 60);
	const ms = performance.now() - started;
	assert.ok(out.ok, JSON.stringify(out));
	t.diagnostic(`20,000 runs: ${ms.toFixed(0)} ms wall, ${out.cpu_ms} ms CPU in the sandbox; load average ${loadavg().map((l) => l.toFixed(2)).join(" ")} on ${availableParallelism()} CPUs`);
	assert.ok(ms < 5_000, `${ms} ms`);
});
