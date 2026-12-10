// An R-01 research memo, parsed for import (docs/spec/14-operating-loop.md#research-starts-before-the-platform). The
// memo is Markdown, and its one top-level fenced block tagged `research-memo` holds one JSON object with the fields the
// spec lists. The prose around the block is for people and is not imported. README.md describes the format.
import { createHash } from "node:crypto";
import { type Design, expectedSales, hasPower, MAX_SALES, percent, POWER } from "./power.ts";

// The six lines of the agent-operability test (docs/spec/10-research-and-ventures.md#the-agent-operability-test).
export const OPERABILITY = ["recurring_operations", "no_person", "partners_api", "stack_path", "obligations_priced", "compliance_path"] as const;
export type Line = (typeof OPERABILITY)[number];
export type Answer = { answer: "yes" | "no"; evidence: string };

export type Memo = {
	memo: 1;
	buyer: string;
	substitute: string;
	purchase_trigger: string;
	channel: string;
	delivery: string;
	launch_constraints: { passes: boolean; notes: string };
	operability: Record<Line, Answer>;
	owner_minutes_per_month: number;
	// The metric's good and bad values from the model stage. Other model numbers may sit beside them.
	model: { good_cac_cents: number; bad_cac_cents: number } & Record<string, unknown>;
	// The cheapest disproving test, with its rates as `node spec/research/power.ts` prints them.
	test: { hypothesis: string; metric: "paid_acquisition"; spend_ceiling_cents: number; pass_at_least: number; window_days: number; refund_policy: string; false_fail: string; false_pass: string };
};

type Kind = "version" | "text" | "flag" | "minutes" | "cents" | "count" | "answer" | "metric" | "percent";

// Every field a memo must have, by its path, with its kind.
export const FIELDS: readonly (readonly [string, Kind])[] = [
	["memo", "version"],
	["buyer", "text"],
	["substitute", "text"],
	["purchase_trigger", "text"],
	["channel", "text"],
	["delivery", "text"],
	["launch_constraints.passes", "flag"],
	["launch_constraints.notes", "text"],
	...OPERABILITY.map((l) => [`operability.${l}`, "answer"] as const),
	["owner_minutes_per_month", "minutes"],
	["model.good_cac_cents", "cents"],
	["model.bad_cac_cents", "cents"],
	["test.hypothesis", "text"],
	["test.metric", "metric"],
	["test.spend_ceiling_cents", "cents"],
	["test.pass_at_least", "count"],
	["test.window_days", "count"],
	["test.refund_policy", "text"],
	["test.false_fail", "percent"],
	["test.false_pass", "percent"],
];

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// The first n code points of s. A cut by UTF-16 unit can split a surrogate pair, and jsonb refuses the half. The first
// n code points lie within the first 2n units.
export const cut = (s: string, n: number) => Array.from(s.slice(0, 2 * n)).slice(0, n).join("");
// A string Postgres stores as given: jsonb refuses a lone surrogate and a NUL.
const clean = (s: string) => !/\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
export const text = (v: unknown) => typeof v === "string" && v.trim() !== "" && v.length <= 2000 && clean(v);
// A memo block jsonb stores as parsed: nested at most 32 levels, the memo itself being the first, with every string and
// key clean and every number finite (JSON.parse reads 1e400 as Infinity, which jsonb stores as null). The walk stops at
// the limit, so a deep block cannot overflow the stack.
const storable = (v: unknown, depth = 1): boolean =>
	typeof v === "string" ? clean(v) : typeof v === "number" ? Number.isFinite(v) : typeof v !== "object" || v === null || (depth <= 32 && Object.entries(v).every(([k, x]) => clean(k) && storable(x, depth + 1)));
const VALID: Record<Kind, (v: unknown) => boolean> = {
	version: (v) => v === 1,
	text,
	flag: (v) => typeof v === "boolean",
	minutes: (v) => Number.isSafeInteger(v) && (v as number) >= 0,
	cents: (v) => Number.isSafeInteger(v) && (v as number) > 0,
	count: (v) => Number.isSafeInteger(v) && (v as number) > 0,
	answer: (v) => isObject(v) && (v.answer === "yes" || v.answer === "no") && text(v.evidence),
	metric: (v) => typeof v === "string" && hasPower(v),
	percent: (v) => typeof v === "string" && /^\d{1,3}\.\d%$/.test(v),
};

export type MemoReason = "no_memo_block" | "two_memo_blocks" | "memo_too_large" | "raw_html" | "ambiguous_fence" | "not_json" | "missing_field" | "invalid_field" | "no_power_function" | "design_out_of_range" | "rate_mismatch";
export type MemoParsed = { ok: true; value: Memo } | { ok: false; reason: MemoReason; field: string | null };

const at = (o: unknown, path: string): unknown => path.split(".").reduce<unknown>((x, k) => (isObject(x) && Object.hasOwn(x, k) ? x[k] : undefined), o);

// CommonMark's HTML block start conditions, types 1 to 7, as its reference parser, commonmark.js 0.31.2, writes them.
// Type 7 there also takes pre, script, style and textarea, which only widens the refusal.
const ATTRIBUTE = `\\s+[A-Za-z_:][A-Za-z0-9:._-]*(?:\\s*=\\s*(?:[^"'=<>\`\\x00-\\x20]+|'[^']*'|"[^"]*"))?`;
const HTML_START = [
	/^<(?:script|pre|textarea|style)(?:\s|>|$)/i,
	/^<!--/,
	/^<\?/,
	/^<![A-Za-z]/,
	/^<!\[CDATA\[/,
	/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|search|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i,
	new RegExp(`^(?:<[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\\s*\\/?>|<\\/[A-Za-z][A-Za-z0-9-]*\\s*>)\\s*$`),
];
// A line that opens an HTML block: indented at most three spaces, then a start condition.
const opensHtml = (line: string) => /^ {0,3}</.test(line) && HTML_START.some((start) => start.test(line.trimStart()));

// The memo block: the one fenced block outside any other fence whose info string's first word is research-memo, as
// CommonMark tags it. A line ends at LF, CRLF or CR, as in CommonMark. A fence is three or more backticks or tildes,
// indented at most three spaces, closed by a line of the same character at least as long with nothing after it, or
// else by the end of the file. A block inside another fence is an example.
// The memo block opens at indent 0, where a line ends any list item. An opener indented one to three spaces may sit in
// a list item's fence that opens on the item's own line, which this scan cannot see, so it refuses the file. So does a
// tag holding a backslash or an ampersand: CommonMark decodes escapes and character references in an info string.
// The scan does not track list items. A fence indented one to three spaces may sit in one, and CommonMark ends the
// item, and the fence with it, at the first non-blank line indented less than the item's text, which is at most the
// fence's indent. So such a line inside an indented fence refuses the file. A blank line holds only spaces and tabs: a
// no-break space is text.
// Raw HTML can hide a block from the rendered memo, so a file with an HTML block start on any line outside the memo
// block is refused, whatever the paragraph around it. That includes lines inside other fences: a fence in a list item
// ends with the item, and this scan does not track lists.
// A file over 256 kB is refused before the scan, so no memo holds the event loop: UTF-8 takes at least a byte for each
// UTF-16 unit, so a longer string is refused without being read.
const MAX_FILE_BYTES = 256 * 1024;
const MAX_BLOCK_BYTES = 64 * 1024;
function memoBlock(markdown: string): { json: string } | { reason: "no_memo_block" | "two_memo_blocks" | "memo_too_large" | "raw_html" | "ambiguous_fence" } {
	if (markdown.length > MAX_FILE_BYTES || Buffer.byteLength(markdown) > MAX_FILE_BYTES) return { reason: "memo_too_large" };
	// cmark, which GitHub uses, drops a leading byte order mark, and commonmark.js keeps it as text. The scan drops it, so
	// an HTML line after it is refused, and refuses a fence right after it, which only one of the two opens.
	const body = markdown.startsWith("\u{FEFF}") ? markdown.slice(1) : markdown;
	if (body !== markdown && /^ {0,3}(?:```|~~~)/.test(body)) return { reason: "ambiguous_fence" };
	const blocks: string[] = [];
	let open: { fence: string; indent: number; lines: string[] | null } | null = null;
	for (const line of body.split(/\r\n?|\n/)) {
		if (!open?.lines && opensHtml(line)) return { reason: "raw_html" };
		if (!open) {
			const fence = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
			if (!fence || (fence[2]!.startsWith("`") && fence[3]!.includes("`"))) continue;
			const tag = fence[3]!.trim().split(/\s+/)[0]!;
			const memo = tag === "research-memo";
			if (/[\\&]/.test(tag) || (memo && fence[1] !== "")) return { reason: "ambiguous_fence" };
			open = { fence: fence[2]!, indent: fence[1]!.length, lines: memo ? [] : null };
			continue;
		}
		if (/[^ \t]/.test(line) && line.search(/[^ ]/) < open.indent) return { reason: "ambiguous_fence" };
		const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
		if (close !== undefined && close[0] === open.fence[0] && close.length >= open.fence.length) {
			if (open.lines) blocks.push(open.lines.join("\n"));
			open = null;
		} else open.lines?.push(line);
	}
	if (open?.lines) blocks.push(open.lines.join("\n"));
	const [json, second] = blocks;
	if (second !== undefined) return { reason: "two_memo_blocks" };
	if (json === undefined) return { reason: "no_memo_block" };
	return Buffer.byteLength(json) > MAX_BLOCK_BYTES ? { reason: "memo_too_large" } : { json };
}

export function parseMemo(markdown: string): MemoParsed {
	const block = memoBlock(markdown);
	if ("reason" in block) return { ok: false, reason: block.reason, field: null };
	let raw: unknown;
	try {
		raw = JSON.parse(block.json);
	} catch {
		return { ok: false, reason: "not_json", field: null };
	}
	if (!isObject(raw)) return { ok: false, reason: "not_json", field: null };
	for (const [path, kind] of FIELDS) {
		const v = at(raw, path);
		if (v === undefined || v === null) return { ok: false, reason: "missing_field", field: path };
		if (!VALID[kind](v)) return { ok: false, reason: kind === "metric" ? "no_power_function" : "invalid_field", field: path };
	}
	if (!storable(raw)) return { ok: false, reason: "not_json", field: null };
	const m = raw as Memo;
	const design = designOf(m);
	if (design.pass_at_least > MAX_SALES) return { ok: false, reason: "design_out_of_range", field: "test.pass_at_least" };
	if (expectedSales(design) > MAX_SALES) return { ok: false, reason: "design_out_of_range", field: "test.spend_ceiling_cents" };
	const r = POWER[m.test.metric](design);
	if (percent(r.falseFail) !== m.test.false_fail) return { ok: false, reason: "rate_mismatch", field: "test.false_fail" };
	if (percent(r.falsePass) !== m.test.false_pass) return { ok: false, reason: "rate_mismatch", field: "test.false_pass" };
	return { ok: true, value: m };
}

// The memo's proposed test as a metric design.
export const designOf = (m: Memo): Design => ({ metric: m.test.metric, spend_cents: m.test.spend_ceiling_cents, pass_at_least: m.test.pass_at_least, good_cac_cents: m.model.good_cac_cents, bad_cac_cents: m.model.bad_cac_cents });

export const digestOf =(markdown: string) => createHash("sha256").update(markdown).digest("hex");

// Why Screen archives the idea at once, or null: a "no" on an operability line, or a failed launch-constraint check.
export function archiveReason(m: Memo): string | null {
	const no = OPERABILITY.find((l) => m.operability[l].answer === "no");
	const why = no ? `operability.${no}: ${m.operability[no].evidence}` : m.launch_constraints.passes ? null : `launch_constraints: ${m.launch_constraints.notes}`;
	return why === null ? null : cut(why, 500);
}
