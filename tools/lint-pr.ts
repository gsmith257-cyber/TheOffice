// Gate G-03: a pull request's title has a type, and its description says why and how the change was checked.
//   PR_TITLE=... PR_BODY=... node tools/lint-pr.ts   self-test, then lint the pull request
//   node tools/lint-pr.ts --self-test                only the self-test

const TYPES = ["build", "chore", "ci", "docs", "feat", "fix", "perf", "refactor", "revert", "style", "test"];
const TITLE = new RegExp(`^(${TYPES.join("|")})(\\([a-z0-9][a-z0-9._/-]*\\))?!?: \\S`);
const REQUIRED = ["Why", "Verification"];
const PLAYBOOKS = [
	"Investigation", "Bug fix", "Perf issue", "Hillclimb", "Runtime forensics", "Trace forensics", "Feature",
	"Refactoring", "Prototype", "Visual parity", "Authoring a skill", "Eval", "Babysit", "Shipping", "Autonomous run",
	"Autopilot-full", "Autopilot-stack", "Session pickup", "Pause safely", "Multi-phase plan", "Worktree cleanup", "Opening a PR",
];

export function lint(title: string, body: string): string[] {
	const failures: string[] = [];
	if (!TITLE.test(title.trim())) failures.push(`FAIL title "${title.trim()}" is not "type: subject" or "type(scope): subject", with type one of ${TYPES.join(", ")}`);

	const lines = body.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "").split("\n");
	const sections: { name: string; text: string[] }[] = [];
	let fence = false;
	for (const line of lines) {
		if (/^\s{0,3}(```|~~~)/.test(line)) fence = !fence;
		const h = !fence && line.match(/^##\s+(.+?)\s*#*\s*$/);
		if (h) sections.push({ name: h[1]!, text: [] });
		else sections.at(-1)?.text.push(line);
	}
	for (const name of REQUIRED) {
		const s = sections.find((s) => s.name.toLowerCase() === name.toLowerCase());
		if (!s) failures.push(`FAIL the description has no "## ${name}" section`);
		else if (!s.text.join("").trim()) failures.push(`FAIL the "## ${name}" section is empty`);
	}
	const playbook = lines.join("\n").match(/^\s*[-*]?\s*Playbook:\s*(.*?)\s*$/im)?.[1];
	if (playbook !== undefined && !PLAYBOOKS.some((p) => playbook.toLowerCase() === p.toLowerCase())) failures.push(`FAIL "Playbook: ${playbook}" is not one of: ${PLAYBOOKS.join(", ")}`);
	return failures;
}

function selfTest(): string[] {
	const good = ["## Why", "CI must hold each gate.", "## What changed", "", "## Verification", "`pnpm test` passes.", "Playbook: Feature"].join("\n");
	const cases: [string, string, string, boolean][] = [
		["good", "feat(ci): add the gate checks", good, true],
		["good with CRLF, a comment and a breaking mark", "fix(tools/ci)!: x", good.replace(/\n/g, "\r\n").replace("## Why", "<!-- prompt -->\n## Why"), true],
		["good with no scope, no playbook and a heading of its own", "feat: add the gate checks", good.replace("Playbook: Feature", "## Screenshots"), true],
		["unknown type", "feature(ci): x", good, false],
		["no type", "Add the gate checks", good, false],
		["no Verification section", "feat(ci): x", good.slice(0, good.indexOf("## Verification")), false],
		["the template left as it was", "feat(ci): x", good.replace("CI must hold each gate.", "<!-- The goal, in one or two sentences. -->"), false],
		["a heading inside a code fence", "feat(ci): x", good.replace("## Why", "```\n## Why\n```"), false],
		["unknown playbook", "feat(ci): x", good.replace("Playbook: Feature", "Playbook: Vibes"), false],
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
	if (failures.length && !only) console.log("Edit the pull request's title or description on GitHub, and this check runs again by itself. CONTRIBUTING.md shows an example.");
	if (!failures.length) console.log(only ? "ok: self-test passed 3 good pull requests and caught 6 broken ones" : "ok: the pull request's title and description say what is needed");
	process.exit(failures.length ? 1 : 0);
}
