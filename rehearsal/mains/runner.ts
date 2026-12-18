// The night's runner (lead decision L23). It reads packages/runner/main.ts's environment, plus OFFICE_CLOCK_FILE, and
// starts the runner on the offset clock with packages/runner/fake-cli.ts as its CLI: the night never runs a real agent
// CLI, so a RUNNER_CLI naming anything else stops it. Its one ready line is the entry's runner.started line.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Environment } from "../../packages/core/connector/manifest.ts";
import type { LegalEntityId } from "../../packages/core/ids.ts";
import type { AccountConfig } from "../../packages/runner/ledger.ts";
import { controlRequest, startRunner } from "../../packages/runner/main.ts";
import { parseRegistry } from "../../packages/runner/registry.ts";
import { localStore } from "../../packages/runner/transcript.ts";
import { scripted } from "../agents/scripts.ts";
import { loopClock, offsetClock } from "../clock.ts";
import { need } from "./ipc.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(REPO, "packages/runner/fake-cli.ts");
if (process.env.RUNNER_CLI && process.env.RUNNER_CLI !== CLI) {
	console.error(`runner: the night runs only ${CLI}, not ${process.env.RUNNER_CLI}`);
	process.exit(2);
}
const control = need("OFFICE_CONTROL_URL");
const asked = controlRequest(control, readFileSync(need("INTERNAL_KEY"), "utf8").trim());
const file = JSON.parse(readFileSync(need("RUNNER_SETUP"), "utf8")) as { thirdPartyRoot: string; registry: string; accounts: AccountConfig[]; transcripts: string; timeoutMs?: number; pollMs?: number };
const runner = await startRunner(
	{ OFFICE_ENV: need("OFFICE_ENV") as Environment, DATABASE_URL: need("DATABASE_URL"), ENTITY: need("ENTITY") as LegalEntityId },
	{
		clock: loopClock(offsetClock(need("OFFICE_CLOCK_FILE"))),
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
			// control's run request, with the night's script for the task type appended (rehearsal/agents).
			request: async (task) => scripted(await asked(task)),
		},
	},
);
console.log(JSON.stringify({ type: "runner.started", entity: process.env.ENTITY, control }));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => void runner.stop().then(() => process.exit(0)));
