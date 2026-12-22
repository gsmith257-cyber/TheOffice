// The night's sandbox host (packages/runner/sandbox/host.ts, L139): the process the night's developer and QA sessions run
// under, apart from the runner. It starts afresh after each session, as Azure starts the container again. Its CLI is the
// fake one, as the runner's is, and it clones from the night's GitLab, whose git address the executor's main gives. Its
// environment holds no database login and no internal key, as production's does not.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { executable } from "../../packages/runner/main.ts";
import { hostFixture } from "../../packages/runner/sandbox/host-fixture.ts";
import { need } from "./ipc.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "sandbox-"));
const cli = executable(join(REPO, "packages/runner/fake-cli.ts"), scratch);
const h = await hostFixture({
	place: { rolesDir: join(REPO, "roles"), thirdPartyRoot: need("THIRD_PARTY_ROOT"), scratch, bins: { "claude-code": cli, codex: cli }, host: process.env, gitlabUrl: need("GITLAB_GIT_URL") },
	// Only the runner's own side of the fixture reads it, and the night's runner has its own (mains/runner.ts).
	control: "",
});
console.log(JSON.stringify({ type: "sandbox.started", url: h.url }));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => process.exit(0));
