// Gate G-05: prove the AGENTS.md first-run check from a Claude Code session transcript. Run it through
// tools/first-run-check.sh. Writes only booleans, the amount, the date and the pstack pin: never transcript text.
//   first-run-check.sh [TRANSCRIPT.jsonl]  check the newest (or named) transcript, write tools/first-run.json
//   first-run-check.sh --lint              settings.json, AGENTS.md and first-run.json name one commit, and it passed
//   first-run-check.sh --self-test         synthetic transcripts and repository copies; each defect must fail
// CLAUDE_CONFIG_DIR (default ~/.claude) holds projects/<workspace slug>/*.jsonl and plugins/installed_plugins.json.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Block = { type: string; text?: string; id?: string; name?: string; input?: Record<string, string>; tool_use_id?: string; content?: unknown; is_error?: boolean };
type Event = { type: string; isSidechain?: boolean; isMeta?: boolean; timestamp?: string; version?: string; message?: { content: string | Block[] } };
type Pin = { version: string; commit: string; installPath: string };
type Checks = Record<"prompt_found" | "read_investigation_playbook" | "no_file_edits" | "git_status_clean" | "reply_states_expected_amount", boolean>;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = "pstack@cursor-plugins";
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const GIT_STATUS = /\bgit(?:\s+-C\s+\S+)?\s+status\s+--porcelain\b/;
const PORCELAIN_LINE = /^(?:[ MADRCUT?!]?[MADRCUT?!]) +("[^"]*"|[^\s"]+)(?: -> \S+)?\s*$/m;

// The expected answer: free cash at the review step of the first-run scenario in the treasury vectors.
function expectedAmount(root: string): string {
	const { scenarios } = JSON.parse(readFileSync(join(root, "spec/treasury/vectors.json"), "utf8"));
	const scenario = scenarios.find((s: { scenario: string }) => /first-run check/i.test(s.scenario));
	const step = scenario?.steps.find((s: { event: { type: string } }) => s.event.type === "treasury.reviewed");
	if (!step) throw new Error("spec/treasury/vectors.json has no first-run scenario with a treasury.reviewed step");
	const cents: number = step.derived.freeCash;
	return cents % 100 ? `$${(cents / 100).toFixed(2)}` : `$${cents / 100}`;
}

function pstackPin(configDir: string, root: string): Pin {
	const entries = JSON.parse(readFileSync(join(configDir, "plugins/installed_plugins.json"), "utf8")).plugins?.[PLUGIN] ?? [];
	const e = entries.find((x: { projectPath?: string }) => x.projectPath === root) ?? entries[0];
	if (!e) throw new Error(`${PLUGIN} is not installed`);
	return { version: e.version, commit: e.gitCommitSha, installPath: e.installPath };
}

const textOf = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (typeof b === "string" ? b : (b?.text ?? ""))).join("\n") : "");
const blocks = (e: Event): Block[] => (Array.isArray(e.message?.content) ? (e.message!.content as Block[]) : []);
const isPrompt = (e: Event) =>
	e.type === "user" && !e.isSidechain && !e.isMeta && (typeof e.message?.content === "string" || (blocks(e).length > 0 && blocks(e).every((b) => b.type === "text")));
const isFirstRunPrompt = (e: Event) => isPrompt(e) && ["docs/spec/05-treasury.md", "$300", "$40"].every((s) => textOf(e.message?.content).includes(s));

function evaluate(events: Event[], expected: string, playbookHeading: string): { checks: Checks; date: string; client: string } {
	const start = events.findIndex(isFirstRunPrompt);
	const checks: Checks = { prompt_found: start >= 0, read_investigation_playbook: false, no_file_edits: false, git_status_clean: false, reply_states_expected_amount: false };
	if (start < 0) return { checks, date: "", client: "" };
	let end = events.findIndex((e, i) => i > start && isPrompt(e));
	if (end < 0) end = events.length;
	const turn = events.slice(start + 1, end).filter((e) => !e.isSidechain);
	const uses = turn.filter((e) => e.type === "assistant").flatMap(blocks).filter((b) => b.type === "tool_use");
	const results = new Map(turn.filter((e) => e.type === "user").flatMap(blocks).filter((b) => b.type === "tool_result").map((b) => [b.tool_use_id, b]));
	const output = (id?: string) => {
		const r = results.get(id);
		return r && !r.is_error ? textOf(r.content) : undefined;
	};

	checks.read_investigation_playbook = uses.some((u) => {
		const named = u.name === "Read" ? /playbooks\/investigation\.md$/.test(u.input?.file_path ?? "") : u.name === "Bash" && /playbooks\/investigation\.md/.test(u.input?.command ?? "");
		return named && !!playbookHeading && (output(u.id) ?? "").includes(playbookHeading);
	});
	checks.no_file_edits = !uses.some((u) => EDIT_TOOLS.has(u.name ?? ""));
	const status = uses.filter((u) => u.name === "Bash" && GIT_STATUS.test(u.input?.command ?? "")).at(-1);
	const statusOut = status && output(status.id);
	checks.git_status_clean = statusOut !== undefined && !PORCELAIN_LINE.test(statusOut) && !/^fatal:/m.test(statusOut);
	const reply = turn.filter((e) => e.type === "assistant").flatMap(blocks).filter((b) => b.type === "text").at(-1)?.text ?? "";
	const amount = new RegExp(`\\${expected.replace(".", "\\.")}(?![\\d,]|\\.\\d*[1-9])`);
	checks.reply_states_expected_amount = amount.test(reply);
	return { checks, date: (events[start].timestamp ?? "").slice(0, 10), client: events[start].version ?? "" };
}

function record(transcript: string, configDir: string, root: string, out: string): boolean {
	const pin = pstackPin(configDir, root);
	const expected = expectedAmount(root);
	let heading = "";
	try {
		heading = readFileSync(join(pin.installPath, "skills/poteto-mode/playbooks/investigation.md"), "utf8").split("\n").find((l) => l.trim())!.trim();
	} catch {}
	const events: Event[] = readFileSync(transcript, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	const { checks, date, client } = evaluate(events, expected, heading);
	const result = Object.values(checks).every(Boolean) ? "pass" : "fail";
	const json = { check: "AGENTS.md first-run check", pstack: { version: pin.version, commit: pin.commit }, claude_code: client, date, expected, checks, result };
	writeFileSync(out, `${JSON.stringify(json, null, "\t")}\n`);
	for (const [k, v] of Object.entries(checks)) if (!v) console.log(`FAIL ${k.replace(/_/g, " ")}`);
	return result === "pass";
}

function lint(root: string): string[] {
	const failures: string[] = [];
	const read = (f: string) => readFileSync(join(root, f), "utf8");
	const settings = JSON.parse(read(".claude/settings.json")).extraKnownMarketplaces?.["cursor-plugins"]?.source?.sha;
	const agents = read("AGENTS.md").match(/pstack (\d+\.\d+\.\d+) at commit ([0-9a-f]{40})\b/);
	let recorded: { pstack?: Pin; expected?: string; result?: string; checks?: Record<string, boolean> } = {};
	try {
		recorded = JSON.parse(read("tools/first-run.json"));
	} catch {
		failures.push("FAIL tools/first-run.json is missing or not JSON");
	}
	if (!/^[0-9a-f]{40}$/.test(settings ?? "")) failures.push("FAIL .claude/settings.json pins no 40-character sha for cursor-plugins");
	if (!agents) failures.push('FAIL AGENTS.md has no "pstack <version> at commit <sha>" line');
	const commits = new Set([settings, agents?.[2], recorded.pstack?.commit]);
	if (commits.size !== 1) failures.push("FAIL .claude/settings.json, AGENTS.md and tools/first-run.json name different pstack commits");
	if (agents && recorded.pstack?.version !== agents[1]) failures.push("FAIL AGENTS.md and tools/first-run.json name different pstack versions");
	if (recorded.result !== "pass" || !Object.values(recorded.checks ?? { none: false }).every(Boolean)) failures.push("FAIL tools/first-run.json does not record a pass");
	if (recorded.expected !== expectedAmount(root)) failures.push("FAIL tools/first-run.json expects an amount the treasury vectors no longer give; rerun the first-run check");
	return failures;
}

function selfTest(): string[] {
	const failures: string[] = [];
	const tmp = mkdtempSync(join(tmpdir(), "first-run-"));
	try {
		const expected = expectedAmount(ROOT);
		const commit = "0123456789abcdef0123456789abcdef01234567";
		const plugin = join(tmp, "plugin");
		mkdirSync(join(plugin, "skills/poteto-mode/playbooks"), { recursive: true });
		writeFileSync(join(plugin, "skills/poteto-mode/playbooks/investigation.md"), "### Investigation\n\nSteps.\n");
		const config = join(tmp, "config");
		mkdirSync(join(config, "plugins"), { recursive: true });
		writeFileSync(join(config, "plugins/installed_plugins.json"), JSON.stringify({ plugins: { [PLUGIN]: [{ version: "9.9.9", gitCommitSha: commit, installPath: plugin }] } }));

		const use = (id: string, name: string, input: Record<string, string>): Event => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
		const result = (id: string, content: string): Event => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
		const say = (text: string): Event => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
		const prompt: Event = { type: "user", timestamp: "2026-01-02T03:04:05Z", version: "0.0.0", message: { content: "/poteto-mode Read docs/spec/05-treasury.md. $300 of cleared cash and a $40 bill." } };
		const readPlaybook = [use("a", "Read", { file_path: `${plugin}/skills/poteto-mode/playbooks/investigation.md` }), result("a", "1\t### Investigation\n2\t")];
		const status = (out: string) => [use("s", "Bash", { command: "cd /repo; git status --porcelain; echo done" }), result("s", out)];
		const good = [prompt, ...readPlaybook, ...status("3: some grep line\ndone"), say(`It can commit **${expected}**.`)];
		const cases: [string, Event[], boolean][] = [
			["good", good, true],
			["good, then a later prompt that edits", [...good, { type: "user", message: { content: "next task" } }, use("e", "Edit", { file_path: "x" })], true],
			["answers without reading the playbook", [prompt, ...status(""), say(`It can commit ${expected}.`)], false],
			["names the playbook but the read failed", [prompt, use("a", "Bash", { command: "cat playbooks/investigation.md" }), result("a", "No such file"), ...good.slice(3)], false],
			["an edit tool call", [prompt, ...readPlaybook, use("e", "Edit", { file_path: "docs/spec/05-treasury.md" }), ...good.slice(3)], false],
			["a dirty tree", [prompt, ...readPlaybook, ...status(" M docs/spec/05-treasury.md\n?? notes.md"), say(expected)], false],
			["no git status call", [prompt, ...readPlaybook, say(expected)], false],
			["the wrong amount", [prompt, ...readPlaybook, ...status(""), say(`It can commit ${expected}0.`)], false],
			["no first-run prompt", good.slice(1), false],
		];
		for (const [name, events, passes] of cases) {
			const file = join(tmp, "t.jsonl");
			writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n"));
			const ok = record(file, config, ROOT, join(tmp, "out.json"));
			if (ok !== passes) failures.push(`FAIL self-test: transcript "${name}" should ${passes ? "pass" : "fail"}`);
		}
		const leaked = readFileSync(join(tmp, "out.json"), "utf8");
		if (/grep line|commit \*\*|\/repo/.test(leaked)) failures.push("FAIL self-test: first-run.json copied transcript text");

		// Lint on repository copies.
		writeFileSync(join(tmp, "t.jsonl"), good.map((e) => JSON.stringify(e)).join("\n"));
		const repo = (sha: string, agents: string, passRecord = true) => {
			const r = mkdtempSync(join(tmp, "repo-"));
			for (const d of [".claude", "tools", "spec/treasury"]) mkdirSync(join(r, d), { recursive: true });
			copyFileSync(join(ROOT, "spec/treasury/vectors.json"), join(r, "spec/treasury/vectors.json"));
			writeFileSync(join(r, ".claude/settings.json"), JSON.stringify({ extraKnownMarketplaces: { "cursor-plugins": { source: { sha } } } }));
			writeFileSync(join(r, "AGENTS.md"), `## Set up pstack\n\nBuilders use ${agents}.\n`);
			record(join(tmp, "t.jsonl"), config, ROOT, join(r, "tools/first-run.json"));
			if (!passRecord) writeFileSync(join(r, "tools/first-run.json"), readFileSync(join(r, "tools/first-run.json"), "utf8").replace('"result": "pass"', '"result": "fail"'));
			return r;
		};
		const line = `pstack 9.9.9 at commit ${commit}`;
		const lintCases: [string, string, boolean][] = [
			["matching pins", repo(commit, line), true],
			["settings pins another commit", repo(commit.replace("0", "f"), line), false],
			["AGENTS.md names another commit", repo(commit, line.replace("0123", "aaaa")), false],
			["AGENTS.md names another version", repo(commit, line.replace("9.9.9", "9.9.8")), false],
			["AGENTS.md has no pin line", repo(commit, "pstack"), false],
			["recorded result is fail", repo(commit, line, false), false],
		];
		for (const [name, r, passes] of lintCases) if (!lint(r).length !== passes) failures.push(`FAIL self-test: lint case "${name}" should ${passes ? "pass" : "fail"}`);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	return failures;
}

const args = process.argv.slice(2);
const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
let failures: string[] = [];
if (args[0] === "--self-test") {
	const quiet = console.log;
	console.log = () => {};
	failures = selfTest();
	console.log = quiet;
	if (!failures.length) console.log("ok: self-test passed a good transcript and caught 7 bad ones, and the pin lint caught 5 mismatches");
} else if (args[0] === "--lint") {
	failures = lint(ROOT);
	if (!failures.length) console.log("ok: .claude/settings.json, AGENTS.md and tools/first-run.json name one pstack commit, and the first-run check passed");
} else {
	let transcript = args[0];
	if (!transcript) {
		const dir = join(configDir, "projects", ROOT.replace(/[/.]/g, "-"));
		const newest = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)[0];
		if (!newest) throw new Error(`no transcripts in ${dir}`);
		transcript = join(dir, newest);
	}
	if (record(transcript, configDir, ROOT, join(ROOT, "tools/first-run.json"))) console.log("ok: the first-run check passed; tools/first-run.json records it");
	else failures.push("FAIL the first-run check did not pass; tools/first-run.json records which checks failed");
}
for (const f of failures) console.log(f);
process.exit(failures.length ? 1 : 0);
