// Check a pull request's title and body against AGENTS.md.
//   PR_TITLE=... PR_BODY=... node tools/lint-pr.ts   self-test, then lint the pull request
//   node tools/lint-pr.ts --self-test                only the self-test
// Title: `type(scope): subject`. Body: `##` headings drawn from HEADINGS, in that order, no repeats, none
// empty. Verification is required and names the pstack playbook and the result on `Playbook:` and `Result:` lines.

const TYPES = ["build", "chore", "ci", "docs", "feat", "fix", "perf", "refactor", "revert", "style", "test"];
const TITLE = new RegExp(`^(${TYPES.join("|")})\\([a-z0-9][a-z0-9._/-]*\\)!?: \\S`);
const HEADINGS = ["Why", "What changed", "Scope", "Tradeoffs", "Blast Radius", "Verification"];
const PLAYBOOKS = [
	"Investigation", "Bug fix", "Perf issue", "Hillclimb", "Runtime forensics", "Trace forensics", "Feature",
	"Refactoring", "Prototype", "Visual parity", "Authoring a skill", "Eval", "Babysit", "Shipping", "Autonomous run",
	"Autopilot-full", "Autopilot-stack", "Session pickup", "Pause safely", "Multi-phase plan", "Worktree cleanup", "Opening a PR",
];

export function lint(title: string, body: string): string[] {
	const failures: string[] = [];
	if (!TITLE.test(title.trim())) failures.push(`FAIL title "${title.trim()}" is not type(scope): subject with type one of ${TYPES.join(", ")}`);

	const lines = body.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "").split("\n");
	const sections: { name: string; text: string[] }[] = [];
	let fence = false;
	for (const line of lines) {
		if (/^\s{0,3}(```|~~~)/.test(line)) fence = !fence;
		const h = !fence && line.match(/^##\s+(.+?)\s*#*\s*$/);
		if (h) sections.push({ name: h[1], text: [] });
		else sections.at(-1)?.text.push(line);
	}
	let last = -1;
	const seen = new Set<string>();
	for (const s of sections) {
		const at = HEADINGS.indexOf(s.name);
		if (at < 0) failures.push(`FAIL heading "## ${s.name}" is not one of ${HEADINGS.join(", ")}`);
		else if (seen.has(s.name)) failures.push(`FAIL heading "## ${s.name}" appears twice`);
		else if (at < last) failures.push(`FAIL heading "## ${s.name}" is out of order; the order is ${HEADINGS.join(", ")}`);
		if (!s.text.join("").trim()) failures.push(`FAIL section "## ${s.name}" is empty; drop it or fill it`);
		seen.add(s.name);
		if (at >= 0) last = Math.max(last, at);
	}
	const verification = sections.find((s) => s.name === "Verification");
	if (!verification) failures.push("FAIL the body has no ## Verification section");
	else {
		const text = verification.text.join("\n");
		const playbook = text.match(/^\s*[-*]?\s*Playbook:\s*(.+?)\s*$/im)?.[1] ?? "";
		if (!PLAYBOOKS.some((p) => playbook.toLowerCase() === p.toLowerCase()))
			failures.push(`FAIL Verification needs a "Playbook:" line naming one of: ${PLAYBOOKS.join(", ")}`);
		if (!/^\s*[-*]?\s*Result:\s*\S/im.test(text)) failures.push('FAIL Verification needs a "Result:" line with the verification result');
	}
	return failures;
}

function selfTest(): string[] {
	const good = [
		"Plan: PR-01",
		"## Why", "CI must hold each gate.",
		"## What changed", "Added the checks.",
		"## Verification", "Playbook: Feature", "Result: every check passes; output in the first comment.",
	].join("\n");
	const cases: [string, string, string, boolean][] = [
		["good", "feat(ci): add the gate checks", good, true],
		["good with CRLF, a comment and a breaking mark", "fix(tools/ci)!: x", good.replace(/\n/g, "\r\n").replace("## Why", "<!-- prompt -->\n## Why"), true],
		["no Verification section", "feat(ci): x", good.slice(0, good.indexOf("## Verification")), false],
		["no scope", "feat: add the gate checks", good, false],
		["unknown type", "feature(ci): x", good, false],
		["empty section", "feat(ci): x", good.replace("Added the checks.", "<!-- What changed, one line per change. -->"), false],
		["unknown heading", "feat(ci): x", good.replace("## What changed", "## Summary"), false],
		["out of order", "feat(ci): x", good.replace("## Why\nCI must hold each gate.\n", "") + "\n## Why\nlate", false],
		["duplicate heading", "feat(ci): x", good.replace("## What changed", "## Why"), false],
		["no playbook", "feat(ci): x", good.replace("Playbook: Feature", "Ran the tests."), false],
		["unknown playbook", "feat(ci): x", good.replace("Playbook: Feature", "Playbook: Vibes"), false],
		["no result", "feat(ci): x", good.replace(/Result:.*/, "Result:"), false],
	];
	const failures: string[] = [];
	for (const [name, title, body, passes] of cases) {
		const got = lint(title, body);
		if (passes && got.length) failures.push(`FAIL self-test: "${name}" should pass but got: ${got.join("; ")}`);
		if (!passes && !got.length) failures.push(`FAIL self-test: "${name}" should fail but passed`);
	}
	return failures;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const failures = selfTest();
	const only = process.argv.includes("--self-test");
	if (!only) {
		if (process.env.PR_TITLE === undefined || process.env.PR_BODY === undefined) failures.push("FAIL set PR_TITLE and PR_BODY");
		else failures.push(...lint(process.env.PR_TITLE, process.env.PR_BODY));
	}
	for (const f of failures) console.log(f);
	if (!failures.length) console.log(only ? "ok: self-test passed 2 good pull requests and caught 10 broken ones" : "ok: the pull request title and body follow AGENTS.md");
	process.exit(failures.length ? 1 : 0);
}
