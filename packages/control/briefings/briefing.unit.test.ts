// Build plan PR-12b's Unit item on briefings: a briefing over the cap drops its lowest-priority sections first, whole,
// never part of a section (docs/spec/14-operating-loop.md#briefings).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadTaskTypes } from "../tasks/load.ts";
import { compose, DROP_ORDER, fixedPart, type Projections, type Section, sections, tokens } from "./briefing.ts";
import { mainScope, queryOf } from "./claims.ts";
import { policySummary } from "./policy.ts";

const CAP: number = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).loop.briefing_max_tokens;
const block = (name: Section["name"], bytes: number): Section => ({ name, text: `${name}:`.padEnd(bytes, "x") });

test("the token count is the UTF-8 bytes over three, rounded up, and needs no tokenizer", () => {
	assert.equal(CAP, 8000);
	assert.equal(tokens(""), 0);
	assert.equal(tokens("abc"), 1);
	assert.equal(tokens("abcd"), 2);
	// é is two bytes, and 💸 four.
	assert.equal(tokens("é"), 1);
	assert.equal(tokens("💸💸"), 3);
});

test("a briefing under the cap keeps every section whole, in the spec's order", () => {
	const s = [block("budget", 30), block("work", 300), block("alerts", 90)];
	const r = compose({ fixed: ["playbook", "policy"], sections: s, cap: CAP });
	assert.ok(r.ok);
	assert.deepEqual(r.briefing.kept, ["work", "alerts", "budget"]);
	assert.deepEqual(r.briefing.dropped, []);
	assert.equal(r.briefing.text, ["playbook", "policy", `## Work\n\n${s[1]!.text}`, `## Alerts\n\n${s[2]!.text}`, `## Budget\n\n${s[0]!.text}`].join("\n\n"));
	// Five parts, and one token for each of the four blank lines between them.
	assert.equal(r.briefing.tokens, tokens("playbook") + tokens("policy") + tokens(`## Work\n\n${s[1]!.text}`) + tokens(`## Alerts\n\n${s[2]!.text}`) + tokens(`## Budget\n\n${s[0]!.text}`) + 4);
});

test("a briefing over the cap drops its lowest-priority sections first, whole, never part of one (PR-12b Unit)", () => {
	assert.deepEqual(DROP_ORDER, ["claims", "metrics", "work", "alerts", "budget"]);
	const fixed = "f".repeat(3 * 2000);
	// 2,000 fixed tokens and five sections of about 1,500 each: 9,500 in all, so the briefing must lose some.
	const all = (["work", "metrics", "alerts", "claims", "budget"] as const).map((n) => block(n, 4500));
	const r = compose({ fixed: [fixed], sections: all, cap: CAP });
	assert.ok(r.ok);
	assert.deepEqual(r.briefing.dropped, ["claims", "metrics"]);
	assert.ok(r.briefing.tokens <= CAP, `${r.briefing.tokens} tokens`);
	// Every kept section is in the text exactly as given, and no byte of a dropped one is.
	for (const s of all) assert.equal(r.briefing.text.includes(s.text), r.briefing.kept.includes(s.name), s.name);
	assert.ok(!r.briefing.text.includes("claims:") && !r.briefing.text.includes("metrics:"));
	// The briefing says what it left out, so the agent can call query for it.
	assert.match(r.briefing.text, /Left out to fit the briefing cap: claims, metrics\. Call query for them\.$/);
	// A small low-priority section still goes before a large higher-priority one.
	const lopsided = [block("claims", 300), block("alerts", 24_100)];
	const l = compose({ fixed: [], sections: lopsided, cap: CAP });
	assert.ok(l.ok);
	assert.deepEqual(l.briefing.dropped, ["claims", "alerts"]);
	assert.deepEqual(l.briefing.kept, []);
});

test("L125: the fixed part is the playbook, the company's parts, the task and its report's schema, and every type's leaves over half the cap", () => {
	for (const t of loadTaskTypes().types.values()) {
		const parts = fixedPart(t, { id: "tsk_1", input: { week: "2026-12-21" } }, ["policy", ""]);
		assert.deepEqual([parts.length, parts[0], parts[1], parts[2]], [4, t.playbook.text, "policy", '## Task tsk_1\n\n{"week":"2026-12-21"}'], t.name);
		// The last line is the schema as JSON, less the marks only code reads: a session sees each field and its limits.
		const schema = JSON.parse(parts[3]!.split("\n").at(-1)!);
		assert.ok(parts[3]!.includes(`\`${t.output.kind}\``) && t.output.schema.type === "object", t.name);
		assert.deepEqual([Object.keys(schema.properties), schema.required ?? []], [Object.keys(t.output.schema.properties), t.output.schema.required], t.name);
		assert.ok(!parts[3]!.includes("x-money") && !parts[3]!.includes("x-data-class"), t.name);
		const n = parts.reduce((sum, p) => sum + tokens(p), 0);
		assert.ok(n < CAP / 2, `${t.name}'s fixed part is ${n} tokens`);
	}
});

test("a briefing whose fixed part alone is over the cap is refused, and the cap counts the note it adds", () => {
	assert.deepEqual(compose({ fixed: ["f".repeat(3 * CAP + 1)], sections: [], cap: CAP }), { ok: false, reason: "briefing_over_cap", tokens: CAP + 1, fixed: CAP + 1 });
	// The fixed part fits exactly, so a section that would fit without the note cannot stay, and the note itself is
	// refused once nothing more can be dropped. The refusal tells the fixed part's own count from the total (N2).
	const r = compose({ fixed: ["f".repeat(3 * CAP)], sections: [block("budget", 3)], cap: CAP });
	assert.equal(r.ok, false);
	assert.ok(!r.ok && r.fixed === CAP && r.tokens > CAP, JSON.stringify(r));
});

// PR-12b fix round 2 (N1): the text joins its parts with a blank line, two bytes, so each part after the first counts
// one token more, and a briefing within the cap is within it by the text's own count.
test("a briefing's count includes the blank line between its parts, so its text never counts more than the cap", () => {
	// 3 bytes and "## Work" with 3 bytes, 12: 1 and 4 tokens per part, but 17 bytes, 6 tokens, joined.
	const one = compose({ fixed: ["abc"], sections: [{ name: "work", text: "xyz" }], cap: 100 });
	assert.ok(one.ok);
	assert.deepEqual([tokens(one.briefing.text), one.briefing.tokens], [6, 6]);
	const parts = [block("work", 30), block("metrics", 33), block("alerts", 36), block("claims", 39), block("budget", 42)];
	for (let cap = 1; cap <= 120; cap++) {
		const r = compose({ fixed: ["f".repeat(9), "g".repeat(12)], sections: parts, cap });
		if (r.ok) assert.ok(tokens(r.briefing.text) <= r.briefing.tokens && r.briefing.tokens <= cap, `cap ${cap}: ${tokens(r.briefing.text)} by the text, ${r.briefing.tokens} counted`);
	}
});

test("L134: each projection renders as its own section, an empty one is left out, and a brain that did not answer says so", () => {
	const p: Projections = {
		work: { tasks: [{ id: "tsk_1", type: "gm.daily_review", priority: "P1", deadline: "2026-12-08T09:00:00Z" }], decisions: [], waiting: [{ kind: "claim", item: "clm_1", business: null, due_at: null }], more: 3 },
		metrics: [],
		alerts: { watchdog: [{ key: "routes/early/claude-a", subject: "plan account claude-a used 81% of its week in its first 4 days", at: "2026-12-08T06:00:00Z" }], capped: [{ cap: "open_tasks_per_role", role: "role_w", at: "2026-12-08T07:00:00Z" }], holds: [{ hold: "hold_1", scope: "business", scope_ref: "biz_1", class: "compliance", at: "2026-12-08T05:00:00Z" }], exceptions: [{ owner_exception: "ox_1", business: "biz_1", act: "review the card limit", deadline: "2026-12-15T05:00:00Z" }] },
		claims: { missing: "the brain did not answer" },
		budget: { task: { calls: 20, tokens: 60000, usage_bps: 20 }, role: null, routes: [{ route: "claude-a", state: "active", used_bps: 900, left_before_switch_bps: 7100, week_resets_at: null }] },
	};
	const s = sections(p);
	assert.deepEqual(s.map((x) => x.name), ["work", "alerts", "claims", "budget"]);
	assert.deepEqual(s[0]!.text.split("\n").map((l) => Object.keys(JSON.parse(l))[0]), ["open_task", "waiting", "more_waiting"]);
	// Capped work, holds and owner exceptions are alerts: they drop after the open work, with the other alerts.
	assert.deepEqual(s[1]!.text.split("\n").map((l) => Object.keys(JSON.parse(l))[0]), ["alert", "capped", "hold", "exception"]);
	assert.equal(s[2]!.text, "Not available: the brain did not answer.");
	assert.match(s[3]!.text, /no allowance of its own[\s\S]*"left_before_switch_bps":7100/);
	const read = sections({ ...p, claims: { index: { scope: "portfolio", readme: "# portfolio\n" }, verified: [{ claim: "clm_1", path: "portfolio/a.md", title: "A", passage: "text" }] } });
	assert.match(read[2]!.text, /^\{"claim":\{"claim":"clm_1".*\}\}\n\nThe index of portfolio:\n\n# portfolio$/);
	assert.ok(!sections({ ...p, claims: { index: null, verified: [] } }).some((x) => x.name === "claims"), "no claim and no index is no section");
});

test("L134: the policy summary states the money policy whole and the limits an agent plans by, in its own keys", () => {
	const read = (p: string) => JSON.parse(readFileSync(new URL(`../../../spec/${p}`, import.meta.url), "utf8"));
	const [money, operating] = [read("treasury/policy.launch.json"), read("policy/operating.launch.json")];
	const text = policySummary("pol_1", money, operating);
	assert.ok(text.includes(JSON.stringify(money)));
	for (const v of [operating.loop.wip, operating.loop.fan_out, operating.staffing, operating.challenge, operating.review_board, operating.tickets, operating.provisioning, operating.ventures]) assert.ok(text.includes(JSON.stringify(v)));
	assert.ok(!text.includes("undefined") && !text.includes("watchdog") && !text.includes("inference_split_bps"));
	assert.ok(tokens(text) * 5 <= operating.loop.briefing_max_tokens, `${tokens(text)} tokens is over a fifth of the cap`);
});

test("L134: a role's main scope is its venture's, its department's or the portfolio's, and a task is searched by its words, not its ids", () => {
	const asker = { role: "role_1", title: "worker" as const, business: null, department: null, about: null };
	assert.deepEqual(
		[mainScope({ ...asker, business: "biz_1" }), mainScope({ ...asker, department: "research" }), mainScope({ ...asker, title: "controller" }), mainScope({ ...asker, title: "ceo" }), mainScope({ ...asker, title: "director" })],
		["ventures/biz_1", "departments/research", "departments/finance", "portfolio", "portfolio"],
	);
	assert.equal(queryOf("gm.daily_review", { business: `biz_${"0".repeat(26)}`, day: "2026-12-08", items: [{ note: "late  carrier" }, "a".repeat(40)], n: 4 }), "gm daily review late carrier");
	assert.equal(queryOf("x", { text: "word ".repeat(400) }).length, 500);
});
