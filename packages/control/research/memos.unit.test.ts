// Build plan R-01's unit check (docs/spec/13-build-plan.md#r-01-research-track): every memo in research/ is one the
// importer takes, so it has every template field, and both of its test's error rates are within the registration
// limits. research/README.md holds the blank template, which must fill into such a memo and is never read as one.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { designOf, FIELDS, isObject, parseMemo } from "./memo.ts";
import { ratesBps } from "./power.ts";
import { SOURCE } from "./research.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const RESEARCH = join(REPO, "research");
const LIMITS: { max_false_fail_bps: number; max_false_pass_bps: number } = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8")).experiments;

// Each problem with the memos in a folder: a name the importer refuses, the importer's refusal, or a rate above its
// limit, compared exactly as registration compares it. README.md holds the template and is not a memo.
function problems(dir: string): string[] {
	return readdirSync(dir)
		.filter((f) => f.endsWith(".md") && f !== "README.md")
		.sort()
		.flatMap((f) => {
			if (!SOURCE.test(`research/${f}`)) return [`${f}: invalid_field source`];
			const parsed = parseMemo(readFileSync(join(dir, f), "utf8"));
			if (!parsed.ok) return [`${f}: ${parsed.reason} ${parsed.field}`];
			const memo = parsed.value;
			const rates = ratesBps(designOf(memo));
			return [
				...(rates.false_fail_bps > LIMITS.max_false_fail_bps ? [`${f}: false_fail_above_limit ${memo.test.false_fail}`] : []),
				...(rates.false_pass_bps > LIMITS.max_false_pass_bps ? [`${f}: false_pass_above_limit ${memo.test.false_pass}`] : []),
			];
		});
}

test("every memo in research/ is one the importer takes, with both error rates within the registration limits", () => {
	assert.deepEqual(problems(RESEARCH), []);
});

const DIGEST = readFileSync(new URL("fixtures/data-digest.md", import.meta.url), "utf8");
const BLOCK = /```research-memo\n([\s\S]*?)\n```/;
// The data digest memo with its block changed by `change`.
const digestWith = (change: (m: any) => void) =>
	DIGEST.replace(BLOCK, (_, json: string) => {
		const m = JSON.parse(json);
		change(m);
		return `\`\`\`research-memo\n${JSON.stringify(m, null, "\t")}\n\`\`\``;
	});

test("the check passes a good memo and names each memo the importer refuses and each rate above its limit", () => {
	const dir = mkdtempSync(join(tmpdir(), "research-memos-"));
	try {
		writeFileSync(join(dir, "README.md"), "The template, not a memo.\n");
		writeFileSync(join(dir, "data-digest.md"), DIGEST);
		writeFileSync(join(dir, "data digest.md"), DIGEST);
		writeFileSync(join(dir, "no-hypothesis.md"), digestWith((m) => { delete m.test.hypothesis; }));
		// Rates from `node spec/research/power.ts 280 6 45 90`: false fail 41.1%, false pass 9.6%.
		writeFileSync(join(dir, "slow-signal.md"), digestWith((m) => { m.model.good_cac_cents = 4500; m.test.false_fail = "41.1%"; }));
		// Rates from `node spec/research/power.ts 480 6 60 120`: false fail 19.1%, false pass 21.5%.
		writeFileSync(
			join(dir, "loose-pass.md"),
			digestWith((m) => {
				Object.assign(m.model, { good_cac_cents: 6000, bad_cac_cents: 12000 });
				Object.assign(m.test, { spend_ceiling_cents: 48000, false_fail: "19.1%", false_pass: "21.5%" });
			}),
		);
		assert.deepEqual(problems(dir), [
			"data digest.md: invalid_field source",
			"loose-pass.md: false_pass_above_limit 21.5%",
			"no-hypothesis.md: missing_field test.hypothesis",
			"slow-signal.md: false_fail_above_limit 41.1%",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const README = readFileSync(join(RESEARCH, "README.md"), "utf8");
// The template: the research-memo block inside the README's ~~~markdown fence, and the block's JSON.
const [, template, templateJson] = /^~~~markdown\n(```research-memo\n([\s\S]*?)\n```)\n~~~$/m.exec(README) ?? [];
const at = (o: unknown, keys: string[]) => keys.reduce<unknown>((x, k) => (isObject(x) ? x[k] : undefined), o);

test("research/README.md is not a memo, and its template unfilled is refused at the first field to fill", () => {
	assert.deepEqual(parseMemo(README), { ok: false, reason: "no_memo_block", field: null });
	assert.ok(template, "README.md holds a research-memo block inside a ~~~markdown fence");
	assert.deepEqual(parseMemo(template), { ok: false, reason: "missing_field", field: "buyer" });
});

test("the template, each field filled with the data digest's value, is a memo the importer takes", () => {
	assert.ok(template && templateJson, "README.md holds a research-memo block inside a ~~~markdown fence");
	const digest = parseMemo(DIGEST);
	assert.ok(digest.ok);
	const filled = JSON.parse(templateJson);
	for (const [path] of FIELDS) {
		const keys = path.split(".");
		const last = keys.pop()!;
		const parent = at(filled, keys);
		assert.ok(isObject(parent) && Object.hasOwn(parent, last), `the template has ${path}`);
		parent[last] = at(digest.value, path.split("."));
	}
	const memo = parseMemo(template.replace(templateJson, () => JSON.stringify(filled, null, "\t")));
	assert.equal(memo.ok, true, JSON.stringify(memo));
});
