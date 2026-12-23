// Where a session runs. The runner sends one description of it (SessionSpec), and a Place opens it: lays the skill,
// the instructions and the MCP config into a private folder, clones the venture's repository for a sandboxed one, and
// holds its command line to the start check (launch.ts). `open` starts nothing, so every refusal comes before the run's
// row. localPlace runs it as a child of this process: the runner's own place for a session with no built-in tools, and
// the sandbox host's for one with a shell (sandbox/host.ts), which the runner reaches through sandbox/client.ts.
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkLaunch, launchFor, MCP_SERVER, type Session } from "./launch.ts";
import { type Binding, pstackModels } from "./registry.ts";
import type { Sandbox } from "./sandbox/sandbox.ts";
import { loadSkill, loadThirdParty, Refused, stage } from "./skills.ts";
import type { Tool } from "./usage.ts";

// How a session signs in, by a path on the machine it runs on: the folder of a plan's login, or the file that holds an
// API key.
export type SignIn = { home: string } | { key_file: string };

export type SessionSpec = {
	run: string;
	// The run's key, with which its MCP server and hooks reach control. The runner's row holds only its SHA-256.
	key: string;
	tool: Tool;
	binding: Binding;
	account: SignIn;
	// The most the session may cost where an API key pays for it, in millionths of a dollar, or null on a plan.
	ceiling_micros: number | null;
	skill: string;
	identity: string;
	prompt: string;
	maxTurns: number;
	// Files laid in the repository's place before the session starts: a replay's case, which has no repository.
	files: Readonly<Record<string, string>>;
	// Whether the session gets file and shell tools, and the venture's repository and token it gets them for. A replay
	// has no repository, only its case's files.
	sandboxed: boolean;
	sandbox: Sandbox | null;
};
export type OpenSession = {
	// Starts the CLI and hands on each line it prints, one after another. Resolves with its exit code, or null when it
	// could not start or was lost.
	run(line: (text: string) => Promise<void>): Promise<number | null>;
	stop(): void;
	// Deletes everything the session left. A sandbox host that ran a session ends with it.
	close(): Promise<void>;
};
export type Opening = { ok: true; session: OpenSession } | { ok: false; reason: string; message: string };
export type Place = { open(s: SessionSpec): Promise<Opening> };

export type LocalPlace = {
	rolesDir: string;
	thirdPartyRoot: string;
	// Where each run's working directory and private files live while it runs; both are deleted when it ends.
	scratch: string;
	bins: { "claude-code": string; codex: string };
	host: Readonly<Record<string, string | undefined>>;
	// How a session starts the company's MCP server: the bridge command, given the run's id and key.
	mcp(run: string, key: string): Session["mcp"];
	// The command line builder; tests replace it to show that the start check holds whoever builds the command.
	build?: typeof launchFor;
	// The internal GitLab's CA certificate, a PEM file. Without it, the system's own certificates are used.
	gitlabCa?: string;
	// Where git finds the internal GitLab instead of https://<host>/, in a test or the rehearsal.
	gitlabUrl?: string;
};

// The folder the venture's repository is cloned into, in the session's working directory (roles/SANDBOX.md). The
// working directory itself is no repository, so no settings file of the venture's loads as the project's own.
export const REPO_DIR = "repo";
// The command a sandboxed session gets a library item's files with.
const LIBRARY = fileURLToPath(new URL("./sandbox/library.ts", import.meta.url));
const run_ = promisify(execFile);
// The part of a run's ceiling at which Claude Code stops by itself. It counts a response once it has it, so the rest is
// room for the one that crosses (code.claude.com/docs/en/agent-sdk/cost-tracking.md, read 23 December 2026).
const STOP_AT_BPS = 8_000;

// git's own settings for the sandbox: it answers GitLab's sign-in with the token in the session's environment, so the
// file holds none, and commits as the sandbox's role.
function gitConfig(s: Sandbox, url: string | undefined, ca: string | undefined): string {
	const base = `https://${s.env.GITLAB_HOST}/`;
	return [
		`[credential "${url ?? base}"]`,
		`\thelper = "!f() { test \\"$1\\" = get && printf 'username=oauth2\\\\npassword=%s\\\\n' \\"$GITLAB_TOKEN\\"; }; f"`,
		"[user]",
		`\tname = ${s.kind}`,
		`\temail = ${s.kind}@${s.env.GITLAB_HOST}`,
		...(url ? [`[url "${url}"]`, `\tinsteadOf = ${base}`] : []),
		...(ca ? [`[http "${base}"]`, `\tsslCAInfo = ${ca}`] : []),
		"",
	].join("\n");
}

export const localPlace = (d: LocalPlace): Place => ({
	async open(s) {
		const base = join(d.scratch, s.run);
		const workDir = join(base, "work");
		const own = join(base, "run");
		const close = async () => rmSync(base, { recursive: true, force: true });
		const refuse = async (reason: string, message: string): Promise<Opening> => (await close(), { ok: false, reason, message });
		try {
			mkdirSync(own, { recursive: true, mode: 0o700 });
			let apiKey: string | null = null;
			if ("key_file" in s.account) {
				try {
					apiKey = readFileSync(s.account.key_file, "utf8").trim();
				} catch {
					apiKey = "";
				}
				if (!apiKey) return await refuse("no_key", `${s.account.key_file} holds no API key`);
			}
			// A key's session gets a config folder of its own, which holds no login.
			const accountHome = "home" in s.account ? s.account.home : join(own, "home");
			if (apiKey) mkdirSync(accountHome, { mode: 0o700 });
			const staged = stage({ rolesDir: d.rolesDir, workDir, skill: loadSkill(d.rolesDir, s.skill), identity: s.identity, tool: s.tool, thirdPartyRoot: d.thirdPartyRoot, thirdParty: loadThirdParty(d.rolesDir) });
			for (const [path, text] of Object.entries(s.files)) {
				mkdirSync(dirname(join(workDir, REPO_DIR, path)), { recursive: true });
				writeFileSync(join(workDir, REPO_DIR, path), text);
			}
			const mcp = d.mcp(s.run, s.key);
			writeFileSync(join(own, "instructions.md"), s.sandboxed ? `${staged.instructions}\n${readFileSync(join(d.rolesDir, "SANDBOX.md"), "utf8")}` : staged.instructions, { mode: 0o600 });
			writeFileSync(join(own, "mcp.json"), JSON.stringify({ mcpServers: { [MCP_SERVER]: { type: "stdio", ...mcp } } }), { mode: 0o600 });
			if (staged.opensWith?.startsWith("/pstack:")) {
				mkdirSync(join(workDir, ".claude", "rules"), { recursive: true });
				writeFileSync(join(workDir, ".claude", "rules", "pstack-models.md"), pstackModels(s.binding));
			}
			// The session's home is its working directory, so what npm, git or a tool keeps there goes with it. Corepack fetches
			// the pnpm a repository's package.json pins, and has nobody to ask first.
			const env: Record<string, string> = s.sandboxed ? { HOME: workDir, OFFICE_LIBRARY: LIBRARY, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", ...s.sandbox?.env } : {};
			if (s.sandbox) {
				if (d.gitlabCa) {
					const bundle = join(own, "ca.pem");
					writeFileSync(bundle, `${rootCertificates.join("\n")}\n${readFileSync(d.gitlabCa, "utf8")}`);
					Object.assign(env, { SSL_CERT_FILE: bundle, NODE_EXTRA_CA_CERTS: bundle });
				}
				writeFileSync(join(workDir, ".gitconfig"), gitConfig(s.sandbox, d.gitlabUrl, env.SSL_CERT_FILE));
				try {
					// Azure's ingress ends a request after 240 seconds, and this one is part of POST /open.
					await run_("git", ["clone", "--quiet", `https://${s.sandbox.env.GITLAB_HOST}/${s.sandbox.repository}.git`, REPO_DIR], { cwd: workDir, env: { PATH: d.host.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...env }, timeout: 180_000 });
				} catch (e) {
					return await refuse("no_repository", `${s.sandbox.repository} was not cloned: ${String((e as { stderr?: string }).stderr || (e as Error).message).trim().slice(0, 300)}`);
				}
			}
			const session: Session = {
				tool: s.tool,
				sandbox: s.sandboxed ? env : null,
				binding: s.binding,
				workDir,
				accountHome,
				apiKey,
				maxUsd: apiKey && s.tool === "claude-code" ? String(Math.floor(((s.ceiling_micros ?? 0) * STOP_AT_BPS) / 10_000) / 1_000_000) : null,
				mcp,
				mcpConfigFile: join(own, "mcp.json"),
				instructionsFile: join(own, "instructions.md"),
				plugins: staged.plugins,
				prompt: staged.opensWith ? `${staged.opensWith} ${s.prompt}` : s.prompt,
				maxTurns: s.maxTurns,
			};
			const l = (d.build ?? launchFor)(session, d.bins, d.host);
			const bad = checkLaunch(l, session);
			if (bad) return await refuse(bad.slice(0, bad.indexOf(":")), bad);
			let child: ReturnType<typeof spawn> | null = null;
			return {
				ok: true,
				session: {
					async run(line) {
						const c = spawn(l.command, l.args, { cwd: l.cwd, env: l.env, stdio: ["ignore", "pipe", "pipe"] });
						child = c;
						c.stderr.resume();
						const exited = new Promise<number | null>((resolve) => {
							c.on("error", (e) => {
								process.stderr.write(`session ${s.run}: ${s.tool} did not start: ${e.message}\n`);
								resolve(null);
							});
							c.on("close", (code) => resolve(code));
						});
						for await (const text of createInterface({ input: c.stdout })) await line(apiKey ? text.replaceAll(apiKey, "[redacted:api-key]") : text);
						return await exited;
					},
					// A CLI that ignores the first signal gets the second.
					stop() {
						child?.kill("SIGTERM");
						setTimeout(() => child?.kill("SIGKILL"), 10_000).unref();
					},
					close,
				},
			};
		} catch (e) {
			if (e instanceof Refused) return await refuse(e.reason, e.message);
			await close();
			throw e;
		}
	},
});
