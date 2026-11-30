// Fail on model identifiers in git-tracked files. Roles name a tier; the deploy-time registry binds tiers to models.
//   node tools/lint-model-ids.ts              self-test, then scan every tracked file
//   node tools/lint-model-ids.ts --self-test  only the self-test
//   node tools/lint-model-ids.ts FILE...      self-test, then scan only these files
// The self-test builds each planted identifier and each near miss at runtime, so this file holds none.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// One entry per vendor or slug shape. Prose names (Claude, Opus, Gemini) and version-free words pass.
const PATTERNS: [string, RegExp][] = [
	["claude family slug", /\bclaude-(?:opus|sonnet|haiku|fable|instant|mythos)-\d/i],
	["claude numbered slug", /\bclaude-[1-9](?:[.-]\d)?-(?:opus|sonnet|haiku)|\bclaude-[1-9]\.\d\b/i],
	["bare family slug", /\b(?:opus|sonnet|haiku|fable)-[1-9](?:[.-]\d+)?\b/i],
	["gpt", /\b(?:chat)?gpt-?[1-9](?:\.\d+)?(?:o|-(?:turbo|mini|nano|pro|codex|preview))?\b|\bgpt-oss\b/i],
	["o-series", /(?<![\w-])o[1-9]-(?:mini|pro|preview|deep-research)\b|["'`]o[1-9]["'`]/i],
	["gemini", /\bgemini-(?:\d|pro|ultra|flash|nano|exp)/i],
	["grok", /\bgrok-\d/i],
	["llama", /\b(?:code)?llama-?[1-9]|\bmeta-llama\//i],
	["mistral", /\b(?:mistral|mixtral|codestral|ministral|magistral)-(?:\d|large|medium|small|tiny|nemo|latest)/i],
	["codex", /\bcodex-(?:mini|max|[1-9])|\b(?:code|text)-davinci-\d/i],
	["deepseek or qwen", /\bdeepseek-(?:r\d|v\d|chat|coder|reasoner)|\bqwen-?\d/i],
	["effort-suffixed slug", /\b[a-z]+(?:-[a-z0-9.]+)*-\d[a-z0-9.]*(?:-[a-z0-9.]+)*-(?:xhigh|high|medium|low|minimal|max|fast|thinking)\b/i],
];

function scan(text: string): { line: number; rule: string; hit: string }[] {
	const out: { line: number; rule: string; hit: string }[] = [];
	text.split("\n").forEach((line, i) => {
		for (const [rule, re] of PATTERNS) {
			const m = line.match(re);
			if (m) out.push({ line: i + 1, rule, hit: m[0] });
		}
	});
	return out;
}

// Fixtures are joined from parts so no identifier is ever committed whole.
const j = (...parts: string[]) => parts.join("-");
const planted = [
	j("claude", "opus", "4", "1"),
	j("claude", "3", "5", "sonnet"),
	j("claude", "fable", "5", "2", "high"),
	j("claude", "2.1"),
	`model: ${j("sonnet", "4.5")}`,
	j("gpt", "4o"),
	j("gpt", "4o", "mini"),
	j("gpt", "5.1", "codex"),
	j("o" + "3", "mini"),
	j("o" + "4", "mini"),
	`"model": "${"o"}1"`,
	j("gemini", "2.5", "pro"),
	j("gemini", "4", "neon", "xhigh"),
	j("grok", "4"),
	j("llama", "3.1", "70b"),
	`${"meta"}-llama/${"Llama"}-3`,
	j("mistral", "large", "latest"),
	j("codex", "mini", "latest"),
	j("deepseek", "r1"),
	j("composer", "1", "fast"),
	j("claude", "opus", "5", "5", "xhigh", "fast"),
];
const nearMisses = [
	`/tmp/${"claude"}-0/-home-user-repo/scratchpad`,
	`/tmp/${"claude"}-1000/x`,
	`${"claude"}-code and ${"claude"}-code-remote`,
	`cursor-plugins and pstack@cursor-plugins`,
	`https://${"claude"}.ai/code/session_0000000000000000000000`,
	"Claude, Opus, Sonnet, Haiku, Fable and Gemini are prose names.",
	"Opus 5.5 runs the strong tier.",
	"commit 4d5593ed7f5d978ab643800443aad3d8c131d289 and hash a0o1b2 and id evt-o1 and po1-x",
	"The o1 word alone in prose, gpt in lowercase, llama the animal, the mistral wind.",
	"phase-2 and PR-01 and G-05 and tier-high",
];

function selfTest(): string[] {
	const failures: string[] = [];
	for (const p of planted) if (!scan(p).length) failures.push(`FAIL self-test: planted identifier ${p.replace(/-/g, " ")} passed`);
	for (const n of nearMisses) {
		const hits = scan(n);
		if (hits.length) failures.push(`FAIL self-test: near miss "${n}" failed on ${hits.map((h) => h.rule).join(", ")}`);
	}
	return failures;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const failures = selfTest();
let scanned = 0;
if (!process.argv.includes("--self-test")) {
	const named = process.argv.slice(2);
	const files = named.length ? named : execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
	for (const f of files) {
		let text: string;
		try {
			text = readFileSync(resolve(root, f), "utf8");
		} catch {
			continue; // deleted in the working tree
		}
		if (text.includes("\0")) continue; // binary
		scanned++;
		for (const h of scan(text)) failures.push(`FAIL ${f}:${h.line}: ${h.rule} "${h.hit}"`);
	}
}
for (const f of failures) console.log(f);
if (!failures.length)
	console.log(scanned ? `ok: no model identifiers in ${scanned} tracked files` : `ok: self-test caught ${planted.length} planted identifiers and passed ${nearMisses.length} near misses`);
process.exit(failures.length ? 1 : 0);
