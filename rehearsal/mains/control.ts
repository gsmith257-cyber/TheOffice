// The night's control (lead decision L23). It reads packages/control/loop/main.ts's environment, plus OFFICE_CLOCK_FILE
// and MEMOS, the folder of research memos it imports in place of research/, and starts control on the offset clock with
// the executor's internal port as its ExecutorPorts. control's own log goes to stderr, so its one ready line on stdout is
// {type: "control.started", url, findings}: the findings name each cycle and port it lacks. Over the IPC channel the
// driver asks `settled`, answered once no cycle control started is still in flight.
import { spawn } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Environment } from "../../packages/core/connector/manifest.ts";
import type { LegalEntityId } from "../../packages/core/ids.ts";
import { repo } from "../../packages/control/brain/repo.ts";
import { httpWorker } from "../../packages/control/brain/worker.ts";
import { brainCycles, bundleDir, type ControlEnv, type ControlKeys, StartRefused, startControl } from "../../packages/control/loop/main.ts";
import { HOSTING } from "../agents/launch.ts";
import { brainPaths } from "../venture.ts";
import { serveFiles, siteFiles } from "../checks/run.ts";
import { executorPorts } from "../../packages/executor/main.ts";
import { loopClock, offsetClock } from "../clock.ts";
import { DISPUTE_DAYS } from "../policy.ts";
import { answer, need } from "./ipc.ts";

const env: ControlEnv = {
	OFFICE_ENV: need("OFFICE_ENV") as Environment,
	DATABASE_URL: need("DATABASE_URL"),
	ENTITY: need("ENTITY") as LegalEntityId,
	ENTITY_TZ: need("ENTITY_TZ"),
	PORT: Number(need("PORT")),
	EXECUTOR_INTERNAL: need("EXECUTOR_INTERNAL"),
	// The ventures' live sites, https://<app>.<SITES_DOMAIN>: the night serves rehearsal/checks/site/ for each app.
	SITES_DOMAIN: process.env.SITES_DOMAIN ?? "sites.rehearsal.example.com",
	// What control fills the stack's templates from, as run.ts gives it (L156).
	...HOSTING,
};
// control's fetch: a venture's site answers from the fixture site's files (rehearsal/checks/site/) as text, since
// fakeFetch answers JSON and the checks read pages; every other request, such as the executor's internal port, goes
// out as before.
const site = serveFiles(siteFiles());
const controlFetch: typeof fetch = async (input, init) => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	if (!new URL(url).host.endsWith(`.${env.SITES_DOMAIN}`)) return fetch(input, init);
	const a = await site(url);
	return new Response(a.body, { status: a.status, headers: { "content-type": "text/html" } });
};
// The night compresses 21 days into minutes, and the driver jumps up to an hour at a time. Two cycles whose spec cadence
// is shorter than that miss only because of the compression, so the night runs them on its own cadence: audit.segment
// at the audit job's six-hour cron (run.ts), and runners.dispatch hourly. Running them at 15 and 1 minutes would take
// about 2,000 and 30,000 driver stops. Each deadline is 30 minutes longer than its interval, so a run that a jump lands
// on late still starts and completes before it misses. control's start line names both overrides.
const CADENCE = { "runners.dispatch": { everyMinutes: 60, deadlineMinutes: 90 }, "audit.segment": { everyMinutes: 360, deadlineMinutes: 390 } } as const;
const keys: ControlKeys = {
	owner: createPublicKey(readFileSync(need("OWNER_PUBLIC_KEY"), "utf8")),
	signing: createPrivateKey(readFileSync(need("SIGNING_KEY"), "utf8")),
	internal: readFileSync(need("INTERNAL_KEY"), "utf8").trim(),
	unsubscribe: Buffer.from(readFileSync(need("UNSUBSCRIBE_KEY"), "utf8").trim(), "utf8"),
	// The console key (L88), as control's main reads CONSOLE_KEY: it opens only the /console routes the night's console
	// process calls.
	...(process.env.CONSOLE_KEY ? { console: readFileSync(process.env.CONSOLE_KEY, "utf8").trim() } : {}),
};

// The brain: with BRAIN_PYTHON, a Python with packages/brain/requirements.txt, the worker packages/brain/server.py runs
// beside control on loopback with no auth, since the night holds no Entra token, and control's three BRAIN_* variables
// name its repository, its address and the bundle directory under the night's work folder.
async function brainWorker(python: string): Promise<{ BRAIN_DIR: string; BRAIN_WORKER_URL: string; BRAIN_BUNDLES: string }> {
	const paths = brainPaths(need("OFFICE_CLOCK_FILE"));
	mkdirSync(paths.bundles, { recursive: true });
	if (!(await repo(paths.dir).exists())) await repo(paths.dir).init();
	const p = spawn(python, [fileURLToPath(new URL("../../packages/brain/server.py", import.meta.url)), "--repo", paths.dir, "--index", paths.index, "--port", "0", "--no-auth", "--hash-embedder", "256"], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
	process.once("exit", () => p.kill());
	const port = await new Promise<string>((resolve, reject) => {
		p.stdout.on("data", (b: Buffer) => {
			const m = /listening (\d+)/.exec(String(b));
			if (m) resolve(m[1]!);
		});
		p.once("exit", (code) => reject(new Error(`the brain worker exited ${code}`)));
	});
	return { BRAIN_DIR: paths.dir, BRAIN_WORKER_URL: `http://127.0.0.1:${port}`, BRAIN_BUNDLES: paths.bundles };
}

try {
	const clock = loopClock(offsetClock(need("OFFICE_CLOCK_FILE")));
	const b = process.env.BRAIN_PYTHON ? await brainWorker(process.env.BRAIN_PYTHON) : null;
	const control = await startControl(env, {
		clock,
		...(b ? { brain: brainCycles({ entity: env.ENTITY, dir: b.BRAIN_DIR, worker: httpWorker(b.BRAIN_WORKER_URL), bundles: bundleDir(b.BRAIN_BUNDLES, () => new Date(clock.now())), at: () => clock.now() }) } : {}),
		keys,
		stack: true,
		...(process.env.MEMOS ? { memos: process.env.MEMOS } : {}),
		fetchFn: controlFetch,
		cadence: CADENCE,
		// The fake processor's disputes.window_days, which the rehearsal policy's dispute_days matches: reconcile.daily holds
		// the policy to it (G-14), and to the Stripe manifest's 120 days without it.
		disputeDays: DISPUTE_DAYS,
		ports: executorPorts(env.EXECUTOR_INTERNAL, async () => keys.internal, fetch),
		log: (line) => process.stderr.write(`${line}\n`),
	});
	console.log(JSON.stringify({ type: "control.started", url: control.url, findings: control.findings, cadence: CADENCE }));
	answer({ settled: async () => (await control.settled(), true) });
	const stop = () => void control.stop().then(() => process.exit(0));
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
} catch (err) {
	console.error(err instanceof StartRefused ? err.message : `control: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
