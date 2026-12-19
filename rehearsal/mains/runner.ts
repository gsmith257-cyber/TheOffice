// The night's runner (lead decision L23). It reads packages/runner/main.ts's environment, plus OFFICE_CLOCK_FILE, and
// starts the runner on the offset clock with packages/runner/fake-cli.ts as its CLI: the night never runs a real agent
// CLI, so a RUNNER_CLI naming anything else stops it. Its one ready line is the entry's runner.started line.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Environment } from "../../packages/core/connector/manifest.ts";
import type { LegalEntityId } from "../../packages/core/ids.ts";
import type { AccountConfig } from "../../packages/runner/ledger.ts";
import { controlMint, controlRequest, startRunner } from "../../packages/runner/main.ts";
import { parseRegistry } from "../../packages/runner/registry.ts";
import { PINS, pinDir } from "../../packages/runner/third-party.ts";
import { localStore } from "../../packages/runner/transcript.ts";
import { scripted } from "../agents/scripts.ts";
import { loopClock, offsetClock } from "../clock.ts";
import { pollRounds } from "../rounds.ts";
import { answer, need } from "./ipc.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(REPO, "packages/runner/fake-cli.ts");
if (process.env.RUNNER_CLI && process.env.RUNNER_CLI !== CLI) {
	console.error(`runner: the night runs only ${CLI}, not ${process.env.RUNNER_CLI}`);
	process.exit(2);
}
const control = need("OFFICE_CONTROL_URL");
const file = JSON.parse(readFileSync(need("RUNNER_SETUP"), "utf8")) as { thirdPartyRoot: string; registry: string; accounts: AccountConfig[]; transcripts: string; timeoutMs?: number; pollMs?: number };
// The image's pinned third-party copies (L29). Production's image build fetches each pin at its commit with
// packages/runner/third-party.ts --install, which needs the network the night lacks, so the night makes a fake copy of
// each at start, in the same <root>/<name>/<commit>/<path> folder. Its CLI is a fake and never loads a plugin.
for (const p of PINS) {
	const dir = join(pinDir(file.thirdPartyRoot, p), p.path);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "README.md"), `# The night's fake copy of ${p.name}\n\nThe rehearsal made this folder at start in place of ${p.source} at ${p.commit}. The night's CLIs are fakes and never load it.\n`);
}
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
// The runner's rounds start from this main's poll (rehearsal/rounds.ts, L66), not from startRunner's own tick, which
// keeps its round to itself, so the driver can wait for a session the virtual clock started.
const runner = await startRunner(
	{ OFFICE_ENV: need("OFFICE_ENV") as Environment, DATABASE_URL: need("DATABASE_URL"), ENTITY: need("ENTITY") as LegalEntityId },
	{
		clock: { now: loopClock(clock).now, every: () => () => {} },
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
		},
	},
);
const rounds = pollRounds(clock, () => runner.round(), file.pollMs ?? 60_000, (line) => console.error(line));
console.log(JSON.stringify({ type: "runner.started", entity: process.env.ENTITY, control }));
answer({ settled: async () => (await rounds.settled(), true) });
for (const sig of ["SIGTERM", "SIGINT"] as const)
	process.once(sig, () => {
		rounds.cancel();
		void runner.stop().then(() => process.exit(0));
	});
