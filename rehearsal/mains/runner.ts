// The night's runner (lead decision L23). It reads packages/runner/main.ts's environment, plus OFFICE_CLOCK_FILE, and
// starts the runner on the offset clock with packages/runner/fake-cli.ts as its CLI: the night never runs a real agent
// CLI, so a RUNNER_CLI naming anything else stops it. Its one ready line is the entry's runner.started line.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Environment } from "../../packages/core/connector/manifest.ts";
import type { LegalEntityId } from "../../packages/core/ids.ts";
import type { AccountConfig } from "../../packages/runner/ledger.ts";
import { controlMint, controlRelay, controlRequest, startRunner } from "../../packages/runner/main.ts";
import { parseRegistry } from "../../packages/runner/registry.ts";
import { sandboxAt } from "../../packages/runner/sandbox/client.ts";
import { HOST_KEY } from "../../packages/runner/sandbox/host-fixture.ts";
import { localStore } from "../../packages/runner/transcript.ts";
import { scripted } from "../agents/scripts.ts";
import { fakePins } from "../agents/third-party.ts";
import { loopClock, offsetClock } from "../clock.ts";
import { answer, need } from "./ipc.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(REPO, "packages/runner/fake-cli.ts");
if (process.env.RUNNER_CLI && process.env.RUNNER_CLI !== CLI) {
	console.error(`runner: the night runs only ${CLI}, not ${process.env.RUNNER_CLI}`);
	process.exit(2);
}
const control = need("OFFICE_CONTROL_URL");
const file = JSON.parse(readFileSync(need("RUNNER_SETUP"), "utf8")) as { thirdPartyRoot: string; registry: string; accounts: AccountConfig[]; transcripts: string; timeoutMs?: number; pollMs?: number };
fakePins(file.thirdPartyRoot);
// control's run request, checked against its key, with the night's script for the task type appended
// (rehearsal/agents). Each request's answer is logged, so the night's runner.log shows every task the runner asked for
// and how control answered.
const fromControl = controlRequest(control, readFileSync(need("INTERNAL_KEY"), "utf8").trim());
const request = async (task: string) => {
	const r = await fromControl(task);
	console.error("ok" in r ? `runner: request ${task} refused ${r.reason}: ${r.message}` : `runner: request ${task} ${r.task_type}`);
	return scripted(r, clock.nowMs(), need("ENTITY"));
};
const clock = offsetClock(need("OFFICE_CLOCK_FILE"));
// The runner polls on its own tick, on the offset clock, as in production.
const runner = await startRunner(
	{ OFFICE_ENV: need("OFFICE_ENV") as Environment, DATABASE_URL: need("DATABASE_URL"), ENTITY: need("ENTITY") as LegalEntityId },
	{
		clock: loopClock(clock),
		cli: CLI,
		setup: {
			rolesDir: join(REPO, "roles"),
			thirdPartyRoot: file.thirdPartyRoot,
			registry: parseRegistry(JSON.parse(readFileSync(file.registry, "utf8"))),
			accounts: file.accounts,
			store: localStore(file.transcripts),
			mcp: (run, key) => ({ command: process.execPath, args: [join(REPO, "packages/control/tools/mcp.ts")], env: { OFFICE_CONTROL_URL: control, OFFICE_RUN: run, OFFICE_RUN_KEY: key } }),
			timeoutMs: file.timeoutMs ?? 30 * 60_000,
			...(file.pollMs ? { pollMs: file.pollMs } : {}),
			request,
			// A sandboxed task's project token through control's port, which the executor mints on the venture's
			// project with tokens.create at the fake GitLab (L30), as the production entry's runner asks for it.
			mint: controlMint(control, readFileSync(need("INTERNAL_KEY"), "utf8").trim()),
			// Its session runs on the night's sandbox host (mains/sandbox.ts), and this runner carries its calls to control.
			sandbox: sandboxAt({ url: need("SANDBOX_URL"), key: HOST_KEY, control: controlRelay(control) }),
		},
	},
);
console.log(JSON.stringify({ type: "runner.started", entity: process.env.ENTITY, control }));
// The driver asks `settled` before it jumps (L66). Its last jump reaches this process through a watch on the offset
// file, so the answer first fires every tick due by now, then runs one round, then waits until the runner has no round
// in flight. In production the runner polls again within its interval after control's minute tick opens a task. At one
// virtual instant the night's runner tick can read its queue before control's tick opens one, so every settle polls
// once more, and the driver never reads a step's log while a task control opened waits unrun (R3, row 2.08).
answer({ settled: async () => (await clock.advanceTo(clock.now()), await runner.round(), await runner.settled(), true) });
for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => void runner.stop().then(() => process.exit(0)));
