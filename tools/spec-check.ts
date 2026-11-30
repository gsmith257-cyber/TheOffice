// Gate G-02: spec and code change together, and the numbers the spec quotes match their source files.
//   node tools/spec-check.ts              check tools/spec-map.json and every fact in it
//   node tools/spec-check.ts --pr         the facts, then the PR in PR_BODY, BASE_SHA and HEAD_SHA
//   node tools/spec-check.ts --self-test  plant defects and fail unless each is caught
// A fact ties a number in a doc to its source. Every match of `text` in `doc` must equal the source
// value after `unit`. The source is a JSON `file` and dotted `path`, or a `command` whose output
// matches `text`. A later PR adds a fact as one more row.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type Folder = { path: string; docs: string[] };
type Source = { file: string; path: string } | { command: string; text: string };
type Fact = { name: string; doc: string; text: string; source: Source; unit: keyof typeof units };
type SpecMap = { folders: Folder[]; facts: Fact[] };

const units = { none: (v: number) => v, cents_to_dollars: (v: number) => v / 100, bps_to_percent: (v: number) => v / 100 };
const repo = new URL("..", import.meta.url).pathname;
const map: SpecMap = JSON.parse(readFileSync(join(repo, "tools/spec-map.json"), "utf8"));

function validateMap(m: SpecMap, root: string): string[] {
	const errors: string[] = [];
	for (const f of m.folders) {
		if (!f.path.endsWith("/") || !existsSync(join(root, f.path))) errors.push(`folder ${f.path} must be an existing folder ending in /`);
		if (!f.docs.length) errors.push(`folder ${f.path} names no doc`);
		for (const d of f.docs) if (!existsSync(join(root, d))) errors.push(`folder ${f.path}: doc ${d} does not exist`);
	}
	const names = new Set<string>();
	for (const f of m.facts) {
		if (names.has(f.name)) errors.push(`fact "${f.name}" is listed twice`);
		names.add(f.name);
		if (!(f.unit in units)) errors.push(`fact "${f.name}": unknown unit ${f.unit}`);
		for (const re of [f.text, "text" in f.source ? f.source.text : "()"]) {
			try {
				if (new RegExp(re + "|").exec("")!.length < 2) errors.push(`fact "${f.name}": ${re} has no capture group`);
			} catch {
				errors.push(`fact "${f.name}": ${re} is not a regular expression`);
			}
		}
	}
	return errors;
}

const numbers = (text: string, re: string) =>
	[...text.matchAll(new RegExp(re, "g"))].map((m) => Number(m.slice(1).find((g) => g !== undefined)!.replace(/,/g, "")));

function checkFacts(facts: Fact[], root: string): string[] {
	const errors: string[] = [];
	const outputs = new Map<string, string>();
	const run = (command: string) => {
		if (!outputs.has(command)) {
			const [bin, ...args] = command.split(" ");
			let out: string;
			try {
				out = execFileSync(bin, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			} catch (e) {
				out = `${(e as { stdout?: string }).stdout ?? ""}`;
				errors.push(`${command} exited with an error`);
			}
			outputs.set(command, out);
		}
		return outputs.get(command)!;
	};
	for (const f of facts) {
		let value: number | undefined;
		if ("file" in f.source) {
			const raw = f.source.path.split(".").reduce((o: any, k) => o?.[k], JSON.parse(readFileSync(join(root, f.source.file), "utf8")));
			if (typeof raw === "number") value = units[f.unit](raw);
			else errors.push(`fact "${f.name}": ${f.source.file} has no number at ${f.source.path}`);
		} else {
			const found = numbers(run(f.source.command), f.source.text);
			if (found.length) value = units[f.unit](found[0]);
			else errors.push(`fact "${f.name}": the output of ${f.source.command} does not match ${f.source.text}`);
		}
		if (value === undefined) continue;
		const quoted = numbers(readFileSync(join(root, f.doc), "utf8"), f.text);
		if (!quoted.length) errors.push(`fact "${f.name}": ${f.doc} no longer matches ${f.text}`);
		for (const q of quoted) if (q !== value) errors.push(`fact "${f.name}": ${f.doc} says ${q}, the source says ${value}`);
	}
	return errors;
}

function checkDiff(m: SpecMap, files: string[], body: string): string[] {
	const reason = /^Spec-unchanged:(.*)$/m.exec(body)?.[1].trim();
	if (reason) return [];
	return m.folders
		.filter((f) => files.some((x) => x.startsWith(f.path)) && !f.docs.some((d) => files.includes(d)))
		.map((f) => `this PR changes ${f.path} but none of ${f.docs.join(", ")}. Update the spec, or add a line "Spec-unchanged: <reason>" to the PR body`);
}

function changedFiles(): string[] {
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean);
	const base = process.env.BASE_SHA;
	if (!base) throw new Error("BASE_SHA is not set");
	const head = process.env.HEAD_SHA;
	if (head) return git("diff", "--name-only", "--no-renames", `${base}...${head}`);
	return [...git("diff", "--name-only", "--no-renames", base), ...git("ls-files", "--others", "--exclude-standard")];
}

function selfTest(): string[] {
	const failures: string[] = [];
	const expect = (name: string, errors: string[], want: RegExp | null) => {
		if (want ? !errors.some((e) => want.test(e)) : errors.length) failures.push(`${name}: got ${JSON.stringify(errors)}`);
	};
	expect("a diff of only spec/treasury/model.ts fails", checkDiff(map, ["spec/treasury/model.ts"], ""), /changes spec\/treasury\//);
	expect("the same diff with Spec-unchanged passes", checkDiff(map, ["spec/treasury/model.ts"], "Why\n\nSpec-unchanged: renames a local variable\n"), null);
	expect("Spec-unchanged with no reason fails", checkDiff(map, ["spec/treasury/model.ts"], "Spec-unchanged:   "), /changes spec\/treasury\//);
	expect("model.ts with its doc passes", checkDiff(map, ["spec/treasury/model.ts", "docs/spec/05-treasury.md"], ""), null);
	expect("an unmapped folder passes", checkDiff(map, ["packages/core/ids.ts"], ""), null);

	const fileFacts = map.facts.filter((f) => "file" in f.source);
	const dir = mkdtempSync(join(tmpdir(), "spec-check-self-test-"));
	for (const f of fileFacts)
		for (const p of [f.doc, (f.source as { file: string }).file]) {
			mkdirSync(dirname(join(dir, p)), { recursive: true });
			cpSync(join(repo, p), join(dir, p));
		}
	expect("an unchanged copy passes", checkFacts(fileFacts, dir), null);
	const policy = join(dir, "spec/treasury/policy.launch.json");
	const original = readFileSync(policy, "utf8");
	const p = JSON.parse(original);
	p.velocity_cap.max_cents = 20000;
	writeFileSync(policy, JSON.stringify(p));
	expect("a velocity cap changed without its doc fails", checkFacts(fileFacts, dir), /"velocity cap amount": docs\/spec\/05-treasury\.md says 100, the source says 200/);
	writeFileSync(policy, original);
	const doc = join(dir, "docs/spec/05-treasury.md");
	writeFileSync(doc, readFileSync(doc, "utf8").replace("The launch window is 168 hours", "The launch window is a week"));
	expect("a doc that drops a fact's sentence fails", checkFacts(fileFacts, dir), /"related-spend window": .* no longer matches/);
	const broken: SpecMap = { folders: [{ path: "spec/nowhere/", docs: ["docs/spec/99.md"] }], facts: [{ ...map.facts[0], text: "no group" }, map.facts[0]] };
	const errors = validateMap(broken, repo);
	for (const want of [/spec\/nowhere\/ must be an existing folder/, /docs\/spec\/99\.md does not exist/, /has no capture group/, /listed twice/]) expect(`a broken map is refused for ${want}`, errors, want);
	return failures;
}

const mode = process.argv[2];
let failures: string[];
let ok: string;
if (mode === "--self-test") {
	failures = selfTest();
	ok = "ok: spec-check self-test caught every planted defect";
} else {
	failures = [...validateMap(map, repo), ...checkFacts(map.facts, repo)];
	ok = `ok: ${map.facts.length} facts match their sources, and ${map.folders.length} folders are mapped`;
	if (mode === "--pr") {
		try {
			failures.push(...checkDiff(map, changedFiles(), process.env.PR_BODY ?? ""));
		} catch (e) {
			failures.push((e as Error).message);
		}
		ok = `ok: every mapped folder this PR changes has its doc changed or a Spec-unchanged reason, and ${map.facts.length} facts match their sources`;
	} else if (mode) failures.push(`unknown flag ${mode}`);
}
for (const f of failures) console.log(`FAIL ${f}`);
if (!failures.length) console.log(ok);
process.exit(failures.length ? 1 : 0);
