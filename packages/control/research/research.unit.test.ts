// The research pipeline's pure parts: the power port against spec/research/power.ts, the memo format, the registration
// parse and the capital ranking.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HOLD, type Option, parseOptions, rank } from "./capital.ts";
import { archiveReason, parseMemo } from "./memo.ts";
import { percent, POWER, ratesBps } from "./power.ts";
import { parseRegistration } from "./research.ts";

const REPO = new URL("../../../", import.meta.url);
const script = (...args: string[]) => execFileSync(process.execPath, [new URL("spec/research/power.ts", REPO).pathname, ...args], { encoding: "utf8" });
const port = (spend: number, k: number, good: number, bad: number) => POWER.paid_acquisition({ metric: "paid_acquisition", spend_cents: spend * 100, pass_at_least: k, good_cac_cents: good * 100, bad_cac_cents: bad * 100 });

test("the power port prints spec/research/power.ts's example table row for row", () => {
	const rows = [...script("--example").matchAll(/^\$(\d+)\s+(\d+)\s+\$(\d+)\s+\$(\d+)\s+([\d.]+%)\s+([\d.]+%)$/gm)];
	assert.equal(rows.length, 4);
	for (const [, spend, k, good, bad, falseFail, falsePass] of rows) {
		const r = port(Number(spend), Number(k), Number(good), Number(bad));
		assert.deepEqual([percent(r.falseFail), percent(r.falsePass)], [falseFail, falsePass], `$${spend}, ${k} sales, $${good} against $${bad}`);
	}
});

test("the power port agrees with the script on tests outside its example", () => {
	for (const [spend, k, good, bad] of [[340, 9, 30, 90], [230, 4, 20, 100], [1000, 12, 45, 140]] as const) {
		const r = port(spend, k, good, bad);
		assert.equal(script(String(spend), String(k), String(good), String(bad)).trim(), `false fail ${percent(r.falseFail)}, false pass ${percent(r.falsePass)}`);
	}
});

test("the script's rates match exact sums, past the mean where exp(-mean) underflows and up to the largest design", () => {
	assert.match(script("--check"), /^ok: /);
});

test("the power port computes large means in log space: a good offer that needs more sales than it expects fails, never 0", () => {
	// Exact rates from 120-digit sums, in basis points rounded up: a mean of 1,000 needing 2,000 sales, of 746 needing
	// 800 (exp(-746) is 0 in a double), and the largest design, 10,000 sales expected.
	for (const [spend, k, good, bad, falseFail, falsePass] of [
		[100_000, 2_000, 100, 300, 10_000, 0],
		[74_600, 800, 100, 248, 9_740, 0],
		[1_000_000, 10_000, 100, 200, 4_987, 0],
		[1_000_000, 9_800, 100, 105, 223, 25],
	] as const) {
		const d = { metric: "paid_acquisition", spend_cents: spend, pass_at_least: k, good_cac_cents: good, bad_cac_cents: bad } as const;
		assert.deepEqual(ratesBps(d), { false_fail_bps: falseFail, false_pass_bps: falsePass }, JSON.stringify(d));
	}
});

const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8");
const BLOCK = /```research-memo\n[\s\S]*?\n```/;
const memoOf = (md: string) => JSON.parse(md.match(BLOCK)![0].slice("```research-memo\n".length, -4));
const withMemo = (md: string, m: unknown) => md.replace(BLOCK, () => `\`\`\`research-memo\n${JSON.stringify(m, null, "\t")}\n\`\`\``);
// The parsed memo's buyer, or the refusal's reason.
const buyer = (r: ReturnType<typeof parseMemo>) => (r.ok ? r.value.buyer : r.reason);
const indented = (text: string) => text.replace(/^/gm, "  ");
const AMBIGUOUS = { ok: false, reason: "ambiguous_fence", field: null };

// The fields docs/spec/14-operating-loop.md#research-starts-before-the-platform lists, as the README's format names them.
const REQUIRED = [
	"memo",
	"buyer",
	"substitute",
	"purchase_trigger",
	"channel",
	"delivery",
	"launch_constraints.passes",
	"launch_constraints.notes",
	"operability.recurring_operations",
	"operability.no_person",
	"operability.partners_api",
	"operability.stack_path",
	"operability.obligations_priced",
	"operability.compliance_path",
	"owner_minutes_per_month",
	"model.good_cac_cents",
	"model.bad_cac_cents",
	"test.hypothesis",
	"test.metric",
	"test.spend_ceiling_cents",
	"test.pass_at_least",
	"test.window_days",
	"test.refund_policy",
	"test.false_fail",
	"test.false_pass",
];

test("both fixture memos parse", () => {
	for (const name of ["data-digest.md", "phone-concierge.md"]) assert.equal(parseMemo(fixture(name)).ok, true, name);
});

test("a memo missing any required field is refused with that field named", () => {
	const md = fixture("data-digest.md");
	for (const path of REQUIRED) {
		const m = memoOf(md);
		const keys = path.split(".");
		const last = keys.pop()!;
		delete keys.reduce((o, k) => o[k], m)[last];
		assert.deepEqual(parseMemo(withMemo(md, m)), { ok: false, reason: "missing_field", field: path });
	}
});

test("a memo whose rates are not power.ts's, whose metric has no power function, or with no memo block is refused", () => {
	const md = fixture("data-digest.md");
	for (const rate of ["false_fail", "false_pass"]) {
		const typo = memoOf(md);
		typo.test[rate] = "9.5%";
		assert.deepEqual(parseMemo(withMemo(md, typo)), { ok: false, reason: "rate_mismatch", field: `test.${rate}` });
	}
	const metric = memoOf(md);
	metric.test.metric = "conversion_rate";
	assert.deepEqual(parseMemo(withMemo(md, metric)), { ok: false, reason: "no_power_function", field: "test.metric" });
	assert.deepEqual(parseMemo(md.replace("```research-memo", "```json")), { ok: false, reason: "no_memo_block", field: null });
});

test("the memo is the one top-level research-memo block, of at most 64 kB, in a file with LF, CRLF or CR line ends", () => {
	const md = fixture("data-digest.md");
	for (const end of ["\r\n", "\r"]) assert.equal(buyer(parseMemo(md.replace(/\n/g, end))), memoOf(md).buyer, JSON.stringify(end));
	// A block inside another fence is an example, not the memo: alone it is no memo, and beside the memo it is ignored.
	const example = memoOf(md);
	example.buyer = "a buyer in an example";
	const block = withMemo(md, example).match(BLOCK)![0];
	// A ```markdown fence closes at the example's own closing line, as CommonMark reads it, so only the ~~~ and longer
	// fences hold the example whole and leave a memo after them at the top level.
	for (const [open, close, nests] of [["```markdown", "```", false], ["~~~", "~~~", true], ["````", "````", true]] as const) {
		const fenced = `Example:\n\n${open}\n${block}\n${close}\n`;
		assert.deepEqual(parseMemo(fenced), { ok: false, reason: "no_memo_block", field: null }, open);
		assert.equal(buyer(parseMemo(`${md}\n${fenced}`)), memoOf(md).buyer, open);
		if (nests) assert.equal(buyer(parseMemo(`${fenced}\n${md}`)), memoOf(md).buyer, open);
	}
	// Two top-level blocks are refused, whichever is first.
	for (const two of [`${md}\n${block}\n`, `${block}\n\n${md}`]) assert.deepEqual(parseMemo(two), { ok: false, reason: "two_memo_blocks", field: null });
	// A block over 64 kB is refused before it is parsed.
	const big = memoOf(md);
	big.model.notes = "x".repeat(64 * 1024);
	assert.deepEqual(parseMemo(withMemo(md, big)), { ok: false, reason: "memo_too_large", field: null });
	// The limit counts bytes: 22,000 euro signs are 66,000 bytes, though a third as many characters.
	big.model.notes = "€".repeat(22_000);
	assert.deepEqual(parseMemo(withMemo(md, big)), { ok: false, reason: "memo_too_large", field: null });
});

test("a fence whose info string's first word is research-memo opens a memo block, whatever its fence; an indented one, or a tag CommonMark decodes, refuses the file", () => {
	const md = fixture("data-digest.md");
	const other = JSON.stringify({ ...memoOf(md), buyer: "another buyer" }, null, "\t");
	// CommonMark tags each of these research-memo: alone it is the memo, and after the memo it is a second block.
	for (const [open, close] of [["~~~research-memo", "~~~"], ["````research-memo", "````"], ["```research-memo  ", "```"], ["``` research-memo", "```"], ["```research-memo extra", "```"], ["```research-memo\xa0extra", "```"]]) {
		assert.equal(buyer(parseMemo(`${open}\n${other}\n${close}\n`)), "another buyer", open);
		assert.deepEqual(parseMemo(`${md}\n${open}\n${other}\n${close}\n`), { ok: false, reason: "two_memo_blocks", field: null }, open);
	}
	// Another first word is another tag.
	assert.equal(buyer(parseMemo(`${md}\n\`\`\`research-memos\n${other}\n\`\`\`\n`)), memoOf(md).buyer);
	// An indented opener may sit in a list item's fence that opens on the item's own line, which the scan cannot see:
	// there CommonMark renders the block as plain code. A backslash escape or a character reference in the tag is one
	// CommonMark decodes, so research&#45;memo is a memo tag too.
	for (const doc of [
		`  \`\`\`research-memo\n${indented(other)}\n  \`\`\`\n`,
		`- ~~~\n  \`\`\`research-memo\n${indented(other)}\n  \`\`\`\n  ~~~\n`,
		`${md}\n\`\`\`research&#45;memo\n${other}\n\`\`\`\n`,
		`${md}\n\`\`\`research\\-memo\n${other}\n\`\`\`\n`,
		`${md}\n\`\`\`research-memo&nbsp;x\n${other}\n\`\`\`\n`,
	])
		assert.deepEqual(parseMemo(doc), AMBIGUOUS, doc.slice(0, 40));
});

test("a leading byte order mark is dropped, as cmark drops it, and a fence right after it, which commonmark.js reads as text, refuses the file", () => {
	const md = fixture("data-digest.md");
	const block = md.match(BLOCK)![0];
	assert.equal(buyer(parseMemo(`\u{FEFF}${md}`)), memoOf(md).buyer);
	// After the mark, an HTML line is the file's first line, so it is refused as HTML: cmark hides the memo in it.
	assert.deepEqual(parseMemo(`\u{FEFF}<div>\n${block}\n`), { ok: false, reason: "raw_html", field: null });
	// cmark opens a fence on the first line and commonmark.js does not, so they render different memos.
	const other = withMemo(md, { ...memoOf(md), buyer: "another buyer" }).match(BLOCK)![0];
	for (const doc of [`\u{FEFF}${block}\n`, `\u{FEFF}~~~\n${other}\n~~~\n${block}\n`]) assert.deepEqual(parseMemo(doc), AMBIGUOUS, doc.slice(0, 20));
});

test("a memo block left open runs to the end of the file, as in CommonMark: alone it is the memo, and after another it is a second block", () => {
	const md = fixture("data-digest.md");
	const open = withMemo(md, { ...memoOf(md), buyer: "another buyer" }).match(BLOCK)![0].slice(0, -"\n```".length);
	assert.equal(buyer(parseMemo(`${open}\n`)), "another buyer");
	assert.deepEqual(parseMemo(`${md}\n${open}\n`), { ok: false, reason: "two_memo_blocks", field: null });
});

test("a memo file with raw HTML outside the memo block is refused as raw_html, since HTML can hide the block it imports", () => {
	const md = fixture("data-digest.md");
	const block = md.match(BLOCK)![0];
	const raw = { ok: false, reason: "raw_html", field: null };
	// One line for each of CommonMark's HTML block start conditions, types 1 to 7, that no other type meets. Each hides
	// the memo after it when the file renders.
	for (const line of ["<script>let draft = 1;", "<!-- an older draft", "<?x draft", "<!DOCTYPE draft", "<![CDATA[ draft", '<div class="draft">a draft', "<span hidden>"])
		assert.deepEqual(parseMemo(`${line}\n${block}\n`), raw, line);
	// A type 1 or type 6 tag name alone at the end of its line starts a block too.
	for (const line of ["<script", "<div"]) assert.deepEqual(parseMemo(`${line}\n${block}\n`), raw, line);
	// Anywhere outside the memo block, whatever the context: after the memo, indented up to three spaces, after a
	// paragraph line, where type 7 starts no block, and inside an example fence. A fence in a list item ends with the
	// item, so in the last case CommonMark reads <script> at the top level, and it hides the memo.
	for (const doc of [`${md}\n<!-- a note -->\n`, `   <div>\n\n${md}`, `Notes.\n<span hidden>\n${block}\n`, `~~~\n<div>\n~~~\n\n${md}`, `- item\n\n  \`\`\`\n<script>\n  \`\`\`\n${block}\n`])
		assert.deepEqual(parseMemo(doc), raw, doc.slice(0, 40));
	// A CR alone ends a line, as in CommonMark, so it cannot hide an HTML line in the prose before it.
	assert.deepEqual(parseMemo(`Notes.\r<script>\n${block}\n</script>\n`), raw);
	// Not raw HTML: a line indented four spaces is code, and an autolink, a tag after text, or a complete tag with text
	// after it on its line is inline, since type 7 needs the tag alone.
	for (const doc of [`    <div>\n\n${md}`, `<https://example.com/report>\n\n${md}`, `<owner@example.com>\n\n${md}`, `A <b>bold</b> claim.\n\n${md}`, `<b>Note</b> the CAC is a guess.\n\n${md}`])
		assert.equal(buyer(parseMemo(doc)), memoOf(md).buyer, doc.slice(0, 30));
});

test("a backtick fence's info string holds no backtick, as in CommonMark, and a tilde fence's may", () => {
	const md = fixture("data-digest.md");
	// A line of three backticks with a backtick after them is inline code, so it opens no fence and hides no memo.
	assert.equal(buyer(parseMemo(`\`\`\`inline\` code before the memo\n\n${md}`)), memoOf(md).buyer);
	// A tilde fence may carry a backtick in its info string, so the block inside it is an example.
	const example = md.match(BLOCK)![0];
	assert.deepEqual(parseMemo(`~~~ an \`example\`\n${example}\n~~~\n`), { ok: false, reason: "no_memo_block", field: null });
	// A fence line indented four spaces is code and opens no fence, and a longer closing line closes a fence.
	assert.equal(buyer(parseMemo(`    ~~~\n\n${md}`)), memoOf(md).buyer);
	assert.equal(buyer(parseMemo(`\`\`\`\`\nan example\n\`\`\`\`\`\n\n${md}`)), memoOf(md).buyer);
});

test("a fence indented one to three spaces may sit in a list item, so a later line indented less, which would end the item and the fence, refuses the file", () => {
	const md = fixture("data-digest.md");
	const a = md.match(BLOCK)![0];
	const b = withMemo(md, { ...memoOf(md), buyer: "another buyer" }).match(BLOCK)![0];
	const json = (block: string) => block.split("\n").slice(1, -1).join("\n");
	// rv3's cases. CommonMark ends the item, and its fence, at the first line indented less than the item's text, so the
	// rendered memo is b, or no memo, where the scanner would read a.
	for (const doc of [
		`- item\n\n  \`\`\`\n${a}\n${b}\n`,
		`- item\n\n  \`\`\`\nprose\n  \`\`\`\n${a}\n`,
		`- item\n\n  ~~~\n${b}\n  ~~~\n${a}\n`,
		`1. item\n\n   ~~~\n${b}\n   ~~~\n${a}\n`,
		`- item\n  ~~~\n${b}\n  ~~~\n${a}\n`,
		`- item\n\n  \`\`\`\n${b}\n  \`\`\`\n${a}\n`,
		// A no-break space is text to CommonMark, not a blank, so its line ends the item too.
		`- item\n\n  ~~~\n\xa0\n  \`\`\`research-memo\n${indented(json(b))}\n  \`\`\`\n  ~~~\n${a}\n`,
	])
		assert.deepEqual(parseMemo(doc), AMBIGUOUS, doc.slice(0, 30));
	// The cost: a fence indented at the top level whose lines are indented less than it is refused the same way.
	assert.deepEqual(parseMemo(`  ~~~\n${b}\n  ~~~\n\n${md}`), AMBIGUOUS);
	// A fence in a list item whose lines keep the item's indent, blank lines included, reads as CommonMark reads it.
	assert.equal(buyer(parseMemo(`1. Run the test:\n\n   \`\`\`sh\n   node test.ts\n\n   echo done\n   \`\`\`\n\n${md}`)), memoOf(md).buyer);
});

test("memo text is at most 2,000 characters that Postgres stores as given: well-formed UTF-16 with no NUL", () => {
	const md = fixture("data-digest.md");
	const withBuyer = (buyer: string) => {
		const m = memoOf(md);
		m.buyer = buyer;
		return parseMemo(withMemo(md, m));
	};
	assert.equal(buyer(withBuyer("x".repeat(2_000))), "x".repeat(2_000));
	assert.deepEqual(withBuyer("   "), { ok: false, reason: "invalid_field", field: "buyer" });
	assert.equal(buyer(withBuyer("a buyer 😀")), "a buyer 😀");
	// JSON.stringify writes a lone surrogate and NUL as \u escapes, as a memo file would hold them.
	for (const bad of ["x".repeat(2_001), "\ud83d a buyer", "a buyer \ude00", "a \u0000 buyer"]) assert.deepEqual(withBuyer(bad), { ok: false, reason: "invalid_field", field: "buyer" }, JSON.stringify(bad));
});

test("a memo block nested deeper than 32 levels, or holding any string jsonb refuses or a number past a double's range, is not_json", () => {
	const md = fixture("data-digest.md");
	// The memo is level 1, model level 2, and pad level 3: n arrays reach level n + 2.
	const padded = (pad: unknown, key = "pad") => {
		const m = memoOf(md);
		m.model[key] = pad;
		return parseMemo(withMemo(md, m));
	};
	// The pad as the file holds it: JSON.stringify overflows the stack on the deepest arrays, and writes Infinity as null.
	const literal = (json: string) => parseMemo(withMemo(md, { ...memoOf(md), model: { ...memoOf(md).model, pad: "PAD" } }).replace('"PAD"', json));
	const nested = (n: number) => literal(`${"[".repeat(n)}${"]".repeat(n)}`);
	assert.equal(nested(30).ok, true);
	for (const n of [31, 30_000]) assert.deepEqual(nested(n), { ok: false, reason: "not_json", field: null }, String(n));
	// JSON.parse reads a number past a double's range as Infinity, which jsonb would store as null.
	assert.equal(literal("1e308").ok, true);
	for (const big of ["1e400", "-1e400", "[1e400]"]) assert.deepEqual(literal(big), { ok: false, reason: "not_json", field: null }, big);
	for (const [pad, key] of [["\ud83d", "pad"], [["a", "\u0000"], "pad"], [1, "\u0000"]] as const) assert.deepEqual(padded(pad, key), { ok: false, reason: "not_json", field: null }, JSON.stringify([pad, key]));
});

test("a memo file over 256 kB is refused before it is scanned, and the limit counts bytes", () => {
	const md = fixture("data-digest.md");
	// 50 MB of alternating fences took 3.4 s to scan, and 50 MB inside one open fence 1.7 s.
	for (const [name, huge] of [["alternating fences", "```\n".repeat(13 * 2 ** 20)], ["one open fence", `~~~\n${"a\n".repeat(25 * 2 ** 20)}`]] as const) {
		const start = performance.now();
		assert.deepEqual(parseMemo(huge), { ok: false, reason: "memo_too_large", field: null }, name);
		assert.ok(performance.now() - start < 100, `${name}: ${performance.now() - start} ms`);
	}
	const limit = 256 * 1024;
	const padded = (bytes: number, char: string) => `${md}\n${char.repeat(Math.ceil((bytes - Buffer.byteLength(md) - 1) / Buffer.byteLength(char)))}`;
	assert.equal(Buffer.byteLength(padded(limit, "x")), limit);
	assert.equal(parseMemo(padded(limit, "x")).ok, true);
	assert.deepEqual(parseMemo(padded(limit + 1, "x")), { ok: false, reason: "memo_too_large", field: null });
	// Three bytes a character: past the limit in bytes, though far under it in characters.
	const euros = padded(limit + 1, "€");
	assert.ok(Buffer.byteLength(euros) > limit && euros.length < limit / 2);
	assert.deepEqual(parseMemo(euros), { ok: false, reason: "memo_too_large", field: null });
	// A string longer than the limit in UTF-16 units is longer in bytes, so it is refused without counting them.
	const byteLength = Buffer.byteLength;
	let counted = 0;
	Buffer.byteLength = ((...a: Parameters<typeof byteLength>) => (counted++, byteLength(...a))) as typeof byteLength;
	try {
		assert.deepEqual(parseMemo("x".repeat(limit + 1)), { ok: false, reason: "memo_too_large", field: null });
	} finally {
		Buffer.byteLength = byteLength;
	}
	assert.equal(counted, 0);
});

// The memo with its test changed, and its typed rates as the port computes them.
function retested(md: string, test: Record<string, number>, model: Record<string, number> = {}): string {
	const m = memoOf(md);
	Object.assign(m.test, test);
	Object.assign(m.model, model);
	const r = POWER.paid_acquisition({ metric: "paid_acquisition", spend_cents: m.test.spend_ceiling_cents, pass_at_least: m.test.pass_at_least, good_cac_cents: m.model.good_cac_cents, bad_cac_cents: m.model.bad_cac_cents });
	[m.test.false_fail, m.test.false_pass] = [percent(r.falseFail), percent(r.falsePass)];
	return withMemo(md, m);
}

test("a memo whose test needs more than 10,000 sales, or expects more than 10,000, is refused before any rate is computed", () => {
	const md = fixture("data-digest.md");
	assert.equal(parseMemo(retested(md, { pass_at_least: 10_000, spend_ceiling_cents: 1_000_000 }, { good_cac_cents: 100, bad_cac_cents: 200 })).ok, true);
	const k = memoOf(md);
	k.test.pass_at_least = 10_001;
	assert.deepEqual(parseMemo(withMemo(md, k)), { ok: false, reason: "design_out_of_range", field: "test.pass_at_least" });
	const sales = memoOf(md);
	sales.test.spend_ceiling_cents = 1_000_100;
	sales.model.good_cac_cents = 100;
	assert.deepEqual(parseMemo(withMemo(md, sales)), { ok: false, reason: "design_out_of_range", field: "test.spend_ceiling_cents" });
});

test("Screen's archive reason is cut at 500 code points, never inside a surrogate pair", () => {
	const md = fixture("data-digest.md");
	const prefix = "operability.recurring_operations: ";
	// An emoji across UTF-16 units 499 and 500, and 600 emoji, which are 1,200 units.
	for (const evidence of [`${"a".repeat(499 - prefix.length)}😀 and more`, "😀".repeat(600)]) {
		const m = memoOf(md);
		m.operability.recurring_operations = { answer: "no", evidence };
		const memo = parseMemo(withMemo(md, m));
		assert.ok(memo.ok);
		assert.equal(archiveReason(memo.value), Array.from(`${prefix}${evidence}`).slice(0, 500).join(""));
	}
});

const registration = { experiment: "exp_01JF0000000000000000000000", idea: "idea_01JF0000000000000000000000", hypothesis: "h", metric: "paid_acquisition", pass_at_least: 6, spend_ceiling_cents: 28_000, window_days: 30, refund_policy: "r" };

test("a registration that types a rate or names a business is refused, and so is one with a field missing or a metric with no power function", () => {
	assert.equal(parseRegistration(registration).ok, true);
	// The hypothesis, metric, pass rule, spend ceiling, window and refund policy come from the model record's test, so a
	// registration may leave them out.
	const { hypothesis: _h, metric: _m, pass_at_least: _p, spend_ceiling_cents: _s, window_days: _w, refund_policy: _r, ...bare } = registration;
	assert.deepEqual(parseRegistration(bare), { ok: true, value: bare });
	assert.deepEqual(parseRegistration({ ...registration, false_pass_bps: 0 }), { ok: false, reason: "rate_supplied", field: "false_pass_bps" });
	assert.deepEqual(parseRegistration({ ...registration, rates: {} }), { ok: false, reason: "rate_supplied", field: "rates" });
	assert.deepEqual(parseRegistration({ ...registration, good_cac_cents: 1 }), { ok: false, reason: "unknown_field", field: "good_cac_cents" });
	// control picks the research business, so a registration cannot route an experiment's loss to a venture's books.
	assert.deepEqual(parseRegistration({ ...registration, business: "biz_01JF0000000000000000000000" }), { ok: false, reason: "unknown_field", field: "business" });
	const { idea: _, ...missing } = registration;
	assert.deepEqual(parseRegistration(missing), { ok: false, reason: "missing_field", field: "idea" });
	assert.deepEqual(parseRegistration({ ...registration, metric: "conversion_rate" }), { ok: false, reason: "no_power_function", field: "metric" });
	// Its text is stored as given, so a lone surrogate or a NUL is refused.
	for (const bad of ["\ud83d", "\u0000"]) assert.deepEqual(parseRegistration({ ...registration, hypothesis: `h ${bad}` }), { ok: false, reason: "invalid_field", field: "hypothesis" });
});

test("a registration whose pass rule needs more than 10,000 sales is refused before control reads the idea", () => {
	assert.equal(parseRegistration({ ...registration, pass_at_least: 10_000 }).ok, true);
	for (const k of [10_001, Number.MAX_SAFE_INTEGER]) assert.deepEqual(parseRegistration({ ...registration, pass_at_least: k }), { ok: false, reason: "design_out_of_range", field: "pass_at_least" });
});

const option = (subject: string, commitment: number, low: number, base: number, high: number): Option => ({
	subject,
	commitment_cents: commitment,
	cases: { low: { cash_cents: low, probability_bps: 2_500 }, base: { cash_cents: base, probability_bps: 5_000 }, high: { cash_cents: high, probability_bps: 2_500 } },
	max_cash_at_risk_cents: commitment,
	next_evidence_days: 30,
});

test("a capital memo takes an array of at most 100 options, each subject once, and refuses anything else as invalid_option", () => {
	const subjects = Array.from({ length: 101 }, (_, i) => `biz_01JF${String(i).padStart(22, "0")}`);
	const options = subjects.map((s) => option(s, 1_000, 0, 1_000, 0));
	assert.deepEqual(parseOptions(options.slice(0, 100)), { ok: true, value: options.slice(0, 100) });
	assert.deepEqual(parseOptions(options), { ok: false, reason: "invalid_option", field: "options" });
	for (const raw of [null, undefined, {}, { 0: options[0] }, "options", 5]) assert.deepEqual(parseOptions(raw), { ok: false, reason: "invalid_option", field: "options" }, JSON.stringify(raw));
	for (const raw of [5, [], null]) assert.deepEqual(parseOptions([raw]), { ok: false, reason: "invalid_option", field: "options[0]" }, JSON.stringify(raw));
	assert.deepEqual(parseOptions([options[0], options[1], options[0]]), { ok: false, reason: "invalid_option", field: "options[2].subject" });
});

test("an option holds only its known fields: an unknown key at any level is refused by its path, however deep its value", () => {
	const o = { ...option("biz_01JF0000000000000000000000", 1_000, 0, 2_000, 0), research: { test_cost_cents: 100, prevented_commitment_cents: 5_000 } };
	assert.deepEqual(parseOptions([o]), { ok: true, value: [o] });
	const refused = (field: string) => ({ ok: false, reason: "invalid_option", field: `options[0].${field}` });
	assert.deepEqual(parseOptions([{ ...o, junk: { note: "x".repeat(10_000) } }]), refused("junk"));
	assert.deepEqual(parseOptions([{ ...o, cases: { ...o.cases, worst: o.cases.low } }]), refused("cases.worst"));
	assert.deepEqual(parseOptions([{ ...o, cases: { ...o.cases, low: { ...o.cases.low, note: "" } } }]), refused("cases.low.note"));
	assert.deepEqual(parseOptions([{ ...o, research: { ...o.research, note: "" } }]), refused("research.note"));
	// A case's probability is a share of 10,000 basis points: none is negative, and the three sum to 10,000.
	assert.deepEqual(parseOptions([{ ...o, cases: { ...o.cases, low: { ...o.cases.low, probability_bps: -2_500 }, base: { ...o.cases.base, probability_bps: 10_000 } } }]), refused("cases.low"));
	assert.deepEqual(parseOptions([{ ...o, cases: { ...o.cases, low: { ...o.cases.low, probability_bps: 2_000 } } }]), refused("cases"));
	// 20,000 nested arrays overflowed the stack when the filing serialized the option. Now the key is refused first.
	const deep = JSON.parse(`${"[".repeat(20_000)}${"]".repeat(20_000)}`);
	assert.deepEqual(parseOptions([{ ...o, junk: deep }]), refused("junk"));
});

test("the ranking orders options by expected cash per dollar committed, with holding cash among them", () => {
	// Expected cash: a 7,500 on 5,000 (1.5 per dollar), b 10,000 on 20,000 (0.5), c -2,500 on 10,000 (below holding cash).
	const a = option("idea_01JF000000000000000000000A", 5_000, 0, 5_000, 20_000);
	const b = option("biz_01JF0000000000000000000000B", 20_000, -10_000, 10_000, 30_000);
	const c = option("idea_01JF000000000000000000000C", 10_000, -20_000, 0, 10_000);
	const ranked = rank([c, b, a], { free_cash_cents: 100_000, live_pilots: 1 });
	assert.deepEqual(ranked.map((r) => [r.subject, r.expected_cents]), [[a.subject, 7_500], [b.subject, 10_000], [HOLD, 0], [c.subject, -2_500]]);
	assert.deepEqual(rank([], { free_cash_cents: 0, live_pilots: 0 }).map((r) => r.subject), [HOLD]);
	// An option that expects nothing ties with holding cash and ranks below it.
	assert.deepEqual(rank([option("biz_01JF0000000000000000000000Z", 1_000, 0, 0, 0)], { free_cash_cents: 10_000, live_pilots: 1 }).map((r) => r.subject), [HOLD, "biz_01JF0000000000000000000000Z"]);
	// Options of equal ratio rank by subject.
	const [y, x] = [option("biz_01JF0000000000000000000000Y", 1_000, 0, 2_000, 0), option("biz_01JF0000000000000000000000X", 2_000, 0, 4_000, 0)];
	assert.deepEqual(rank([y, x], { free_cash_cents: 10_000, live_pilots: 1 }).map((r) => r.subject), [x.subject, y.subject, HOLD]);
});

test("the ranking marks the options past free cash and past the live-pilot limit, and keeps the order", () => {
	const a = option("idea_01JF000000000000000000000A", 5_000, 0, 5_000, 20_000);
	const b = option("biz_01JF0000000000000000000000B", 20_000, -10_000, 10_000, 30_000);
	const d = option("idea_01JF000000000000000000000D", 4_000, 0, 1_000, 2_000);
	const ranked = rank([d, b, a], { free_cash_cents: 12_000, live_pilots: 1 });
	assert.deepEqual(ranked.map((r) => [r.subject, r.flags]), [[a.subject, []], [b.subject, ["exceeds_free_cash"]], [d.subject, ["live_pilot_limit"]], [HOLD, []]]);
});
