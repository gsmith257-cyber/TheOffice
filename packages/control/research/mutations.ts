// Plant one research defect at a time in a copy of packages/core, packages/db and packages/control, and check that this
// package's unit or database tests fail. Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/research/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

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
	{ name: "a spend that expects more than 10,000 sales is registered", file: R, from: 'if (expectedSales(design) > MAX_SALES) return { ok: false, reason: "design_out_of_range", field: "spend_ceiling_cents" };', to: "" },
	{
		name: "a memo past the largest design is imported",
		file: M,
		from: 'if (design.pass_at_least > MAX_SALES) return { ok: false, reason: "design_out_of_range", field: "test.pass_at_least" };',
		to: "",
		also: { from: 'if (expectedSales(design) > MAX_SALES) return { ok: false, reason: "design_out_of_range", field: "test.spend_ceiling_cents" };', to: "" },
	},
	{ name: "a registration uses the facts it read before the lock without reading them again", file: R, from: 'if (!isDeepStrictEqual(idea.facts, facts)) throw new Refusal("memo_changed", g.idea);', to: "" },
	{ name: "V2 registration ignores the Test limit", file: R, from: 'await room(c, ctx.entity, "test", policy);', to: "" },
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
	{ name: "Test's limit counts ideas, not experiments", file: R, from: "test: \"select count(*)::int as n from experiment x join idea i on i.id = x.idea where i.entity = $1 and i.stage = 'test'\",", to: "test: \"select count(*)::int as n from idea where entity = $1 and stage = 'test'\"," },
	{ name: "a move may name Test, or any key", file: R, from: 'if (r.to !== "model" && r.to !== "archived") return { ok: false, reason: "invalid_field", field: "to" };', to: "" },
	// The first verification's plants, V1 to V14. V2 is above.
	{ name: "V1 research transactions skip lock_chain_heads", file: R, from: '\t\t\tawait c.query("select lock_chain_heads()");\n', to: "" },
	{ name: "V3 the memo cites the oldest treasury review", file: C, from: "type = 'treasury.reviewed' order by seq desc limit 1", to: "type = 'treasury.reviewed' order by seq asc limit 1" },
	{ name: "V4 contribution reads every account", file: C, from: "p.account between '4000' and '5400'", to: "p.account between '1000' and '9999'" },
	{ name: "V5 live pilots count every venture", file: C, from: 'ventures.rows.filter((v) => v.state === "incubating").length', to: "ventures.rows.length" },
	{ name: "V6 the live-pilot flag applies to expansions", file: C, from: 'if (r.subject.startsWith("idea_") && pilots <= 0)', to: "if (pilots <= 0)" },
	{ name: "V7 an archived import needs room in Screen", file: R, from: 'if (!archived) await room(c, ctx.entity, "screen", policy);', to: 'await room(c, ctx.entity, "screen", policy);' },
	{ name: "V8 a registration may be half-written", file: SQL, from: "num_nulls(idea, registration, false_fail_bps, false_pass_bps, registered_by, registered_at) in (0, 6)", to: "true" },
	{ name: "V9 control may rewrite an idea's facts", file: "db/grants.sql", from: "grant select, insert, update (stage, archived_reason) on table idea to office_control;", to: "grant select, insert, update on table idea to office_control;" },
	{ name: "V10 owner minutes at the limit are refused", file: R, from: "m.owner_minutes_per_month > policy.loop.owner_minutes_per_idea_per_month", to: "m.owner_minutes_per_month >= policy.loop.owner_minutes_per_idea_per_month" },
	{ name: "V11 a rate of exactly the limit is refused", file: R, from: "if (rates.false_pass_bps > policy.experiments.max_false_pass_bps)", to: "if (rates.false_pass_bps >= policy.experiments.max_false_pass_bps)" },
	{ name: "V12 rates round down", file: P, from: "Math.ceil(x * 10_000 - 1e-9)", to: "Math.floor(x * 10_000)" },
	{ name: "V13 Model's limit is not checked", file: R, from: 'model: { from: ["screen"], wip: "model", guard: screened },', to: 'model: { from: ["screen"], wip: null, guard: screened },' },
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
	{ name: "R6 a move may lock another entity's idea", file: R, from: '"select id, stage, facts from idea where id = $1 and entity = $2 for update", [id, entity]', to: '"select id, stage, facts from idea where id = $1 for update", [id]' },
	{ name: "R7 a memo source may leave research/", file: R, from: "const SOURCE = /^research\\/[A-Za-z0-9][A-Za-z0-9._-]*\\.md$/;", to: "const SOURCE = /^research\\/.+\\.md$/;" },
	{ name: "R8 Test's limit counts every entity's experiments", file: R, from: "join idea i on i.id = x.idea where i.entity = $1 and i.stage = 'test'", to: "join idea i on i.id = x.idea where $1::text is not null and i.stage = 'test'" },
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
	{ name: "a memo opener may be indented", file: M, from: " || (memo && fence[1] !== \"\")", to: "" },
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
];

// The packages the tests import, with each package's node_modules linked to the original, and the spec files they read.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "control-research-mutant-"));
	for (const p of ["core", "db", "control"]) cpSync(join(repo, "packages", p), join(dir, "packages", p), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
	for (const p of ["db", ...readdirSync(join(repo, "packages/control")).map((d) => `control/${d}`)]) {
		const modules = join(repo, "packages", p, "node_modules");
		if (existsSync(modules)) symlinkSync(modules, join(dir, "packages", p, "node_modules"));
	}
	cpSync(join(repo, "spec"), join(dir, "spec"), { recursive: true });
	return dir;
}

async function suite(dir: string): Promise<string | null> {
	const cwd = join(dir, "packages/control/research");
	const files = readdirSync(cwd).filter((f) => f.endsWith(".unit.test.ts") || f.endsWith(".db.test.ts"));
	try {
		await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...files], { cwd, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		const out = String((err as { stdout?: string }).stdout ?? err);
		const failed = [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]).filter((t) => !t?.endsWith(".test.ts"));
		return failed.length ? failed.join("; ") : "the suite failed";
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
		const failed = await suite(dir);
		if (failed) return `ok   ${m.name}: fails ${failed}`;
		return m.equivalent ? `equiv ${m.name}: the suite passes, as expected: ${m.equivalent}` : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const names = process.argv.slice(2);
const mutations = names.length ? all.filter((m) => names.some((n) => m.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const baseline = copy();
const broken = await suite(baseline).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(`FAIL the unmutated copy fails: ${broken}`);
	process.exit(1);
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter((l) => l.startsWith("FAIL")).length;
const equivalent = lines.filter((l) => l.startsWith("equiv")).length;
const caught = equivalent ? `all ${mutations.length - equivalent} mutations caught, and ${equivalent} equivalent` : `all ${mutations.length} mutations caught`;
console.log(survived ? `${survived} of ${mutations.length} mutations survived` : caught);
process.exit(survived ? 1 : 0);
