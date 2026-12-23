// Plant one research defect at a time in a copy of the packages this package's tests load, and check that its unit or
// database tests fail. Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/research/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails, wholeCopy } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
// The file is a path under packages/.
// `also` is a second edit in the same file, for a break that needs two. `equivalent` says why no test can catch the
// plant: it is run and listed, and its survival fails nothing.
type Mutation = { name: string; file: string; from: string; to: string; also?: { from: string; to: string }; equivalent?: string };
const R = "control/research/research.ts";
const C = "control/research/capital.ts";
const M = "control/research/memo.ts";
const SQL = "db/migrations/0026_research.sql";
const P = "control/research/power.ts";
const T = "control/research/team.ts";
const RT = "db/migrations/0034_research_team.sql";
const I = "control/research/incubate.ts";
const TERMS = "control/research/terms.ts";
const CN = "control/research/constraints.ts";
const MT = "control/research/market-test.ts";
const K = "control/tasks/tasks.ts";
// The memo file's size check, which plants remove or move after the scan.
const FILE_CAP = '\tif (markdown.length > MAX_FILE_BYTES || Buffer.byteLength(markdown) > MAX_FILE_BYTES) return { reason: "memo_too_large" };\n';
// The tail sum before PR-15's fix: it starts from exp(-mean), so a mean above about 745 reads as P(sales < k) = 0. The
// log-space function stays below it under another name.
const FROM_EXP = "function poissonBelow(k: number, mean: number): number {\n\tlet t = Math.exp(-mean);\n\tlet s = 0;\n\tfor (let i = 0; i < k; i++) {\n\t\ts += t;\n\t\tt *= mean / (i + 1);\n\t}\n\treturn s;\n}\nfunction logSpace(k: number, mean: number): number {\n";

const all: Mutation[] = [
	{ name: "a 21% false-pass rate is accepted", file: R, from: "rates.false_pass_bps > policy.experiments.max_false_pass_bps", to: "rates.false_pass_bps > policy.experiments.max_false_pass_bps + 100" },
	{ name: "a false-fail rate above 20% is accepted", file: R, from: "if (rates.false_fail_bps > policy.experiments.max_false_fail_bps)", to: "if (false)" },
	{ name: "the false-pass limit is a literal 20%, not the policy's", file: R, from: "> policy.experiments.max_false_pass_bps)", to: "> 2000)" },
	{ name: "an agent-supplied rate is used", file: R, from: 'if (RATE.test(k)) return { ok: false, reason: "rate_supplied", field: k };', to: "if (RATE.test(k)) continue;" },
	{
		name: "an agent-supplied rate replaces the computed one",
		file: R,
		from: 'const rates = ratesBps(design);\n\treturn tx(pool, async (c) => {\n\t\tawait actingAs(c, ctx, ["research_lead"]);',
		to: 'const rates = { ...ratesBps(design), ...Object.fromEntries(Object.entries(raw as object).filter(([k]) => RATE.test(k))) };\n\treturn tx(pool, async (c) => {\n\t\tawait actingAs(c, ctx, ["research_lead"]);',
		also: { from: 'if (RATE.test(k)) return { ok: false, reason: "rate_supplied", field: k };', to: "if (RATE.test(k)) continue;" },
	},
	{ name: "a metric with no power function is taken as paid acquisition", file: R, from: 'metric: (v) => typeof v === "string" && hasPower(v),', to: 'metric: (v) => typeof v === "string",' },
	{ name: "control may update an archived forecast", file: "db/grants.sql", from: "grant select, insert on table forecast to office_control;", to: "grant select, insert, update, delete on table forecast to office_control;" },
	{ name: "the forecast archive has no write-once trigger", file: SQL, from: "create trigger forecast_write_once before update or delete or truncate on forecast", to: "create trigger forecast_write_once before truncate on forecast" },
	{ name: "a different registration under a registered id returns the old one", file: R, from: 'if (!was.same) throw new Refusal("already_registered", g.experiment);', to: "" },
	{ name: "a changed memo at an imported path returns the old idea", file: R, from: 'if (w.digest !== digest) throw new Refusal("memo_changed", m.source);', to: "" },
	{ name: "a registered experiment needs no forecast in the database", file: SQL, from: "if new.registration is not null and not exists", to: "if false and not exists" },
	{ name: "registration archives the forecast under the idea", file: R, from: 'await archive(c, ctx, g.experiment, "experiment",', to: 'await archive(c, ctx, g.idea, "experiment",' },
	{ name: "the loss cap is not the spend ceiling", file: R, from: "limit: g.spend_ceiling_cents,", to: "limit: g.spend_ceiling_cents * 2," },
	{ name: "holding cash is missing from the ranking", file: C, from: "{ subject: HOLD, e: 0n, c: 1n, commitment: 0 }, ", to: "" },
	{ name: "options rank by expected cash, not per dollar committed", file: C, from: "const d = b.e * a.c - a.e * b.c;", to: "const d = b.e - a.e;" },
	{ name: "a ranking without holding cash is filed", file: C, from: 'if (!m.ranking.includes(HOLD)) throw new Refusal<CapitalReason>("hold_cash_missing", "ranking");', to: "" },
	{ name: "a memo out of the computed order is filed", file: C, from: 'if (m.ranking.length !== memo.ranking.length || memo.ranking.some((r, i) => r.subject !== m.ranking[i])) throw new Refusal<CapitalReason>("out_of_order", "ranking");', to: "" },
	{ name: "a memo citing an old treasury review is filed", file: C, from: 'if (m.review !== (memo.review?.event ?? null)) throw new Refusal<CapitalReason>("stale_review", "review");', to: "" },
	{ name: "options past free cash are not marked", file: C, from: "if (committed + r.commitment > room.free_cash_cents)", to: "if (false)" },
	{ name: "a second import of a memo files it again", file: R, from: "if (w) {", to: "if (false) {" },
	{ name: "a memo with no buyer is imported", file: M, from: '\t["buyer", "text"],\n', to: "" },
	{ name: "a memo's typed rates are not checked", file: M, from: 'if (percent(r.falsePass) !== m.test.false_pass) return { ok: false, reason: "rate_mismatch", field: "test.false_pass" };', to: "" },
	{ name: "an idea with a 'no' operability line stays in Screen", file: M, from: 'const no = OPERABILITY.find((l) => m.operability[l].answer === "no");', to: "const no = undefined;" },
	{ name: "the work-in-progress limits are not checked", file: R, from: "if (r.rows[0].n >= policy.loop.wip[stage])", to: "if (false)" },
	{ name: "the owner's minutes are not checked", file: R, from: "if (m.owner_minutes_per_month > policy.loop.owner_minutes_per_idea_per_month)", to: "if (false)" },
	{ name: "any role may act", file: R, from: "if (!titles.includes(r.rows[0]?.name))", to: "if (false)" },
	{ name: "the port's Poisson tail starts at one sale", file: "control/research/power.ts", from: "for (let i = 0; i < k; i++) {", to: "for (let i = 1; i < k; i++) {" },
	{ name: "a registration may name its business", file: R, from: '\tidea: (v) => parseId("idea", v).ok,\n', to: '\tidea: (v) => parseId("idea", v).ok,\n\tbusiness: (v) => parseId("business", v).ok,\n' },
	{ name: "each registration opens another research business", file: R, from: "if (r.rows[0]) return r.rows[0].id;", to: "" },
	{ name: "an entity may hold two research businesses", file: SQL, from: "create unique index business_one_research on business (entity) where research;", to: "" },
	{ name: "the research business may leave incubating", file: SQL, from: "alter table business add constraint business_research_not_venture check (not research or state = 'incubating');", to: "" },
	{ name: "the capital memo lists the research business as a venture", file: C, from: "where b.entity = $1 and not b.research group by", to: "where b.entity = $1 group by" },
	{ name: "the research business may be a capital option", file: C, from: "where entity = $1 and not research and id = any", to: "where entity = $1 and id = any" },
	{ name: "the port sums the tail from exp(-mean), which underflows", file: P, from: "function poissonBelow(k: number, mean: number): number {\n", to: FROM_EXP },
	{ name: "the spec script sums the tail from exp(-mean), which underflows", file: "../spec/research/power.ts", from: "function poissonBelow(k: number, mean: number): number {\n", to: FROM_EXP },
	{ name: "a pass rule past 10,000 sales is registered", file: R, from: 'if ((r.pass_at_least as number) > MAX_SALES) return { ok: false, reason: "design_out_of_range", field: "pass_at_least" };', to: "" },
	{ name: "a spend that expects more than 10,000 sales is registered", file: T, from: 'if (expectedSales(testDesign(m.test)) > MAX_SALES) throw new Refusal("design_out_of_range", "test.spend_ceiling_cents");', to: "" },
	{
		name: "a memo past the largest design is imported",
		file: M,
		from: 'if (design.pass_at_least > MAX_SALES) return { ok: false, reason: "design_out_of_range", field: "test.pass_at_least" };',
		to: "",
		also: { from: 'if (expectedSales(design) > MAX_SALES) return { ok: false, reason: "design_out_of_range", field: "test.spend_ceiling_cents" };', to: "" },
	},
	{ name: "a registration uses the facts it read before the lock without reading them again", file: R, from: 'if (!isDeepStrictEqual(idea.facts, facts)) throw new Refusal("memo_changed", g.idea);', to: "" },
	{ name: "V2 registration ignores the Test limit", file: R, from: 'if (idea.stage === "simulate") await room(c, ctx.entity, "test", policy);', to: "" },
	{ name: "a capital memo may name a subject twice", file: C, from: 'if (seen.has(o.value.subject)) return { ok: false, reason: "invalid_option", field: `options[${i}].subject` };', to: "" },
	{ name: "a CRLF memo is read as it is", file: M, from: "body.split(/\\r\\n?|\\n/)", to: 'body.split("\\n")' },
	{ name: "a memo block inside another fence is read", file: M, from: "} else open.lines?.push(line);", to: '} else if (line === "```research-memo") open = { fence: "```", lines: [] };\n\t\telse open.lines?.push(line);' },
	{ name: "the first of two memo blocks is read", file: M, from: 'if (second !== undefined) return { reason: "two_memo_blocks" };', to: "" },
	{ name: "a memo block over 64 kB is read", file: M, from: "Buffer.byteLength(json) > MAX_BLOCK_BYTES", to: "false" },
	{ name: "a bare treasury experiment id is refused as already registered", file: R, from: 'if (was.bare) throw new Refusal("experiment_id_taken", g.experiment);', to: "" },
	{ name: "a capital option may be an idea outside Pitch", file: C, from: 'if (k.stage !== null && k.stage !== "pitch") throw new Refusal<CapitalReason>("not_in_pitch", o.subject);', to: "" },
	{
		name: "the CEO's memo is drafted before the filing transaction takes the chain heads",
		file: C,
		from: "const memo = await draftOn(c, ctx.entity, policy, options.value, at);",
		to: "const memo = early;",
		also: {
			from: '\treturn tx(pool, async (c) => {\n\t\tawait actingAs(c, ctx, ["ceo"]);',
			to: '\tconst drafted = await draftCapitalMemo(pool, ctx.entity, policy, m.options, at);\n\tif (!drafted.ok) return drafted;\n\tconst early = drafted.value;\n\treturn tx(pool, async (c) => {\n\t\tawait actingAs(c, ctx, ["ceo"]);',
		},
	},
	{ name: "L164: Test's limit counts each test an idea registered", file: R, from: "test: \"select count(*)::int as n from idea where entity = $1 and stage = 'test'\",", to: "test: \"select count(*)::int as n from experiment x join idea i on i.id = x.idea where i.entity = $1 and i.stage = 'test'\"," },
	{ name: "L164: a test that replaces another needs a place of its own", file: R, from: "if (idea.stage === \"simulate\") await room(c, ctx.entity, \"test\", policy);", to: "await room(c, ctx.entity, \"test\", policy);" },
	{ name: "a move may name Test, or any key", file: R, from: 'if (!MOVABLE.includes(r.to)) return { ok: false, reason: "invalid_field", field: "to" };', to: "" },
	// The first verification's plants, V1 to V14. V2 is above.
	{ name: "V1 research transactions skip lock_chain_heads", file: R, from: '\t\t\tawait c.query("select lock_chain_heads()");\n', to: "" },
	{ name: "V3 the memo cites the oldest treasury review", file: C, from: "type = 'treasury.reviewed' order by seq desc limit 1", to: "type = 'treasury.reviewed' order by seq asc limit 1" },
	{ name: "V4 contribution reads every account", file: C, from: "p.account between '4000' and '5400'", to: "p.account between '1000' and '9999'" },
	{ name: "V5 live pilots count every venture", file: C, from: "ventures.rows.filter((v) => v.pilot).length", to: "ventures.rows.length" },
	{ name: "V6 the live-pilot flag applies to expansions", file: C, from: 'if (r.subject.startsWith("idea_") && pilots <= 0)', to: "if (pilots <= 0)" },
	{ name: "V7 an archived import needs room in Screen", file: R, from: 'if (!archived) await room(c, ctx.entity, "screen", policy);', to: 'await room(c, ctx.entity, "screen", policy);' },
	{ name: "V8 a registration may be half-written", file: SQL, from: "num_nulls(idea, registration, false_fail_bps, false_pass_bps, registered_by, registered_at) in (0, 6)", to: "true" },
	{ name: "V9 control may rewrite an idea's facts", file: "db/grants.sql", from: "grant select, insert, update (stage, archived_reason, owner_minutes_override, business) on table idea to office_control;", to: "grant select, insert, update on table idea to office_control;" },
	{ name: "V10 owner minutes at the limit are refused", file: R, from: "m.owner_minutes_per_month > policy.loop.owner_minutes_per_idea_per_month", to: "m.owner_minutes_per_month >= policy.loop.owner_minutes_per_idea_per_month" },
	{ name: "V11 a rate of exactly the limit is refused", file: R, from: "if (rates.false_pass_bps > policy.experiments.max_false_pass_bps)", to: "if (rates.false_pass_bps >= policy.experiments.max_false_pass_bps)" },
	{ name: "V12 rates round down", file: P, from: "Math.ceil(x * 10_000 - 1e-9)", to: "Math.floor(x * 10_000)" },
	{ name: "V13 Model's limit is not checked", file: R, from: '{ from: ["screen"], wip: "model", guard: leavesScreen },', to: '{ from: ["screen"], wip: null, guard: leavesScreen },' },
	{ name: "V14 the research lead may file the capital memo", file: C, from: 'await actingAs(c, ctx, ["ceo"]);', to: 'await actingAs(c, ctx, ["ceo", "research_lead"]);' },
	// The fixes after the re-verification, one plant per rule.
	{ name: "a memo file over 256 kB is scanned", file: M, from: FILE_CAP, to: "" },
	{ name: "the memo file limit counts characters, not bytes", file: M, from: "markdown.length > MAX_FILE_BYTES || Buffer.byteLength(markdown) > MAX_FILE_BYTES", to: "markdown.length > MAX_FILE_BYTES" },
	{ name: "the memo file limit is checked after the scan", file: M, from: FILE_CAP, to: "", also: { from: "\tconst [json, second] = blocks;\n", to: `${FILE_CAP}\tconst [json, second] = blocks;\n` } },
	{ name: "a capital memo takes more than 100 options", file: C, from: "!Array.isArray(raw) || raw.length > MAX_OPTIONS", to: "!Array.isArray(raw)" },
	{ name: "capital options that are not an array throw", file: C, from: "!Array.isArray(raw) || raw.length > MAX_OPTIONS", to: "raw.length > MAX_OPTIONS" },
	{ name: "a ranking that is not an array of strings throws", file: C, from: '\tif (!Array.isArray(m.ranking) || m.ranking.length > options.value.length + 1 || !m.ranking.every((s) => typeof s === "string")) return { ok: false, reason: "invalid_option", field: "ranking" };\n', to: "" },
	{ name: "a capital option may be a venture that is not operating", file: C, from: '\t\tif (k.state !== null && k.state !== "operating") throw new Refusal<CapitalReason>("not_current", o.subject);\n', to: "" },
	{ name: "a capital option may expand any live venture, as before the operating-only rule", file: C, from: 'k.state !== "operating")', to: '!["incubating", "operating", "watch", "turnaround"].includes(k.state))' },
	{ name: "a capital option may expand a venture in watch", file: C, from: 'k.state !== "operating")', to: 'k.state !== "operating" && k.state !== "watch")' },
	{ name: "a capital option may expand only a winding-down venture", file: C, from: 'k.state !== "operating")', to: 'k.state !== "winding_down")' },
	// The raw-HTML refusal, one plant per HTML block start condition: `(?!)` makes a row match nothing. These replace
	// the four HTML comment plants, whose code the refusal removed.
	{ name: "raw HTML type 1 (script, pre, style, textarea) is read", file: M, from: "/^<(?:script|pre|textarea|style)", to: "/^(?!)<(?:script|pre|textarea|style)" },
	{ name: "raw HTML type 2 (a comment) is read", file: M, from: "/^<!--/", to: "/^(?!)<!--/" },
	{ name: "raw HTML type 3 (a processing instruction) is read", file: M, from: "/^<\\?/", to: "/^(?!)<\\?/" },
	{ name: "raw HTML type 4 (a declaration) is read", file: M, from: "/^<![A-Za-z]/", to: "/^(?!)<![A-Za-z]/" },
	{ name: "raw HTML type 5 (CDATA) is read", file: M, from: "/^<!\\[CDATA\\[/", to: "/^(?!)<!\\[CDATA\\[/" },
	{ name: "raw HTML type 6 (a block tag) is read", file: M, from: "/^<\\/?(?:address", to: "/^(?!)<\\/?(?:address" },
	{ name: "raw HTML type 7 (any complete tag alone on its line) is read", file: M, from: "new RegExp(`^(?:<[A-Za-z]", to: "new RegExp(`^(?!)(?:<[A-Za-z]" },
	{ name: "raw HTML inside an example fence is read", file: M, from: "if (!open?.lines && opensHtml(line))", to: "if (!open && opensHtml(line))" },
	{ name: "a CR alone is not a line end", file: M, from: "body.split(/\\r\\n?|\\n/)", to: "body.split(/\\r\\n|\\n/)" },
	// The re-verification's plants, R1 to R14.
	{ name: "R1 a fence closes on the other fence character", file: M, from: "close[0] === open.fence[0] && close.length", to: "close.length" },
	{ name: "R2 a fence closes on a shorter fence", file: M, from: "&& close.length >= open.fence.length) {", to: "&& close.length >= 3) {" },
	{ name: "R3 a backtick fence may carry backticks in its info string", file: M, from: '(fence[2]!.startsWith("`") && fence[3]!.includes("`"))', to: "false" },
	{ name: "R4 the 64 kB cap counts characters, not bytes", file: M, from: "Buffer.byteLength(json) > MAX_BLOCK_BYTES", to: "json.length > MAX_BLOCK_BYTES" },
	{ name: "R5 a pass rule of exactly 10,000 sales is refused", file: R, from: "(r.pass_at_least as number) > MAX_SALES", to: "(r.pass_at_least as number) >= MAX_SALES" },
	{ name: "R6 a move may lock another entity's idea", file: R, from: "from idea where id = $1 and entity = $2 for update\", [id, entity]", to: "from idea where id = $1 for update\", [id]" },
	{ name: "R7 a memo source may leave research/", file: R, from: "const SOURCE = /^research\\/[A-Za-z0-9][A-Za-z0-9._-]*\\.md$/;", to: "const SOURCE = /^research\\/.+\\.md$/;" },
	{ name: "R8 Test's limit counts every entity's ideas", file: R, from: "from idea where entity = $1 and stage = 'test'", to: "from idea where $1::text is not null and stage = 'test'" },
	{ name: "R9 rates round to the nearest point, understating by up to half", file: P, from: "Math.ceil(x * 10_000 - 1e-9)", to: "Math.round(x * 10_000)" },
	{
		name: "R10 a blank archive reason is accepted",
		file: R,
		from: '\tif (r.reason != null && !text(r.reason)) return { ok: false, reason: "invalid_field", field: "reason" };\n',
		to: "",
		also: { from: "cut(r.reason.trim(), 500)", to: "cut(r.reason, 500)" },
	},
	{ name: "R11 filing the capital memo archives no forecast", file: C, from: 'for (const o of memo.options) await archive(c, ctx, o.subject, "capital", { ...o, expected_cents: cents(expected(o)) }, at);', to: "" },
	{ name: "R12 the CEO may import a memo", file: R, from: 'await actingAs(c, ctx, ["research_lead", "owner"]);', to: 'await actingAs(c, ctx, ["research_lead", "owner", "ceo"]);' },
	{ name: "R13 the draft is neither read only nor one snapshot", file: R, from: '"begin isolation level repeatable read read only"', to: '"begin"' },
	{
		name: "R13 read-only half: the draft may write",
		file: R,
		from: '"begin isolation level repeatable read read only"',
		to: '"begin isolation level repeatable read"',
		equivalent: "the draft only reads, so a read-write snapshot returns the same memo",
	},
	{ name: "R14 the memo parser checks only its false-pass rate", file: M, from: 'if (percent(r.falseFail) !== m.test.false_fail) return { ok: false, reason: "rate_mismatch", field: "test.false_fail" };', to: "" },
	// The second re-verification's plants, rv2-1 to rv2-12, re-anchored where the code moved, and the fixes after it.
	{ name: "reasons are cut by UTF-16 unit", file: M, from: 'Array.from(s.slice(0, 2 * n)).slice(0, n).join("")', to: "s.slice(0, n)" },
	{ name: "a cut keeps only the code points of its first n units", file: M, from: "s.slice(0, 2 * n)", to: "s.slice(0, n)" },
	{ name: "rv2-6 an archive reason is not cut at 500", file: R, from: "cut(r.reason.trim(), 500)", to: "r.reason.trim()" },
	{ name: "rv2-7 an import's archived reason is not cut at 500", file: M, from: "return why === null ? null : cut(why, 500);", to: "return why;" },
	{ name: "an option may hold an unknown key", file: C, from: "\tif (extra !== undefined) return bad(extra);\n", to: "" },
	{ name: "an option's cases may hold an unknown case", file: C, from: "\tif (extraCase !== undefined) return bad(`cases.${extraCase}`);\n", to: "" },
	{ name: "a case may hold an unknown field", file: C, from: "return extra === undefined ? { cash_cents", to: "return true ? { cash_cents" },
	{ name: "an option's research costs may hold an unknown field", file: C, from: "\tif (extraCost !== undefined) return bad(`research.${extraCost}`);\n", to: "" },
	{
		name: "an option is returned as given, not rebuilt",
		file: C,
		from: "if (r === undefined) return { ok: true, value: option };",
		to: "if (r === undefined) return { ok: true, value: raw as Option };",
		also: { from: "return { ok: true, value: { ...option, research: { test_cost_cents: r.test_cost_cents, prevented_commitment_cents: r.prevented_commitment_cents } } };", to: "return { ok: true, value: raw as Option };" },
		equivalent: "every key of the option is checked at every level, so the given option and the rebuilt one hold the same fields",
	},
	// rv2-2 and rv2-3 planted bugs in the HTML comment scan, which the raw-HTML refusal removed: any line that opens a
	// comment refuses the file, so where a comment ends no longer matters.
	{ name: "rv2-1 a line indented four spaces may open an HTML block", file: M, from: "/^ {0,3}</.test(line)", to: "/^ {0,4}</.test(line)" },
	{ name: "rv2-4 a fence indented four spaces opens a fence", file: M, from: "const fence = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);", to: "const fence = /^( {0,4})(`{3,}|~{3,})(.*)$/.exec(line);" },
	{ name: "rv2-5 only a closer of the same length closes a fence", file: M, from: "close.length >= open.fence.length", to: "close.length === open.fence.length" },
	{ name: "rv2-8 memo text may run to 20,000 characters", file: M, from: "v.length <= 2000", to: "v.length <= 20000" },
	{ name: "rv2-9 options of equal ratio rank in reverse subject order", file: C, from: "return a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0;", to: "return a.subject < b.subject ? 1 : a.subject > b.subject ? -1 : 0;" },
	{ name: "rv2-10 the file cap counts only bytes, with no UTF-16 shortcut", file: M, from: "markdown.length > MAX_FILE_BYTES || Buffer.byteLength", to: "Buffer.byteLength" },
	{ name: "rv2-11 the review's age rounds instead of floors", file: C, from: "age_hours: Math.floor(", to: "age_hours: Math.round(" },
	{ name: "rv2-12 a null archive reason is refused as invalid_field", file: R, from: "if (r.reason != null && !text(r.reason))", to: "if (r.reason !== undefined && !text(r.reason))" },
	{ name: "memo text may hold a NUL or a lone surrogate", file: M, from: "v.length <= 2000 && clean(v);", to: "v.length <= 2000;" },
	{ name: "a NUL is clean", file: M, from: "!/\\0|[\\uD800", to: "!/[\\uD800" },
	{ name: "a lone high surrogate is clean", file: M, from: "[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|", to: "" },
	{ name: "a lone low surrogate is clean", file: M, from: "|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/", to: "/" },
	{ name: "a memo block is not checked for jsonb", file: M, from: '\tif (!storable(raw)) return { ok: false, reason: "not_json", field: null };\n', to: "" },
	{ name: "a memo block may nest 33 levels", file: M, from: "depth <= 32 &&", to: "depth <= 33 &&" },
	{ name: "a memo block may nest only 31 levels", file: M, from: "depth <= 32 &&", to: "depth <= 31 &&" },
	{ name: "a memo block's depth is not limited", file: M, from: "depth <= 32 &&", to: "" },
	{ name: "a memo block's other strings are not checked", file: M, from: '"string" ? clean(v) :', to: '"string" ? true :' },
	{ name: "a memo block's keys are not checked", file: M, from: "clean(k) && storable", to: "storable" },
	{ name: "a memo source of any type is tried against the pattern", file: R, from: 'typeof m.source !== "string" || ', to: "" },
	{ name: "a memo source may run past 200 characters", file: R, from: "m.source.length > 200 ||", to: "" },
	{ name: "a memo source of 200 characters is refused", file: R, from: "m.source.length > 200 ||", to: "m.source.length >= 200 ||" },
	{ name: "memo Markdown of any type is parsed", file: R, from: '\tif (typeof m.markdown !== "string") return { ok: false, reason: "invalid_field", field: "markdown" };\n', to: "" },
	{ name: "an archive reason may hold a NUL or a lone surrogate", file: R, from: "if (r.reason != null && !text(r.reason))", to: 'if (r.reason != null && (typeof r.reason !== "string" || !r.reason.trim() || r.reason.length > 2000))' },
	{ name: "a ranking of any length goes into the filing", file: C, from: "m.ranking.length > options.value.length + 1 || ", to: "" },
	{ name: "the ranking is compared as one joined string", file: C, from: "m.ranking.length !== memo.ranking.length || memo.ranking.some((r, i) => r.subject !== m.ranking[i])", to: "m.ranking.join() !== memo.ranking.map((r) => r.subject).join()" },
	{
		name: "the ranking's length is not compared",
		file: C,
		from: "m.ranking.length !== memo.ranking.length || memo.ranking.some(",
		to: "memo.ranking.some(",
		equivalent: "options are one per subject, so the draft ranks options + 1 subjects, the most a ranking may hold before the transaction; a shorter one differs at its first missing subject",
	},
	{ name: "a list item's end does not end an indented fence", file: M, from: '\t\tif (/[^ \\t]/.test(line) && line.search(/[^ ]/) < open.indent) return { reason: "ambiguous_fence" };\n', to: "" },
	{ name: "a line of a no-break space is blank inside an indented fence", file: M, from: "if (/[^ \\t]/.test(line) &&", to: 'if (line.trim() !== "" &&' },
	{ name: "a blank line inside an indented fence refuses the file", file: M, from: "/[^ \\t]/.test(line) && line.search", to: "line.search" },
	{ name: "a line indented as far as its fence refuses the file", file: M, from: "line.search(/[^ ]/) < open.indent", to: "line.search(/[^ ]/) <= open.indent" },
	{ name: "a memo block left open at the end of the file is not counted", file: M, from: '\tif (open?.lines) blocks.push(open.lines.join("\\n"));\n', to: "" },
	{ name: "only a line of exactly ```research-memo opens the memo", file: M, from: 'const memo = tag === "research-memo";', to: 'const memo = line === "```research-memo";' },
	{ name: "a tag that starts with research-memo opens the memo", file: M, from: 'const memo = tag === "research-memo";', to: 'const memo = tag.startsWith("research-memo");' },
	{ name: "an info string's first word ends only at a space or a tab", file: M, from: "const tag = fence[3]!.trim().split(/\\s+/)[0]!;", to: "const tag = fence[3]!.trim().split(/[ \\t]+/)[0]!;" },
	{ name: "a memo opener may be indented", file: M, from: " || (memo && indent > 0)", to: "" },
	{ name: "a tag's escapes and character references are read as written", file: M, from: "/[\\\\&]/.test(tag) || ", to: "" },
	{ name: "a leading byte order mark is kept", file: M, from: 'const body = markdown.startsWith("\\u{FEFF}") ? markdown.slice(1) : markdown;', to: "const body = markdown;" },
	{ name: "a fence right after a leading byte order mark opens", file: M, from: '\tif (body !== markdown && /^ {0,3}(?:```|~~~)/.test(body)) return { reason: "ambiguous_fence" };\n', to: "" },
	{ name: "an option that is not an object is named with a trailing dot", file: C, from: "options[${i}]${field && `.${field}`}", to: "options[${i}].${field}" },
	{ name: "a memo block may hold a number past a double's range", file: M, from: 'typeof v === "number" ? Number.isFinite(v) : ', to: "" },
	{ name: "an archive reason may run past 2,000 characters", file: R, from: "if (r.reason != null && !text(r.reason))", to: 'if (r.reason != null && !text(typeof r.reason === "string" ? r.reason.slice(0, 2000) : r.reason))' },
	{ name: "rv3-1 type 7 need not be alone on its line", file: M, from: ">)\\\\s*$`)", to: ">)`)" },
	{ name: "rv3-2 type 1 needs a space or > after the tag name", file: M, from: "(?:\\s|>|$)/i", to: "(?:\\s|>)/i" },
	{ name: "rv3-3 type 6 needs a space or > after the tag name", file: M, from: "(?:\\s|\\/?>|$)/i", to: "(?:\\s|\\/?>)/i" },
	{ name: "rv3-4 memo text may be blank", file: M, from: 'typeof v === "string" && v.trim() !== "" && v.length', to: 'typeof v === "string" && v.length' },
	{ name: "rv3-5 a case may have a negative probability", file: C, from: "!int(c.probability_bps, 0)", to: "!int(c.probability_bps, Number.MIN_SAFE_INTEGER)" },
	{ name: "rv3-6 a ranking one longer than the options and holding cash passes the early check", file: C, from: "m.ranking.length > options.value.length + 1 ||", to: "m.ranking.length > options.value.length + 2 ||" },
	{ name: "rv3-7 case probabilities may sum below 100%", file: C, from: '!== 10_000) return bad("cases");', to: '> 10_000) return bad("cases");' },
	{ name: "rv3-8 the archived capital forecast has no expected cash", file: C, from: "{ ...o, expected_cents: cents(expected(o)) }", to: "{ ...o }" },
	// PR-15c, the research team: one plant per rule of G-40's research stages, G-64, G-65, G-66 and the Simulate rule.
	{ name: "G-64 the database takes a pattern card without its data item", file: RT, from: "\n\t\tand jsonb_typeof(card #> '{not_copied,data}') = 'string' and card #>> '{not_copied,data}' ~ '\\S',", to: "," },
	{ name: "G-64 the schema takes a pattern card without its data item", file: "../task-types/research/pattern_card.json", from: '"required": ["names", "trademarks", "logos", "text", "images", "designs", "data"]', to: '"required": ["names", "trademarks", "logos", "text", "images", "designs"]' },
	{ name: "G-64 filing a pattern card opens no compliance case", file: T, from: '\t\tawait openCase(c, { ...ctx, tz: "UTC" }, await researchBusiness(c, ctx), review, at);\n', to: "" },
	{ name: "G-64 an open case counts as a review", file: R, from: " and k.state = 'decided'", to: "" },
	{ name: "G-64 a blocked case counts as a review", file: R, from: "order by d.seq desc limit 1) <> 'block'", to: "order by d.seq desc limit 1) is not null" },
	{ name: "G-64 a card merged past Screen is never reviewed", file: R, from: 'forward && idea.stage !== "source" ? await', to: 'forward && idea.stage === "screen" ? await' },
	{ name: "G-64 a move drops the review's conditions", file: R, from: ", ...(conditions.length ? { conditions } : {}) });", to: " });" },
	{ name: "G-64 a second registration in Test skips the review", file: R, from: '\t\tif (idea.stage === "test") await patternCardsReviewed(c, idea.id);\n', to: "" },
	{ name: "G-65 a rerun gets a fresh seed", file: T, from: "rerun_of: of.id, seed: of.seed,", to: "rerun_of: of.id, seed: String(seedOf())," },
	{ name: "G-65 a sensitivity run gets a fresh seed", file: T, from: "rerun_of: null, seed: base.seed,", to: "rerun_of: null, seed: String(seedOf())," },
	{ name: "G-65 a base run's CPU cap is not the policy's", file: T, from: "cpu_seconds_max: sim.cpu_seconds_max, holdbacks };", to: "cpu_seconds_max: sim.cpu_seconds_max + 1, holdbacks };" },
	{ name: "G-65 a model record takes a second base run", file: T, from: '\t\t\tif (live) throw new Refusal("base_run_exists", live.id);\n', to: "" },
	{ name: "G-65 a failed base run blocks its retry", file: T, from: "and ${BASE_RUN} and state <> 'failed'`", to: "and ${BASE_RUN}`" },
	{ name: "G-65 the database takes a second base run", file: RT, from: "create unique index simulation_run_one_base on simulation_run (model) where", to: "create index simulation_run_one_base on simulation_run (model) where" },
	{ name: "G-65 a report takes a rerun with another result", file: T, from: " || !isDeepStrictEqual(rerun.result, base.result)", to: "" },
	{ name: "G-65 a report takes a rerun under another code version", file: T, from: " || rerun.code_version !== base.code_version", to: "" },
	{ name: "G-65 a report takes a rerun on another seed", file: T, from: "rerun.seed !== base.seed || ", to: "" },
	{ name: "G-65 a report takes a run that has not succeeded", file: T, from: '\tif (r.state !== "succeeded") throw new Refusal("run_not_succeeded", r.id);\n', to: "" },
	{ name: "G-65 a finished run may change", file: RT, from: "\tif old.state <> 'submitted' then", to: "\tif false then" },
	{ name: "G-66 an idea's author may advance it", file: R, from: "\tif (forward) await notAuthor(c, ctx, idea.id);\n", to: "" },
	{ name: "G-66 an idea's author may register its test", file: R, from: "\t\tawait notAuthor(c, ctx, idea.id);\n", to: "" },
	{ name: "G-66 a merged card's filer may advance the idea", file: R, from: '"select from idea_card where idea = $1 and author = $2"', to: '"select from idea_card where idea = $1 and author = $2 and not merged"' },
	{ name: "G-66 an idea's author may not archive it", file: R, from: "if (forward) await notAuthor", to: "if (true) await notAuthor" },
	{ name: "G-66 the Research lead may file an idea card", file: T, from: "if (!r.rows[0].hired) throw", to: 'if (!r.rows[0].hired && taskType !== "research.idea_card") throw' },
	{ name: "Simulate a report that failed the rule registers", file: R, from: '\tif (!passes) throw new Refusal("simulate_rule_failed", idea.id);\n', to: "" },
	{ name: "Simulate an expected loss over the cap passes", file: T, from: "passes: expected_loss_cents <= lossCapCents && signal_chance_bps >= minSignalBps", to: "passes: signal_chance_bps >= minSignalBps" },
	{ name: "Simulate a signal chance under the minimum passes", file: T, from: "passes: expected_loss_cents <= lossCapCents && signal_chance_bps >= minSignalBps", to: "passes: expected_loss_cents <= lossCapCents" },
	{ name: "Simulate the expected loss rounds down", file: T, from: "Math.ceil(-result.expected_loss * 100 - 1e-9)", to: "Math.floor(-result.expected_loss * 100)" },
	{ name: "Simulate the signal minimum is a literal 40%, not the policy's", file: T, from: "policy.research_team.simulation.min_signal_chance_bps);", to: "4_000);" },
	{ name: "Simulate the loss cap is not the test's spend ceiling", file: T, from: "test.spend_ceiling_cents, policy.research_team", to: "test.spend_ceiling_cents * 100, policy.research_team" },
	{ name: "Simulate the report stores the error rates swapped", file: T, from: "rates.false_fail_bps, rates.false_pass_bps, at]", to: "rates.false_pass_bps, rates.false_fail_bps, at]" },
	{ name: "Simulate a registration may change the record's test", file: R, from: '\tif (changed) return { ok: false, reason: "test_changed", field: changed };\n', to: "" },
	{ name: "Simulate a registration's own pass rule is registered", file: R, from: "\t\tpass_at_least: test.pass_at_least,\n", to: "\t\tpass_at_least: given.pass_at_least ?? test.pass_at_least,\n", also: { from: '\tif (changed) return { ok: false, reason: "test_changed", field: changed };\n', to: "" } },
	{ name: "Simulate the database does not hold a report to the rule", file: RT, from: "\tcheck (passes = (expected_loss_cents <= loss_cap_cents and signal_chance_bps >= min_signal_chance_bps))", to: "\tcheck (true)" },
	{ name: "Simulate a simulated record goes back into Simulate", file: R, from: '\tif (m.passes !== null) throw new Refusal("model_already_simulated", m.id);\n', to: "" },
	{ name: "Simulate an idea goes back to Model with no report", file: R, from: '{ from: ["simulate"], wip: "model", guard: reported }', to: '{ from: ["simulate"], wip: "model", guard: none }' },
	{ name: "Simulate a record with no simulation code enters Simulate", file: R, from: '\tif (m.record.shape !== "subscription") throw new Refusal("no_simulation_code", m.record.shape);\n', to: "" },
	{ name: "G-40 an open operability line leaves Screen", file: R, from: 'if (answer !== "yes")', to: 'if (answer === "no")' },
	{ name: "G-40 an excluded category leaves Screen", file: R, from: '\tif (pack.launch_constraints.excluded_category !== "none") throw new Refusal("excluded_category", pack.launch_constraints.excluded_category);\n', to: "" },
	{ name: "G-40 the first evidence pack decides, not the latest", file: R, from: "order by e.seq desc limit 1\", [idea]", to: "order by e.seq asc limit 1\", [idea]" },
	{ name: "G-40 the CEO's override is ignored", file: R, from: "\tif (override) return;\n", to: "" },
	{
		name: "G-40 the Research lead may override the owner's minutes",
		file: T,
		from: 'await actingAs(c, ctx, ["ceo"]);\n\t\tconst idea = await lockIdea(c, ctx.entity, r.idea);\n\t\tif (idea.stage !== "screen") throw',
		to: 'await actingAs(c, ctx, ["ceo", "research_lead"]);\n\t\tconst idea = await lockIdea(c, ctx.entity, r.idea);\n\t\tif (idea.stage !== "screen") throw',
	},
	{ name: "G-40 Pitch needs no approved test", file: R, from: 'pitch: [{ from: ["test"], wip: null, guard: approved }]', to: 'pitch: [{ from: ["test"], wip: null, guard: none }]' },
	{ name: "G-40 any paid order passes a grade", file: T, from: "const passed = r.paid_orders >= x.registration.pass_at_least;", to: "const passed = r.paid_orders > 0;" },
	{ name: "G-40 an experiment is graded twice", file: T, from: '\t\tif (x.graded_by) throw new Refusal("already_graded", g.experiment);\n', to: "" },
	{ name: "G-40 a grade may change in the database", file: RT, from: "when (old.graded_by is not null and", to: "when (false and" },
	{ name: "G-40 a filer need not be hired for the task type", file: T, from: " and $3 = any(task_types)", to: "" },
	{ name: "G-40 a retired worker may file", file: T, from: " and state = 'active'", to: "" },
	{ name: "duplicates are not merged", file: T, from: "const live = (await c.query(\"select id from idea where entity = $1 and card_key = $2 and stage <> 'archived' for update\", [ctx.entity, key])).rows[0];", to: "const live = undefined;" },
	{ name: "duplicates compare case by case", file: T, from: 's.normalize("NFKC").toLowerCase()', to: 's.normalize("NFKC")' },
	{ name: "duplicates merge into an archived idea", file: T, from: " and stage <> 'archived' for update", to: " for update" },
	{ name: "a model record need not name the one it replaces", file: T, from: "\t\t\tif ((m.replaces ?? null) !== (latest?.id ?? null))", to: "\t\t\tif (false)" },
	{ name: "a month may expect more than 700 sales", file: T, from: "/ m.simulation.cac_cents.low > MAX_MONTHLY_SALES)", to: "/ m.simulation.cac_cents.low > MAX_MONTHLY_SALES + 100)" },
	{ name: "Simulate takes a record that simulates more spend than its test's ceiling", file: T, from: "m.simulation.monthly_spend_cents > m.test.spend_ceiling_cents)", to: "m.simulation.monthly_spend_cents > 2 * m.test.spend_ceiling_cents)" },
	{ name: "Simulate takes a record that simulates past its test's window", file: T, from: "m.simulation.months * MONTH_DAYS > m.test.window_days)", to: "(m.simulation.months - 1) * MONTH_DAYS > m.test.window_days)" },
	{ name: "a test that expects exactly 10,000 sales is refused", file: T, from: "expectedSales(testDesign(m.test)) > MAX_SALES)", to: "expectedSales(testDesign(m.test)) >= MAX_SALES)" },
	{
		name: "a registration's own hypothesis and refund policy replace the test's",
		file: R,
		from: "const changed = FROM_TEST.find((k) => given[k] !== undefined && given[k] !== test[k]);",
		to: 'const changed = FROM_TEST.find((k) => k !== "hypothesis" && k !== "refund_policy" && given[k] !== undefined && given[k] !== test[k]);',
		also: { from: "\t\trefund_policy: test.refund_policy,\n\t};", to: "\t\trefund_policy: test.refund_policy,\n\t\t...given,\n\t};" },
	},
	// G-40's last guards (incubate.ts): the pitch, its challenge, the funding decision and the move into Incubate.
	{ name: "incubate: anyone files a pitch", file: I, from: '\t\tawait actingAs(c, ctx, ["research_lead"]);\n\t\tawait inPitch(c, ctx, p.idea);', to: "\t\tawait inPitch(c, ctx, p.idea);" },
	{ name: "incubate: anyone signs a funding decision", file: I, from: '\t\tawait actingAs(c, ctx, ["ceo"]);\n\t\tconst idea = await inPitch(c, ctx, f.idea);', to: "\t\tconst idea = await inPitch(c, ctx, f.idea);" },
	{ name: "incubate: a decision cites any memo", file: I, from: 'if (memo?.id !== f.memo) throw refuse("stale_memo", "memo");', to: "" },
	{ name: "incubate: an idea the memo does not rank is decided", file: I, from: 'if (!option) throw refuse("not_in_memo", idea.id);', to: "" },
	{ name: "incubate: the stack's share may exceed the tranche", file: I, from: 'if (stack > tranche) throw refuse("stack_over_tranche", "stack_budget_cents");', to: "" },
	{ name: "incubate: a material fund needs no challenge", file: I, from: 'if (why) throw refuse(why, "challenger");', to: "" },
	{ name: "incubate: materiality ignores the tranche", file: I, from: "fundingIsMaterial(tranche, state.limitBasis, policy.challenge)", to: "fundingIsMaterial(0, state.limitBasis, policy.challenge)" },
	{ name: "incubate: a tranche at exactly the threshold is material", file: "core/authority/challenge.ts", from: "amount_cents * 10_000 > limit_basis_cents", to: "amount_cents * 10_000 >= limit_basis_cents" },
	{ name: "incubate: any role files a challenge", file: I, from: '\t\tawait actingAs(c, ctx, ["independent_reviewer"]);\n', to: "" },
	{ name: "incubate: a challenge of a superseded pitch counts", file: I, from: '"select * from funding_challenge where pitch = $1 and challenger = $2"', to: '"select * from funding_challenge where pitch <= $1 and challenger = $2"' },
	{ name: "incubate: a decline leaves the idea in Pitch", file: I, from: 'if (f.outcome === "decline") {', to: "if (false) {" },
	{ name: "incubate: a review by any title", file: I, from: 'await actingAs(c, ctx, ["compliance", "controller"]);', to: 'await actingAs(c, ctx, ["compliance", "controller", "research_lead"]);' },
	{ name: "incubate: a digital pitch's plan is reviewed", file: I, from: 'if (pitch.offer_kind !== "physical") throw refuse("not_physical", pitch.id);', to: "" },
	{ name: "incubate: no funding decision is needed", file: I, from: 'if (!decision) throw refuse("no_funding_decision", pitch.id);', to: "" },
	{ name: "incubate: a decision other than fund incubates", file: I, from: 'if (decision.outcome !== "fund") throw refuse("not_funded", decision.outcome);', to: "" },
	{ name: "incubate: the live-pilot limit is not checked", file: I, from: 'await room(c, ctx.entity, "live_pilots", policy);', to: "" },
	{ name: "incubate: a physical pitch needs no readiness reviews", file: I, from: 'if (pitch.offer_kind === "physical")', to: "if (false)" },
	{ name: "incubate: the earliest readiness review counts", file: I, from: '"select outcome from readiness_review where pitch = $1 and title = $2 order by id desc limit 1"', to: '"select outcome from readiness_review where pitch = $1 and title = $2 order by id limit 1"' },
	{ name: "incubate: a pitch with no partner incubates", file: I, from: 'if (!pitch.partners.length) throw refuse("no_recovery_inventory", "partners");', to: "" },
	{ name: "incubate: a partner without a connector needs no packet", file: I, from: "const fresh = pitch.partners.filter((p) => manifestOf(p) === undefined);", to: "const fresh: string[] = [];" },
	{ name: "incubate: a partner's manifest is not checked against the core schema", file: I, from: "const m = parseManifest(raw);\n\tif (!m.ok || m.value.provider !== provider)", to: "const m = parseManifest(raw);\n\tif (!m.ok && false)" },
	{ name: "incubate: another provider's manifest passes", file: I, from: "const m = parseManifest(raw);\n\tif (!m.ok || m.value.provider !== provider)", to: "const m = parseManifest(raw);\n\tif (!m.ok)" },
	{ name: "incubate: an unverified recovery date passes", file: I, from: 'if (owner_recoverable_verified_at === null) throw refuse("partner_unrecoverable", provider);', to: "" },
	{ name: "incubate: a tranche above the pilot envelope incubates", file: I, from: "if (tranche > derive(state, money).envelopes.pilot)", to: "if (false)" },
	{ name: "incubate: the tranche ceiling is not the decision's tranche", file: I, from: "limit: tranche, at, links", to: "limit: tranche * 2, at, links" },
	{ name: "incubate: the recovery inventory misses a partner", file: I, from: "for (const i of inventory)", to: "for (const i of inventory.slice(1))" },
	{ name: "incubate: the venture opens without its funded transition", file: "control/ventures/ventures.ts", from: '\tawait record(c, { entity: x.entity, business, from: "none", event: "funded", to: d.to, by: x.by, at: x.at });\n', to: "" },
	{ name: "incubate: a hold does not stop a venture opening", file: "control/ventures/ventures.ts", from: 'held: await held(c, x.entity, null), guards: {} });', to: "held: false, guards: {} });" },
	{ name: "incubate: control inserts a bare business", file: "db/migrations/0041_incubate.sql", from: "if current_user = 'office_control' and not new.research and (", to: "if false and (" },
	{ name: "incubate: an idea in Incubate names no venture", file: "db/migrations/0041_incubate.sql", from: "check (stage not in ('incubate', 'scale') or business is not null);", to: "check (true);" },
	{ name: "incubate: a material decision without its challenger is stored", file: "db/migrations/0041_incubate.sql", from: "\tcheck (not material or challenger is not null),\n", to: "" },
	{ name: "f1: the database opens a venture with no fund on the idea's latest pitch", file: "db/migrations/0041_incubate.sql", from: ") = 'fund'\n", to: ") is distinct from 'none'\n" },
	{ name: "f1: the database reads a decision on a superseded pitch", file: "db/migrations/0041_incubate.sql", from: "where d.pitch = (select max(p.id) from public.pitch p where p.idea = i.id) order by d.id desc limit 1", to: "join public.pitch p on p.id = d.pitch where p.idea = i.id order by d.id desc limit 1" },
	{ name: "f1: a material decision names a challenger with no challenge", file: "db/migrations/0041_incubate.sql", from: "\tforeign key (pitch, challenger) references funding_challenge\n", to: "\tcheck (true)\n" },
	{ name: "f1: a packet of any step kind passes", file: I, from: 'pitch.packets[p]?.kind === "owner_exception" ?', to: "true ?" },
	{ name: "f1: a packet need not say why no vendor in use will do", file: I, from: '\t["why_new", (k) => text(k.why_new)],\n', to: "" },
	{ name: "f1: a packet's quote need not be dated", file: I, from: '\t["quoted_on", (k) => typeof k.quoted_on === "string" && DAY.test(k.quoted_on) && !Number.isNaN(Date.parse(k.quoted_on))],\n', to: "" },
	{ name: "f1: the packets skip the provisioning step checks", file: I, from: 'if (problem) throw refuse(problem.code, problem.step ?? "packets");', to: "" },
	{ name: "f1: the pitch's own owner minutes are not counted", file: I, from: "max_owner_minutes_per_launch: policy.provisioning.max_owner_minutes_per_launch - pitch.owner_minutes", to: "max_owner_minutes_per_launch: policy.provisioning.max_owner_minutes_per_launch" },
	{ name: "f1: the packets' commitments ignore the stack's share", file: I, from: "stack_budget_cents: Number(pitch.stack_budget_cents), steps: fresh", to: "stack_budget_cents: Number.MAX_SAFE_INTEGER, steps: fresh" },
	{ name: "f1: a terms review need not allow agent use", file: TERMS, from: " && d.agent_use === true", to: "" },
	{ name: "f1: a terms review need not allow automated access", file: TERMS, from: " && d.automated_access === true", to: "" },
	{ name: "f1: a blocked terms review allows", file: TERMS, from: 'd.outcome !== "block" && ', to: "" },
	{ name: "f3: a terms review need not allow commercial use", file: TERMS, from: " && d.commercial_use === true", to: "" },
	{ name: "f3: a terms review need not name its data classes", file: TERMS, from: ' && Array.isArray(d.data_classes) && d.data_classes.every((x: unknown) => typeof x === "string" && x.trim() !== "")', to: "" },
	{ name: "f3: a terms review's data classes may be anything listed", file: TERMS, from: '.every((x: unknown) => typeof x === "string" && x.trim() !== "")', to: ".every(() => true)" },
	{ name: "f3: a terms review's data classes need not be a list", file: TERMS, from: "Array.isArray(d.data_classes) && d.data_classes.every(", to: "Boolean(d.data_classes) && [].every(" },
	// The second verifier's surviving plants, each now caught by a behaviour test.
	{ name: "f3: a terms case of another entity allows the packet", file: TERMS, from: "where k.id = $1 and b.entity = $2 and k.state = 'decided'", to: "where k.id = $1 and $2::text is not null and k.state = 'decided'" },
	{ name: "f3: a reopened terms case still allows the packet", file: TERMS, from: "and b.entity = $2 and k.state = 'decided'", to: "and b.entity = $2" },
	{ name: "f3: the terms check reads the case's earliest decision", file: TERMS, from: "order by d.seq desc limit 1) as decision", to: "order by d.seq limit 1) as decision" },
	{ name: "f3: an owner date equal to the move is refused", file: I, from: "if (Date.parse(owner_recoverable_verified_at) > Date.parse(at))", to: "if (Date.parse(owner_recoverable_verified_at) >= Date.parse(at))" },
	{ name: "f3: a decision that is not material stores the challenger it names", file: I, from: "state.limitBasis, material, material ? f.challenger : null,", to: "state.limitBasis, material, f.challenger," },
	{ name: "f3: the launch guard counts another business's live connector", file: "control/ventures/ventures.ts", from: "connector k where k.business = i.business and k.provider", to: "connector k where k.provider" },
	{ name: "f3: a partner's recovery date is judged before a new vendor's packet", file: I, from: "for (const p of fresh) inventory.push(await pending(c, ctx.entity, p, pitch.packets[p]!));\n\t\tfor (const p of pitch.partners) if (!fresh.includes(p)) inventory.push(recoverable(p, manifestOf(p), at));", to: "for (const p of pitch.partners) inventory.push(fresh.includes(p) ? await pending(c, ctx.entity, p, pitch.packets[p]!) : recoverable(p, manifestOf(p), at));" },
	{ name: "f3: the database opens a venture for an idea still in Pitch", file: "db/migrations/0041_incubate.sql", from: "where i.business = new.id and i.stage = 'incubate' and (", to: "where i.business = new.id and (" },
	{ name: "f1: a draft manifest of another provider passes", file: I, from: 'if (m.value.provider !== provider) throw refuse("partner_manifest_invalid", provider);\n\tif (m.value.account', to: "if (m.value.account" },
	{ name: "f1: a draft manifest's refusal names no field", file: I, from: 'throw refuse("partner_manifest_invalid", `${provider}: ${m.errors.join("; ")}`);', to: 'throw refuse("partner_manifest_invalid", provider);' },
	{ name: "f1: a draft manifest may claim the owner's date", file: I, from: 'if (m.value.account.owner_recoverable_verified_at !== null) throw refuse("draft_claims_recovery", provider);', to: "" },
	{ name: "f1: a pending partner is recorded verified", file: I, from: "recovery: m.recovery, verified_at: null };", to: 'recovery: m.recovery, verified_at: "2026-01-01T00:00:00.000Z" as Instant };' },
	{ name: "f1: the launch ignores a pending partner", file: "control/ventures/ventures.ts", from: '[x.business])).rowCount ? "partner_unrecoverable" : null;', to: '[x.business])).rowCount ? null : null;' },
	{ name: "f1: any connector state verifies a pending partner", file: "control/ventures/ventures.ts", from: "k.provider = i.provider and k.state = 'live')", to: "k.provider = i.provider)" },
	{ name: "f1: the launched row drops the recovery guard", file: "core/ventures/lifecycle.ts", from: '["partners_recoverable", "first_paid_order", "launch_tested", "connectors_live"]', to: '["first_paid_order", "launch_tested", "connectors_live"]' },
	{ name: "f2: a recovery date after the move passes", file: I, from: 'if (Date.parse(owner_recoverable_verified_at) > Date.parse(at)) throw refuse("recovery_after_move", provider);', to: "" },
	// The third verifier's findings and surviving plants, each caught by a behaviour test.
	{ name: "f4: a terms review's data class may be blank", file: TERMS, from: ' && x.trim() !== "")', to: ")" },
	{ name: "f4: termsAllow takes any truthy agent use", file: TERMS, from: "d.agent_use === true", to: "Boolean(d.agent_use)" },
	{ name: "f4: termsAllow takes commercial use unless it is false", file: TERMS, from: "d.commercial_use === true", to: "d.commercial_use !== false" },
	{ name: "f4: termsAllow refuses an allow with conditions", file: TERMS, from: 'd.outcome !== "block"', to: 'd.outcome === "allow"' },
	{ name: "f4: the move judges only the first new vendor before the known partners", file: I, from: "for (const p of fresh) inventory.push(await pending(c, ctx.entity, p, pitch.packets[p]!));\n\t\tfor (const p of pitch.partners) if (!fresh.includes(p)) inventory.push(recoverable(p, manifestOf(p), at));", to: "for (const p of fresh.slice(0, 1)) inventory.push(await pending(c, ctx.entity, p, pitch.packets[p]!));\n\t\tfor (const p of pitch.partners) if (!fresh.includes(p)) inventory.push(recoverable(p, manifestOf(p), at));\n\t\tfor (const p of fresh.slice(1)) inventory.push(await pending(c, ctx.entity, p, pitch.packets[p]!));" },
	{ name: "f4: a terms review must list a data class", file: TERMS, from: "Array.isArray(d.data_classes) && d.data_classes.every(", to: "Array.isArray(d.data_classes) && d.data_classes.length > 0 && d.data_classes.every(" },
	// G-84: the research constraints, the builder's plants (P) and the verifier's (V).
	{ name: "G-84 P1 the review figure from the first review, not the latest", file: CN, from: "type = 'treasury.reviewed' order by seq desc limit 1", to: "type = 'treasury.reviewed' order by seq limit 1" },
	// Every stage, live pilots included, is one stage() call over research.ts's IN_STAGE, so P2 and V7 plant all four and
	// P3 and V8 plant the live-pilot stage's own call and count.
	{ name: "G-84 P2 a full stage shown as open", file: CN, from: "free: Math.max(0, limit - count) }, source)", to: "free: limit }, source)" },
	{ name: "G-84 P3 the live-pilot stage counted from Test", file: CN, from: 'live_pilots: await stage("live_pilots", ', to: 'live_pilots: await stage("test", ' },
	{ name: "G-84 P4 a closed venture's tranche counted as promised", file: CN, from: "not b.research and b.state not in ('commercially_closed', 'financially_closed')", to: "not b.research" },
	{ name: "G-84 P5 a loss cap of an idea past Pitch counted as promised", file: CN, from: "and i.stage in ('test', 'pitch') and e.id", to: "and e.id" },
	{ name: "G-84 P6 the stale rule a day late", file: CN, from: "> REVIEW_STALE_DAYS * 86_400_000", to: "> (REVIEW_STALE_DAYS + 1) * 86_400_000" },
	{ name: "G-84 P7 owner minutes from Incubate only", file: CN, from: "i.stage in ('incubate', 'scale')", to: "i.stage = 'incubate'" },
	{ name: "G-84 P8 retired workers count as assigned", file: CN, from: "w.department = 'research' and w.state <> 'retired'), 0)::int as assigned", to: "w.department = 'research'), 0)::int as assigned" },
	{ name: "G-84 P9 the limit basis read as free cash now", file: CN, from: "fig(money.state.limitBasis, ", to: "fig(d!.freeCash, " },
	{ name: "G-84 P10 the check compares the envelopes without the promised room", file: CN, from: 'const allowed = "value" in f ? f.value.fundable_cents : 0;', to: 'const allowed = "value" in f ? f.value.research_cents + f.value.pilot_cents : 0;' },
	{
		name: "G-84 P11 the check compares the limit basis",
		file: CN,
		from: 'const allowed = "value" in f ? f.value.fundable_cents : 0;',
		to: 'const allowed = (await c.query("select limit_basis_cents from treasury where entity = $1", [entity])).rows[0].limit_basis_cents;',
	},
	{ name: "G-84 P12 Screen's launch cost leaves out the stack", file: R, from: "pack.launch_cost.first_test_cents + pack.launch_cost.stack_cents", to: "pack.launch_cost.first_test_cents" },
	{ name: "G-84 P13 Screen's exit not checked", file: R, from: "\tawait withinBudget(c, idea.id, pack.launch_cost.first_test_cents + pack.launch_cost.stack_cents, latest.id);\n", to: "" },
	{ name: "G-84 P14 a model record's launch cost leaves out the stack", file: R, from: "m.record.test.spend_ceiling_cents + m.record.launch_cost.stack_cents", to: "m.record.test.spend_ceiling_cents" },
	{ name: "G-84 P15 a model record's launch cost leaves out the test", file: R, from: "m.record.test.spend_ceiling_cents + m.record.launch_cost.stack_cents", to: "m.record.launch_cost.stack_cents" },
	{
		name: "G-84 P16 the override accepted from another role",
		file: T,
		from: '\t\tawait actingAs(c, ctx, ["ceo"]);\n\t\tconst idea = await lockIdea(c, ctx.entity, r.idea);\n\t\tif (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate")',
		to: '\t\tawait actingAs(c, ctx, ["ceo", "research_lead", "worker"]);\n\t\tconst idea = await lockIdea(c, ctx.entity, r.idea);\n\t\tif (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate")',
	},
	{ name: "G-84 P17 any override covers any cost", file: CN, from: "if (costCents + held <= Number(o.rows[0].up_to)) return;", to: "return;" },
	{ name: "G-84 P18 the first override counts, not the latest", file: CN, from: "payload ->> 'record' = $3 order by seq desc limit 1", to: "payload ->> 'record' = $3 order by seq limit 1" },
	{ name: "G-84 P19 the override allowed past Simulate", file: T, from: 'if (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate") throw', to: 'if (idea.stage === "archived") throw' },
	{
		name: "G-84 P20 the section dropped at the cap",
		file: K,
		from: '[x.policy, research?.text ?? ""]',
		to: "[x.policy]",
		also: { from: "\t\t\tprompt: b.briefing.text,\n", to: "\t\t\tprompt: b.briefing.dropped.length || !research ? b.briefing.text : `${b.briefing.text}\\n\\n${research.text}`,\n" },
	},
	{ name: "G-84 P21 a research skill left out of the team", file: CN, from: '"pattern-analyst", "quant-analyst",', to: '"pattern-analyst",' },
	{ name: "G-84 P22 every briefing carries the section", file: K, from: "RESEARCH_SKILLS.includes(t.skill) ? await", to: "true ? await" },
	{
		name: "G-84 P23 the section placed after the task",
		file: K,
		from: 'fixedPart(t, { id: task, input: r.input }, [x.policy, research?.text ?? ""]),',
		to: '[...fixedPart(t, { id: task, input: r.input }, [x.policy]), research?.text ?? ""],',
	},
	{
		name: "G-84 P24 no treasury reads as nothing to fund but a figure",
		file: CN,
		from: "if (env.length !== 2) return { not_recorded: NO_TREASURY };",
		to: 'if (env.length !== 2) return { value: { fundable_cents: 0, research_cents: 0, pilot_cents: 0, tranches: { ceilings: 0, room_cents: 0 }, test_loss_caps: { ceilings: 0, room_cents: 0 } }, source: "none", as_of: null };',
	},
	{ name: "G-84 P25 the share not enforced", file: CN, from: "return tokens(fold) <= share ? { ok: true, text: fold }", to: "return true ? { ok: true, text: fold }" },
	{ name: "G-84 S2 a section over its share is refused, not folded", file: CN, from: "return tokens(fold) <= share ? { ok: true, text: fold }", to: "return false ? { ok: true, text: fold }" },
	{ name: "G-84 S2 the folded usage keeps the most left, not the least", file: CN, from: "reported.length ? Math.min(...reported.map(", to: "reported.length ? Math.max(...reported.map(" },
	{ name: "G-84 V1 the review figure from an older review", file: CN, from: "type = 'treasury.reviewed' order by seq desc limit 1", to: "type = 'treasury.reviewed' order by seq desc limit 1 offset 1" },
	{ name: "G-84 V2 free cash shown with the reserve left in", file: CN, from: 'fig(d.freeCash, "treasury state")', to: 'fig(d.freeCash + d.reserveTarget, "treasury state")' },
	{ name: "G-84 V3 a commercially closed venture's tranche counted as promised", file: CN, from: "b.state not in ('commercially_closed', 'financially_closed')", to: "b.state not in ('financially_closed')" },
	{
		name: "G-84 V4 a retired worker's route counted in usage",
		file: CN,
		from: "union select route from worker where entity = $1 and department = 'research' and state <> 'retired' order by 1",
		to: "union select route from worker where entity = $1 and department = 'research' order by 1",
	},
	{ name: "G-84 V5 usage read from the last report whatever its week", file: CN, from: "const used = usedBps(a, now);", to: "const used = a.reported ? a.reported.used_bps : 0;" },
	{ name: "G-84 V6 Test's places counted from Model", file: CN, from: 'test: await stage("test")', to: 'test: await stage("model")' },
	{ name: "G-84 V7 a full stage shown with one free place", file: CN, from: "free: Math.max(0, limit - count) }, source)", to: "free: Math.max(1, limit - count) }, source)" },
	{ name: "G-84 V8 live pilots counting proven ventures", file: MT, from: "in ('operating', 'watch', 'turnaround') and ${UNPROVEN(`${b}.id`)}", to: "in ('operating', 'watch', 'turnaround')" },
	{ name: "G-84 V9 owner minutes from the oldest evidence pack", file: CN, from: "where p.idea = i.id order by e.seq desc limit 1)", to: "where p.idea = i.id order by e.seq limit 1)" },
	{ name: "G-84 V10 the share doubled", file: CN, from: "export const SHARE_BPS = 2500;", to: "export const SHARE_BPS = 5000;" },
	{ name: "G-84 V11 a cost equal to the fundable figure refused", file: CN, from: "if (costCents <= allowed) return;", to: "if (costCents < allowed) return;" },
	{
		name: "G-84 V12 an override for another idea counts",
		file: CN,
		from: "and payload ->> 'idea' = $2 and payload ->> 'record'",
		to: "and $2::text <> '' and payload ->> 'record'",
		equivalent: "an override names a record of its own idea (its evidence pack, its model record, or the memo idea itself), so the record filter already leaves out another idea's",
	},
	{
		name: "G-84 V13 the largest override counts, so an older one outlives a newer, smaller one",
		file: CN,
		from: "\"select (payload ->> 'up_to_cents')::bigint as up_to from event where entity = $1 and type = 'idea.budget_overridden' and payload ->> 'idea' = $2 and payload ->> 'record' = $3 order by seq desc limit 1\"",
		to: "\"select max((payload ->> 'up_to_cents')::bigint) as up_to from event where entity = $1 and type = 'idea.budget_overridden' and payload ->> 'idea' = $2 and payload ->> 'record' = $3\"",
	},
	{ name: "G-84 S3 an override for another record of the idea counts", file: CN, from: "and payload ->> 'record' = $3 order", to: "and $3::text <> '' order" },
	{ name: "G-84 S4 a memo idea's test spend is not checked at Screen", file: R, from: "\t\treturn withinBudget(c, idea.id, idea.facts.test.spend_ceiling_cents, idea.id);\n", to: "\t\treturn;\n" },
	{ name: "G-84 S5 a registration is not re-checked", file: R, from: "\t\tawait withinBudget(c, idea.id, g.spend_ceiling_cents, model.id);\n", to: "" },
	{ name: "G-84 N1 the share taken of the policy's cap, not the cap in force", file: CN, from: "const share = Math.floor((cap * SHARE_BPS) / 10_000);", to: "const share = Math.floor((policy.loop.briefing_max_tokens * SHARE_BPS) / 10_000);" },
	{ name: "G-84 N2 a pack with no launch cost read without a named refusal", file: R, from: '\tif (!pack.launch_cost) throw new Refusal("no_launch_cost", latest.id);\n', to: "" },
	{ name: "G-84 N2 a model record with no launch cost read without a named refusal", file: R, from: '\tif (!m.record.launch_cost) throw new Refusal("no_launch_cost", m.id);\n', to: "" },
	{ name: "G-84 N3 a deficit shown as zero", file: CN, from: "value: { fundable_cents: research_cents + pilot_cents - tranches.room_cents - test_loss_caps.room_cents,", to: "value: { fundable_cents: Math.max(0, research_cents + pilot_cents - tranches.room_cents - test_loss_caps.room_cents)," },
	{ name: "G-84 N4 the usage figure dated now, not by its reports", file: CN, from: "dates.every((d) => d !== null) ? iso(Math.min(...(dates as number[]))) : null,", to: "at," },
	{ name: "G-84 S3 an override names a record that is not the idea's current one", file: T, from: '\t\tif (r.record !== record) throw new Refusal("invalid_field", "record");\n', to: "" },
	{
		name: "G-84 V14 the Research lead may override",
		file: T,
		from: '\t\tawait actingAs(c, ctx, ["ceo"]);\n\t\tconst idea = await lockIdea(c, ctx.entity, r.idea);\n\t\tif (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate")',
		to: '\t\tawait actingAs(c, ctx, ["ceo", "research_lead"]);\n\t\tconst idea = await lockIdea(c, ctx.entity, r.idea);\n\t\tif (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate")',
	},
	{ name: "G-84 V15 the section given to the CEO's runs too", file: CN, from: 'RESEARCH_SKILLS: readonly string[] = ["research-lead",', to: 'RESEARCH_SKILLS: readonly string[] = ["ceo", "research-lead",' },
	{ name: "G-84 V16 the section given to a non-research worker skill too", file: CN, from: 'RESEARCH_SKILLS: readonly string[] = ["research-lead",', to: 'RESEARCH_SKILLS: readonly string[] = ["developer", "procurement", "research-lead",' },
	{
		name: "G-84 V17 the section placed in the droppable part",
		file: K,
		from: '[x.policy, research?.text ?? ""]), sections: sections(loaded),',
		to: '[x.policy]), sections: sections(loaded).map((q) => (research && q.name === "claims" ? { ...q, text: `${research.text}\\n\\n${q.text}` } : q)),',
	},
	{
		name: "G-84 V18 Model compares the downside's max loss, not the test's spend ceiling",
		file: R,
		from: "m.record.test.spend_ceiling_cents + m.record.launch_cost.stack_cents",
		to: "(m.record as any).downside.max_loss_cents + m.record.launch_cost.stack_cents",
	},
	{ name: "G-84 V19 Screen compares the larger of test and stack, not their sum", file: R, from: "pack.launch_cost.first_test_cents + pack.launch_cost.stack_cents", to: "Math.max(pack.launch_cost.first_test_cents, pack.launch_cost.stack_cents)" },
	{ name: "G-84 V20 the section read outside a read-only repeatable-read snapshot", file: CN, from: 'await c.query("begin isolation level repeatable read read only");', to: 'await c.query("begin");' },
	{
		name: "G-84 V21 the override allowed in Source",
		file: T,
		from: 'if (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate") throw',
		to: 'if (idea.stage !== "source" && idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate") throw',
	},
	{
		name: "G-84 V22 a negative override accepted",
		file: T,
		from: "if (!Number.isSafeInteger(r.up_to_cents) || r.up_to_cents < 0)",
		to: "if (!Number.isSafeInteger(r.up_to_cents))",
	},
	{ name: "G-84 V23 stale at exactly seven days", file: CN, from: "> REVIEW_STALE_DAYS * 86_400_000", to: ">= REVIEW_STALE_DAYS * 86_400_000" },
	{
		name: "G-84 V24 an override without a reason accepted",
		file: T,
		from: '\tif (!text(r.reason)) return { ok: false, reason: "invalid_field", field: "reason" };\n\treturn tx(pool, async (c) => {\n\t\tawait actingAs(c, ctx, ["ceo"]);\n\t\tconst idea = await lockIdea(c, ctx.entity, r.idea);\n\t\tif (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate")',
		to: '\treturn tx(pool, async (c) => {\n\t\tawait actingAs(c, ctx, ["ceo"]);\n\t\tconst idea = await lockIdea(c, ctx.entity, r.idea);\n\t\tif (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate")',
	},
	// The re-verifier's (M) and fix round f2's (F2) plants.
	{ name: "G-84 M6 a second registration in Test not re-checked", file: R, from: "\t\tawait withinBudget(c, idea.id, g.spend_ceiling_cents, model.id);\n", to: '\t\tif (idea.stage === "simulate") await withinBudget(c, idea.id, g.spend_ceiling_cents, model.id);\n' },
	{
		name: "G-84 F2 S1 an override covers each registration alone, not with the loss caps its idea holds in Test",
		file: CN,
		from: "if (costCents + held <= Number(o.rows[0].up_to)) return;",
		to: "if (costCents <= Number(o.rows[0].up_to)) return;",
	},
	{
		name: "G-84 F2 S1 the CEO may not argue in Simulate",
		file: T,
		from: 'if (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate") throw',
		to: 'if (idea.stage !== "screen" && idea.stage !== "model") throw',
	},
	{ name: "G-84 F2 S1 an override in Simulate names the evidence pack", file: R, from: 'if (idea.stage === "model" || idea.stage === "simulate") return', to: 'if (idea.stage === "model") return' },
	{
		name: "G-84 F2 S2 the folded section sends research to a query view that does not exist",
		file: CN,
		from: '"the per-route staffing and usage lists are left out to fit the share; these totals are what research has of them"',
		to: "\"the per-route staffing and usage lists are folded to fit the share: query the research department's staffing allowances and plan usage by route for them\"",
	},
	{ name: "G-84 M11 the fold shows the latest reset, not the earliest", file: CN, from: "earliest_week_resets_at: resets[0] ?? null", to: "earliest_week_resets_at: resets[resets.length - 1] ?? null" },
	{ name: "G-84 M12 the check clamps a deficit to zero", file: CN, from: 'const allowed = "value" in f ? f.value.fundable_cents : 0;', to: 'const allowed = "value" in f ? Math.max(0, f.value.fundable_cents) : 0;' },
	{ name: "G-84 M14 usage dated by the newest report", file: CN, from: "iso(Math.min(...(dates as number[])))", to: "iso(Math.max(...(dates as number[])))" },
	{ name: "G-84 M16 p3_after_week left out", file: CN, from: '\t\t\t"plan_usage.p3_after_week_bps": policy.plan_usage.p3_after_week_bps,\n', to: "" },
	{
		name: "G-84 M17 the stack rule narrowed to the forecast horizon",
		file: CN,
		from: "set-up plus each charge over the longer of forecast_horizon_months and its minimum term;",
		to: "set-up plus each charge over forecast_horizon_months;",
	},
	{ name: "G-84 M19 a section exactly at its share folded", file: CN, from: "if (tokens(whole) <= share)", to: "if (tokens(whole) < share)" },
	{
		name: "G-84 F2 N3 a route that never reported shows nothing used",
		file: CN,
		from: 'if (!a.reported) return { route: a.id, not_recorded: "no usage report from its tool yet: the runner records the next one" };',
		to: "if (!a.reported) return { route: a.id, used_bps: 0, left_before_switch_bps: policy.plan_usage.switch_at_bps, week_resets_at: null };",
	},
	{
		name: "G-84 F2 N3 usage dated by the routes that reported, though another never did",
		file: CN,
		from: "dates.every((d) => d !== null) ? iso(Math.min(...(dates as number[]))) : null,",
		to: "dates.some((d) => d !== null) ? iso(Math.min(...(dates.filter((d) => d !== null) as number[]))) : null,",
	},
	{ name: "G-84 F2 N3 the fold counts no route as unreported", file: CN, from: "not_reported: x.usage.value.length - reported.length,", to: "not_reported: 0," },
	// Fix round f3's plants: the third re-verifier's S-A and its surviving plants.
	{ name: "G-84 f3: S-A a loss cap's spending frees the override", file: CN, from: "sum(greatest(x.limit_cents, x.used_cents))", to: "sum(greatest(0, x.limit_cents - x.used_cents))" },
	{ name: "G-84 f3: S-A a lowered loss cap counts at its new limit, not at what it spent", file: CN, from: "sum(greatest(x.limit_cents, x.used_cents))", to: "sum(x.limit_cents)" },
	{ name: "G-84 f3: X1 an override counts every idea's loss caps in Test, not only its own idea's", file: CN, from: "and i.stage = 'test' and e.idea = $1\", [idea]", to: "and i.stage = 'test' and i.entity = (select entity from idea where id = $1)\", [idea]" },
	{ name: "G-84 f3: X12 the fold's least left reads 0 when no route reported", file: CN, from: "Math.min(...reported.map((r) => r.left_before_switch_bps)) : null,", to: "Math.min(...reported.map((r) => r.left_before_switch_bps)) : 0," },
	{ name: "G-84 f3: X15 an override of 0 refused", file: T, from: "|| r.up_to_cents < 0)", to: "|| r.up_to_cents <= 0)" },
	{
		name: "G-84 f3: X30 usage dated when only the first route has a report",
		file: CN,
		from: "dates.every((d) => d !== null) ? iso(Math.min(...(dates as number[]))) : null",
		to: "dates[0] != null ? iso(Math.min(...(dates.filter((d) => d !== null) as number[]))) : null",
	},
	{ name: "G-84 f3: X34 an overdrawn ceiling's negative room offsets the others", file: CN, from: "sum(greatest(0, x.limit_cents - x.used_cents))", to: "sum(x.limit_cents - x.used_cents)" },
	// The combine's joins (batch 4): the constraints read G-18's limits in force (join a).
	{ name: "join a: the constraints read another entity's limit settings", file: CN, from: "limitsInForce(c, entity, policy.ventures.owner_capital", to: "limitsInForce(c, 'none' as LegalEntityId, policy.ventures.owner_capital" },
	{ name: "join a: the limits figure is dated by the earliest setting", file: CN, from: ".sort().at(-1) ?? null", to: ".sort().at(0) ?? null" },
	{ name: "join a: an owner key does not change the figure", file: CN, from: "const limits = ownerKey ? await", to: "const limits = false ? await" },
	{ name: "join a: a research run's briefing gets no owner key", file: K, from: "cfg.briefingCap, cfg.ownerKey ?? null)", to: "cfg.briefingCap, null)" },
	// A pitch's stack budget is held to its model record's stack (join b).
	{ name: "join b: a pitch may set aside more than its model record's stack", file: I, from: 'if (p.stack_budget_cents > model.record.launch_cost.stack_cents) throw refuse("stack_over_model", "stack_budget_cents");', to: "" },
	{ name: "join b: a pitch equal to its model record's stack is refused", file: I, from: "if (p.stack_budget_cents > model.record.launch_cost.stack_cents)", to: "if (p.stack_budget_cents >= model.record.launch_cost.stack_cents)" },
	{ name: "join b: a model record with no launch cost read without a named refusal", file: I, from: 'if (!model?.record.launch_cost) throw refuse("no_launch_cost", model?.id ?? p.idea);', to: "" },
	// L164: an idea's market test, which the owner approves, its venture runs and control counts.
	{ name: "L164: an earlier test's answer counts for the latest", file: MT, from: "order by x.registered_at desc, x.id desc limit 1)`;", to: "order by x.registered_at, x.id limit 1)`;" },
	{ name: "L164: an open venture whose test has not passed is no live pilot", file: MT, from: "'incubating' or ${b}.state in ('operating', 'watch', 'turnaround') and ${UNPROVEN(`${b}.id`)}", to: "'incubating'" },
	{ name: "L164: a failed test proves its venture", file: MT, from: "and u.passed is not true)`", to: "and u.passed is null)`" },
	{ name: "L164: a disputed sale is a paid order", file: MT, from: "and r.type = 'charge.dispute.created')", to: "and r.type = 'none')" },
	{ name: "L164: a sale refunded in full is a paid order", file: MT, from: "and ${s}.amount_cents > coalesce(", to: "and ${s}.amount_cents >= coalesce(" },
	{ name: "L164: a payer who bought before the test counts", file: MT, from: "where p.first >= $2 and p.stands", to: "where p.stands" },
	{ name: "L164: a payer whose first sale came after the window counts", file: MT, from: "bool_or(occurred_at < $3 and ", to: "bool_or(" },
	{ name: "L164: a payer counts once per sale", file: MT, from: "select payer, min(occurred_at) as first,", to: "select charge as payer, min(occurred_at) as first," },
	{ name: "L164: a purchase that names no test counts as its spend", file: MT, from: "n + (p.for_test ? p.amount_cents : 0)", to: "n + p.amount_cents" },
	{ name: "L164: a missed read of the sales lets a grade through", file: MT, from: "and loop = 'processor.backfill' and state = 'completed')", to: "and loop = 'processor.backfill')" },
	{ name: "L164: a new registration leaves the earlier one's question open", file: MT, from: "\tawait withdrawTests(c, ask.idea, append);\n", to: "" },
	{ name: "L164: an archived idea leaves its question open", file: R, from: "if (idea.stage === \"test\") await withdrawTests(", to: "if (false as boolean) await withdrawTests(" },
	{ name: "L164: the owner is asked without the stack's cost", file: R, from: "max_cents: g.spend_ceiling_cents + stack_cents,", to: "max_cents: g.spend_ceiling_cents," },
	{ name: "L164: an idea leaves Test for Model before the owner declined", file: R, from: "{ from: [\"test\"], wip: \"model\", guard: declined }", to: "{ from: [\"test\"], wip: \"model\", guard: none }" },
	{ name: "L164: an idea leaves Pitch for Model with no retest", file: R, from: "{ from: [\"pitch\"], wip: \"model\", guard: retested }", to: "{ from: [\"pitch\"], wip: \"model\", guard: none }" },
	{ name: "L164: a retest of an earlier pitch lets the idea go back", file: R, from: "where pitch = (select id from pitch where idea = $1 order by id desc limit 1)", to: "where pitch in (select id from pitch where idea = $1)" },
	{ name: "L164: a test nobody bought is graded", file: T, from: "if (!r.started_at || !r.ends_at) throw new Refusal(\"test_not_run\", g.experiment);", to: "if (!r.started_at || !r.ends_at) return { passed: false, paid_orders: 0, spend_cents: 0 };" },
	{ name: "L164: a test is graded inside its window", file: T, from: "if (Date.parse(at) < Date.parse(r.ends_at)) throw", to: "if (false as boolean) throw" },
	{ name: "L164: a test is graded before the sales are read past its window", file: T, from: "if (!r.sales_read_at || Date.parse(r.sales_read_at) < Date.parse(r.ends_at)) throw", to: "if (!r.sales_read_at) throw" },
	{ name: "L164: a grade misses the rule by one order", file: T, from: "const passed = r.paid_orders >= x.registration", to: "const passed = r.paid_orders > x.registration" },
	{ name: "L164: an idea is funded on a test the owner did not approve", file: I, from: "if (test?.outcome !== \"approved\") throw refuse(", to: "if (!test) throw refuse(" },
	{ name: "L164: a tranche too small for the test is funded", file: I, from: "if (stack + test.spend_ceiling_cents > tranche) throw", to: "if (test.spend_ceiling_cents > tranche) throw" },
	{ name: "L164: a tranche above what the owner approved is funded", file: I, from: "if (tranche > test.max_cents) throw", to: "if (tranche > test.max_cents * 2) throw" },
	{ name: "L164: a pitched idea's test is free money", file: CN, from: "i.stage in ('test', 'pitch')", to: "i.stage = 'test'" },
	{ name: "L164: a replaced test still holds money", file: CN, from: " and e.id = ${LATEST_TEST(\"i.id\")})`", to: ")`" },
];

const copy = (): string => wholeCopy(repo, "control-research-mutant-");

async function suite(dir: string): Promise<Failure | null> {
	const cwd = join(dir, "packages/control/research");
	const files = readdirSync(cwd).filter((f) => f.endsWith(".unit.test.ts") || f.endsWith(".db.test.ts"));
	try {
		await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...files], { cwd, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

async function mutant(m: Mutation): Promise<string> {
	let source = readFileSync(join(repo, "packages", m.file), "utf8");
	for (const e of m.also ? [m, m.also] : [m]) {
		const count = source.split(e.from).length - 1;
		if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
		source = source.replace(e.from, () => e.to);
	}
	const dir = copy();
	try {
		writeFileSync(join(dir, "packages", m.file), source);
		const failed = await judged(() => suite(dir));
		if (failed) return caught(m.name, failed);
		return m.equivalent ? `equiv ${m.name}: the suite passes, as expected: ${m.equivalent}` : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(join(repo, "packages"), all);
const names = process.argv.slice(2);
const mutations = names.length ? all.filter((m) => names.some((n) => m.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const baseline = copy();
const broken = await suite(baseline).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter(failsSuite).length;
const equivalent = lines.filter((l) => l.startsWith("equiv")).length;
const passed = equivalent ? `all ${mutations.length - equivalent} mutations caught, and ${equivalent} equivalent` : `all ${mutations.length} mutations caught`;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : passed);
process.exit(survived ? 1 : 0);
