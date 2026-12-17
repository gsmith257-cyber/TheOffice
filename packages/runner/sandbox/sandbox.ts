// Developer, designer and QA sandboxes (build plan PR-12e, docs/spec/16-objectives-and-delivery.md#development): one
// venture's repository on the internal GitLab, a project access token minted for that project alone (PR-12h's
// tokens.create, which GitLab documents reaches no other project and creates no other token), file and shell tools, and
// no other credential. The only host a sandbox reaches is the internal GitLab, so impeccable.style is unreachable. Every
// sandbox runs impeccable with live mode, telemetry and the update check off (docs/spec/16#design-work-uses-impeccable),
// with the engine baked into the image (designer.image.json, image.ts). checkSandbox holds these rules on the
// definition the runner starts, whatever built it.
import { businessOf, COMMIT, HOST, isLibraryProject, isTag, projectPath, SANDBOX_TOKEN_DAYS } from "../../connectors/gitlab/gitlab.ts";
import { isFilePath } from "../../core/library/library.ts";
import type { BusinessId } from "../../core/ids.ts";

export const SANDBOX_KINDS = ["developer", "designer", "qa"] as const;
export type SandboxKind = (typeof SANDBOX_KINDS)[number];

// The token the executor minted: the project it was minted on, by path, and its value.
export type SandboxToken = { project: string; value: string; expires_at: string };

// impeccable's switches, from roles/third-party.json and the launcher of the pinned copy: live mode's Apply step can
// start an agent CLI with approvals and sandboxing bypassed, so it is off, and nothing reports or checks for updates.
export const IMPECCABLE_ENV = { IMPECCABLE_LIVE_COPY_AGENT: "off", DO_NOT_TRACK: "1", IMPECCABLE_NO_TELEMETRY: "1", IMPECCABLE_NO_UPDATE_CHECK: "1" } as const;
// Where the image bakes the engine; the launcher runs $IMPECCABLE_BIN first, so it never looks for a download.
export const ENGINE_PATH = "/opt/impeccable/bin/impeccable";
export const NETWORK: readonly string[] = [HOST];
export const TOOLS = ["file", "shell"] as const;
// The one credential a sandbox holds.
export const TOKEN_ENV = "GITLAB_TOKEN";
const ENV_KEYS = new Set([TOKEN_ENV, "GITLAB_HOST", "CI_PROJECT_PATH", "IMPECCABLE_BIN", "HOME", ...Object.keys(IMPECCABLE_ENV)]);
// Whether a list holds the expected entries and nothing else.
export const sameSet = (got: readonly string[], want: readonly string[]): boolean => got.length === want.length && want.every((w) => got.includes(w));

export type Sandbox = {
	kind: SandboxKind;
	business: BusinessId;
	// The venture's project path, the only repository the sandbox clones.
	repository: string;
	env: Readonly<Record<string, string>>;
	tools: readonly string[];
	network: readonly string[];
	inputs: readonly SandboxInput[];
};

// A library item the task reuses (docs/spec/16-objectives-and-delivery.md#development): its files at the commit its card
// pins, which the executor fetched with the library group's own token (executor/library/tags.ts `fetch`). The runner
// mounts each read-only at /inputs/library/<slug>@<tag>; the sandbox never clones a library project and holds no
// library token.
export type SandboxInput = { project: string; tag: string; commit: string; files: Readonly<Record<string, string>>; mount: string; read_only: boolean };
const mountOf = (i: { project: string; tag: string }) => `/inputs/${i.project}@${i.tag}`;

export function sandboxFor(x: { kind: SandboxKind; business: BusinessId; token: SandboxToken; inputs?: readonly Omit<SandboxInput, "mount" | "read_only">[] }): Sandbox {
	return {
		inputs: (x.inputs ?? []).map((i) => ({ ...i, mount: mountOf(i), read_only: true })),
		kind: x.kind,
		business: x.business,
		repository: projectPath(x.business),
		env: { GITLAB_HOST: HOST, CI_PROJECT_PATH: projectPath(x.business), [TOKEN_ENV]: x.token.value, HOME: "/work", IMPECCABLE_BIN: ENGINE_PATH, ...IMPECCABLE_ENV },
		tools: [...TOOLS],
		network: [...NETWORK],
	};
}

export type SandboxProblem = { reason: "other_venture" | "token_scope" | "token_expiry" | "extra_env" | "network" | "impeccable_switch" | "tools" | "kind" | "input"; message: string };

// GitLab takes and returns a token's expiry as a date, which is midnight UTC.
const expiryOf = (expiresAt: string): number => (/^\d{4}-\d{2}-\d{2}$/.test(expiresAt) ? Date.parse(`${expiresAt}T00:00:00Z`) : Number.NaN);

// The sandbox rules, on a definition and the token it carries. An empty list starts it.
export function checkSandbox(s: Sandbox, token: SandboxToken, now: () => number = Date.now): SandboxProblem[] {
	const out: SandboxProblem[] = [];
	const no = (reason: SandboxProblem["reason"], message: string) => out.push({ reason, message });
	if (!SANDBOX_KINDS.includes(s.kind)) no("kind", `${String(s.kind)} is not a developer, designer or QA sandbox`);
	if (businessOf(s.repository) !== s.business) no("other_venture", `${s.repository} is not the project of ${s.business}`);
	if (token.project !== s.repository || s.env[TOKEN_ENV] !== token.value) no("token_scope", `the sandbox's token is not the one minted on ${s.repository}`);
	const expires = expiryOf(token.expires_at);
	if (!(expires > now() && expires <= now() + SANDBOX_TOKEN_DAYS * 86_400_000)) no("token_expiry", `the sandbox's token expires within ${SANDBOX_TOKEN_DAYS} days, not at ${JSON.stringify(token.expires_at)}`);
	if (s.env.CI_PROJECT_PATH !== s.repository) no("other_venture", `the sandbox points its tools at ${String(s.env.CI_PROJECT_PATH)}`);
	for (const k of Object.keys(s.env)) if (!ENV_KEYS.has(k)) no("extra_env", `${k} is not a sandbox setting; a sandbox holds no credential beyond its repository's token`);
	for (const [k, v] of Object.entries(IMPECCABLE_ENV)) if (s.env[k] !== v) no("impeccable_switch", `${k} must be ${v}`);
	if (s.env.IMPECCABLE_BIN !== ENGINE_PATH) no("impeccable_switch", `impeccable runs the engine baked at ${ENGINE_PATH}`);
	if (s.env.GITLAB_HOST !== HOST) no("network", `the sandbox's tools talk to ${HOST}, not ${String(s.env.GITLAB_HOST)}`);
	if (!sameSet(s.network, NETWORK)) no("network", `a sandbox reaches ${NETWORK.join(", ")} and nothing else`);
	if (!sameSet(s.tools, TOOLS)) no("tools", "a sandbox has file and shell tools");
	for (const i of s.inputs)
		if (!isLibraryProject(i.project) || !isTag(i.tag) || !COMMIT.test(i.commit) || !Object.keys(i.files).every(isFilePath) || i.mount !== mountOf(i) || !i.read_only)
			no("input", `an input is a library item's files at a version's commit, each at a path inside its tree, mounted read-only at ${mountOf(i)}`);
	return out;
}

// The sandbox's egress rule: a request to any other host, impeccable.style among them, is refused.
export const allows = (s: Sandbox, url: string): boolean => {
	const host = URL.canParse(url) ? new URL(url).hostname : "";
	return s.network.includes(host);
};

// Open a sandbox: the executor mints the token for the venture's own project, and the runner starts only a definition
// that passes checkSandbox.
export async function openSandbox(mint: (business: BusinessId) => Promise<SandboxToken>, x: Omit<Parameters<typeof sandboxFor>[0], "token">, now: () => number = Date.now): Promise<Sandbox> {
	const token = await mint(x.business);
	const s = sandboxFor({ ...x, token });
	const problems = checkSandbox(s, token, now);
	if (problems.length) throw new Error(`sandbox refused: ${problems.map((p) => p.message).join("; ")}`);
	return s;
}
