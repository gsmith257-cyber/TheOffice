// Build plan PR-12a Unit items on registry load and hires, and G-35's and G-67's load-time rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agrees, checkHire, loadRegistry, type Registry, taskClass } from "./registry.ts";
import { ADHOC, context, evalSet, fileOf, files, object, taskType, text } from "./fixture.ts";

const load = (...raws: Record<string, unknown>[]) => loadRegistry(files(...raws), context(files(...raws)));
const errors = (...raws: Record<string, unknown>[]) => {
	const r = load(...raws);
	assert.equal(r.ok, false, "the registry loaded");
	return (r as { errors: string[] }).errors.join("\n");
};
const registry = (...raws: Record<string, unknown>[]): Registry => {
	const r = load(...raws);
	assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
	return r.registry;
};
const dev = (o: Record<string, unknown> = {}) => taskType("developer.fix", { role: "worker", skill: "developer", sandbox: true, opens_with: "/pstack:poteto-mode", ...o });

test("Unit: registry load rejects a task type that names no skill, or a skill missing from roles/", () => {
	const { skill: _, ...noSkill } = taskType("gm.daily_review");
	assert.match(errors(noSkill), /gm\.daily_review: skill is missing/);
	assert.match(errors(taskType("gm.daily_review", { skill: "" })), /gm\.daily_review: skill/);
	assert.match(errors(taskType("gm.daily_review", { skill: "no-such-role" })), /gm\.daily_review: skill no-such-role is not in roles\//);
	// One bad file fails the whole load, so no run uses a half-loaded registry.
	assert.match(errors(taskType("gm.daily_review"), taskType("gm.weekly", { skill: "no-such-role" })), /gm\.weekly/);
});

test("Unit: registry load rejects a developer task type whose opens_with is not /pstack:poteto-mode (G-80)", () => {
	assert.ok(registry(dev()).types.get("developer.fix"));
	assert.match(errors(dev({ opens_with: null })), /developer\.fix: a development task type opens with \/pstack:poteto-mode/);
	assert.match(errors(dev({ opens_with: "/pstack:other" })), /developer\.fix: a development task type opens with \/pstack:poteto-mode/);
	// opens_with names only a command of a third-party skill the skill uses.
	assert.match(errors(taskType("gm.daily_review", { opens_with: "/pstack:poteto-mode" })), /gm\.daily_review: opens_with/);
});

test("registry load rejects a role outside the skill's runs_as, and a tool that is not an agent tool (G-67)", () => {
	assert.match(errors(taskType("gm.daily_review", { role: "worker" })), /worker is not in the runs_as of gm/);
	assert.match(errors(taskType("gm.daily_review", { tools: ["query", "shell"] })), /shell is not an agent tool/);
});

test("a task-type file that declares its level or stats fails to load: control holds them per business (G-35)", () => {
	assert.match(errors(taskType("gm.daily_review", { level: "L3" })), /gm\.daily_review: level is not a task-type field/);
	assert.match(errors(taskType("gm.daily_review", { stats: { runs: 100 } })), /gm\.daily_review: stats is not a task-type field/);
});

test("registry load checks the schemas, the playbook, the evaluation set against both schemas, and the name against the path", () => {
	assert.match(errors(taskType("gm.daily_review", { input: { type: "object", properties: {}, additionalProperties: true } })), /additionalProperties: false/);
	assert.match(errors(taskType("gm.daily_review", { input: { type: "object", properties: {}, additionalProperties: false, oneOf: [] } })), /oneOf is not in the task-type schema subset/);
	assert.match(errors(taskType("gm.daily_review", { playbook: "missing.md" })), /playbook missing\.md does not exist/);
	const bad = taskType("gm.daily_review", { eval_set: "bad.eval.json" });
	const r = loadRegistry(files(bad), context(files(bad), { "bad.eval.json": JSON.stringify({ pass_bps: 10000, cases: [{ name: "x", input: { business: "nope" }, accepted: true }] }) }));
	assert.ok(!r.ok && r.errors.some((e) => /case x: \$\.business does not match its pattern/.test(e)), JSON.stringify(r));
	const moved = loadRegistry([fileOf(taskType("gm.daily_review"), "gm/other.json")], context(files(taskType("gm.daily_review"))));
	assert.ok(!moved.ok && moved.errors.some((e) => /gm\/other\.json must be named gm\.other/.test(e)));
});

test("a case's replay states its world and the values its result must hold, and one that does not fit its task type fails to load (G-36)", () => {
	const load = (replay: unknown, o: Record<string, unknown> = {}, c: Record<string, unknown> = {}) => {
		const t = taskType("gm.daily_review", o);
		return loadRegistry(files(t), context(files(t), { "gm/daily_review.eval.json": evalSet([{ name: "one", input: { business: "biz_01JF0000000000000000000000" }, output: { summary: "ok" }, accepted: true, ...c, replay }]) }));
	};
	const expect = { summary: "ok" };
	const good = load({ briefing: "The venture is quiet.", answers: [{ tool: "query", of: "ticket", result: { ticket: null } }, { tool: "query", of: "venture", ask: { business: "biz_a" }, result: {} }, { tool: "query", refused: "not_found" }], expect });
	assert.ok(good.ok, JSON.stringify(good));
	assert.deepEqual(good.registry.types.get("gm.daily_review")!.eval_set.cases[0]!.replay, {
		briefing: "The venture is quiet.",
		answers: [{ tool: "query", of: "ticket", ask: {}, answer: { ok: true, result: { ticket: null } } }, { tool: "query", of: "venture", ask: { business: "biz_a" }, answer: { ok: true, result: {} } }, { tool: "query", of: null, ask: {}, answer: { ok: false, refused: "not_found", message: "not_found" } }],
		files: {},
		expect,
	});
	const bare = load(undefined);
	assert.ok(bare.ok && bare.registry.types.get("gm.daily_review")!.eval_set.cases[0]!.replay === null, "a case with none is for the registry's own check only");
	const sandboxed = { role: "worker", skill: "developer", sandbox: true, opens_with: "/pstack:poteto-mode" };
	const filed = load({ files: { "src/a.ts": "x" }, expect }, sandboxed);
	assert.ok(filed.ok, JSON.stringify(filed));
	// A reviewer judges the words of a result no fact decides. A check's type states what the check cannot see.
	assert.ok(load({ expect: {} }).ok);
	const checked = { acceptance: { kind: "check", check: "ticket.fix" } };
	const bad: [string, unknown, RegExp, Record<string, unknown>?][] = [
		["no expected value under a check", { expect: {} }, /names in expect/, checked],
		["no expect", {}, /names in expect/],
		["an ask that is no object", { expect, answers: [{ tool: "query", ask: "biz_a", result: {} }] }, /answer 0: ask holds fields/],
		["an expected value outside the result schema", { expect: { total: 1 } }, /expect .*total/],
		["an expected value the accepted output does not hold", { expect: { summary: "other" } }, /expects summary other than/],
		["an unknown field", { expect, world: 1 }, /has no world/],
		["an answer of a tool the type does not grant", { expect, answers: [{ tool: "decide", result: {} }] }, /answer 0 is of a tool the type grants/],
		["an answer to report", { expect, answers: [{ tool: "report", result: {} }] }, /never report/],
		["an answer that is a result and a refusal", { expect, answers: [{ tool: "query", result: {}, refused: "x" }] }, /a result or a refusal/],
		["files for a type with no sandbox", { expect, files: { "a.ts": "x" } }, /files are a sandboxed type's/],
		["a file outside the session's folder", { expect, files: { "../a.ts": "x" } }, /each a relative path/, sandboxed],
	];
	for (const [name, replay, why, o] of bad) {
		const r = load(replay, o);
		assert.ok(!r.ok && why.test(r.errors.join("\n")), `${name}: ${JSON.stringify(r.ok ? "loaded" : r.errors)}`);
	}
	// A case whose output is to be rejected still says what a good result holds.
	assert.ok(load({ expect: { summary: "other" } }, {}, { accepted: false }).ok);
});

test("L150: a case's expect may state part of a nested result, and is refused when the case's own output does not hold it", () => {
	const list = { type: "array", description: "x", items: object({ id: text(), score: text() }) };
	const o = { output: { kind: "fixture.result", schema: object({ summary: text(), of: object({ a: text(), b: text() }), list }) } };
	const output = { summary: "ok", of: { a: "1", b: "2" }, list: [{ id: "x", score: "9" }, { id: "y", score: "8" }] };
	const load = (expect: unknown) => {
		const t = taskType("gm.daily_review", o);
		const r = loadRegistry(files(t), context(files(t), { "gm/daily_review.eval.json": evalSet([{ name: "one", input: { business: "biz_01JF0000000000000000000000" }, output, accepted: true, replay: { expect } }]) }));
		return r.ok ? "ok" : r.errors.join();
	};
	for (const good of [{ of: { a: "1" } }, { list: [{ id: "x" }, { id: "y" }] }, { of: {}, list: [{}, {}] }]) assert.equal(load(good), "ok", JSON.stringify(good));
	for (const [bad, why] of [[{ of: { a: "2" } }, /expects of other/], [{ list: [{ id: "x" }] }, /expects list other/], [{ list: [{ id: "y" }, { id: "x" }] }, /expects list other/], [{ of: { c: "1" } }, /expect .*c/], [{ list: [{ id: 1 }, {}] }, /expect .*id/]] as const) assert.match(load(bad), why, JSON.stringify(bad));
	assert.equal(agrees({ a: null }, { b: undefined }), false, "a field the value lacks is no agreement");
	assert.equal(agrees([1], { 0: 1 }), false);
	assert.equal(agrees({ 0: 1, length: 1 }, [1]), false);
});

test("Unit: a hire whose task types name different skills is refused", () => {
	const r = registry(dev(), taskType("developer.review", { role: "worker", skill: "developer", sandbox: true, opens_with: "/pstack:poteto-mode" }), taskType("support.reply", { role: "worker", skill: "support" }));
	assert.deepEqual(checkHire(r, { skill: "developer", task_types: ["developer.fix", "developer.review"] }), { ok: true });
	const mixed = checkHire(r, { skill: "developer", task_types: ["developer.fix", "support.reply"] });
	assert.equal(mixed.ok, false);
	assert.equal((mixed as { reason: string }).reason, "skill_mismatch");
	assert.equal((checkHire(r, { skill: "support", task_types: ["support.reply", "nope.nope"] }) as { reason: string }).reason, "unknown_task_type");
	assert.equal((checkHire(r, { skill: "support", task_types: [] }) as { reason: string }).reason, "no_task_types");
});

test("whether a task type touches money or customer data comes from its schemas", () => {
	const refund = taskType("support.refund", {
		role: "worker",
		skill: "support",
		input: object({ business: text({ pattern: "^biz_[0-9A-HJKMNP-TV-Z]{26}$" }), customer_email: text({ "x-data-class": "customer_personal" }) }),
		output: { kind: "refund.draft", schema: object({ amount_cents: { type: "integer", minimum: 1, "x-data-class": "payment_reference", "x-money": true } }) },
		eval_set: "refund.eval.json",
	});
	const ctx = context(files(refund), { "refund.eval.json": JSON.stringify({ pass_bps: 10000, cases: [{ name: "one", input: { business: "biz_01JF0000000000000000000000", customer_email: "a@example.com" }, output: { amount_cents: 500 }, accepted: true }] }) });
	const r = loadRegistry(files(refund), ctx);
	assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
	assert.deepEqual(r.registry.types.get("support.refund")!.touches, { money: true, customer_data: true, data_classes: ["business_internal", "customer_personal", "payment_reference"] });
	assert.deepEqual(registry(taskType("gm.daily_review")).types.get("gm.daily_review")!.touches, { money: false, customer_data: false, data_classes: ["business_internal"] });
});

test("an adhoc task gets half the usual budget, and a reviewer model must accept it", () => {
	const r = registry(taskType("gm.daily_review"));
	assert.deepEqual(r.adhoc.budget, { calls: 10, tokens: 30000, usage_bps: 10 });
	assert.match(loadRegistry([fileOf({ ...ADHOC, acceptance: { kind: "check", check: "venture.daily_report" } }, "adhoc.json")], context([])).ok ? "" : "refused", /refused/);
});

// Whether a task type touches money or customer data fails closed (fix round 1, should-fix 1).
const refund = (input: unknown, output: unknown, o: Record<string, unknown> = {}) => taskType("support.refund", { role: "worker", skill: "support", input, output: { kind: "refund.draft", schema: output }, ...o });
const leaf = (type: string, dataClass: string, extra: Record<string, unknown> = {}) => ({ type, "x-data-class": dataClass, ...(type === "boolean" ? {} : { "x-money": false }), ...extra });
const note = object({ note: leaf("string", "business_internal") });

test("a schema field without a data class fails to load, so an unannotated customer field cannot pass as internal (G-35)", () => {
	// Probe M1: a plain customer_email.
	assert.match(errors(refund(object({ customer_email: { type: "string", "x-money": false } }), object({ amount_cents: leaf("integer", "payment_reference", { "x-money": true }) }))), /support\.refund: input\.customer_email names no data class/);
	assert.match(errors(refund(object({ ok: { type: "boolean" } }), note)), /input\.ok names no data class/);
	assert.match(errors(refund(note, object({ lines: { type: "array", items: { type: "integer", "x-money": true } } }))), /output\.schema\.lines\[\] names no data class/);
	// A data class belongs to a field, never to the object or list that holds it.
	assert.match(errors(refund({ ...note, "x-data-class": "business_internal" }, note)), /x-data-class is not in the task-type schema subset for object/);
});

test("an integer or a string without an explicit x-money fails to load, and x-money true on either touches money (G-35)", () => {
	// Probe M1's plain amount, and probe M5's amount carried as a pattern string.
	assert.match(errors(refund(note, object({ amount_cents: { type: "integer", "x-data-class": "payment_reference", minimum: 1 } }))), /output\.schema\.amount_cents does not say whether it is money/);
	assert.match(errors(refund(object({ amount: { type: "string", "x-data-class": "business_internal", pattern: "^[0-9]+\\.[0-9]{2}$" } }), note)), /input\.amount does not say whether it is money/);
	assert.match(errors(refund(object({ note: leaf("string", "business_internal", { "x-money": "yes" }) }), note)), /input\.note\.x-money is true or false/);
	const amount = refund(object({ amount: leaf("string", "business_internal", { "x-money": true }) }), note, { eval_set: "r.eval.json" });
	const r = loadRegistry(files(amount), context(files(amount), { "r.eval.json": JSON.stringify({ pass_bps: 10000, cases: [{ name: "one", input: { amount: "5.00" } }] }) }));
	assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
	assert.equal(r.registry.types.get("support.refund")!.touches.money, true);
});

test("an amount inside a list of objects touches money, in the input and in the output (probe A3)", () => {
	const lines = { type: "array", items: object({ sku: leaf("string", "business_internal"), amount_cents: leaf("integer", "business_internal", { "x-money": true }) }), maxItems: 10 };
	const ctx = (t: Record<string, unknown>) => context(files(t), { "r.eval.json": JSON.stringify({ pass_bps: 10000, cases: [{ name: "one", input: { business: "x" } }] }) });
	for (const [where, input, output] of [
		["output", object({ business: text() }), object({ lines })],
		["input", object({ business: text(), lines }, ["business"]), note],
	] as const) {
		const t = refund(input, output, { eval_set: "r.eval.json" });
		const r = loadRegistry(files(t), ctx(t));
		assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
		assert.equal(r.registry.types.get("support.refund")!.touches.money, true, where);
	}
});

test("a task type granted a tool that can move money touches money whatever its schemas say (G-35)", () => {
	// submit will create ledger corrections and change plans (docs/spec/06-agents-and-models.md#runtime-contract).
	for (const tool of ["request_action", "decide", "submit"]) assert.equal(registry(taskType("support.reply", { role: "worker", skill: "support", tools: ["query", "report", tool] })).types.get("support.reply")!.touches.money, true, tool);
	assert.equal(registry(taskType("support.reply", { role: "worker", skill: "support", tools: ["query", "report", "propose_improvement"] })).types.get("support.reply")!.touches.money, false);
});

test("a schema keyword that names an Object.prototype member never passes or crashes load (should-fix 7)", () => {
	// Probe S2: required names an inherited key.
	assert.match(errors(taskType("gm.daily_review", { input: { ...object({}), required: ["toString"] } })), /input\.required names a property it does not define/);
	assert.match(errors(taskType("gm.daily_review", { input: { type: "constructor" } })), /input\.type must be one of/);
});

test("a pattern that is not a regular expression fails load, naming its file (nit N3)", () => {
	assert.match(errors(taskType("gm.daily_review", { input: object({ business: text({ pattern: "(" }) }) })), /gm\.daily_review: input\.business\.pattern is not a regular expression/);
});

test("a person acceptance names a person's role, never an identity an agent runs as (nit N1)", () => {
	assert.match(errors(taskType("gm.daily_review", { acceptance: { kind: "person", role: "gm" } })), /gm\.daily_review: acceptance\.role gm is an agent identity/);
	assert.match(errors(taskType("gm.daily_review", { acceptance: { kind: "person", role: "worker" } })), /acceptance\.role worker is an agent identity/);
	for (const role of ["owner", "counsel"]) assert.deepEqual(registry(taskType("gm.daily_review", { acceptance: { kind: "person", role } })).types.get("gm.daily_review")!.acceptance, { kind: "person", role });
});

test("a person acceptance names a person role exactly: owner or counsel (rv2 nit 1)", () => {
	// A misspelled role, or an agent role whose skill runs under another identity, would leave its tasks never done.
	for (const role of ["ownr", "Owner", " owner", "owner ", "qa", "review-board", "builders"]) {
		const e = errors(taskType("gm.daily_review", { acceptance: { kind: "person", role } }));
		assert.ok(e.includes(`gm.daily_review: acceptance.role ${JSON.stringify(role)} is not a person role: owner or counsel`), e);
	}
});

test("L143: a task type's web names sites and searches of the company's list and a number of reads, is read with query, and is none when absent", () => {
	const web = { hosts: ["docs.stripe.com"], searches: ["ecfr"], reads: 5 };
	const made = (o: object) => {
		const raw = taskType("gm.daily_review", o as Record<string, unknown>);
		const r = loadRegistry([...files(raw), fileOf(ADHOC, "adhoc.json")], context([...files(raw), fileOf(ADHOC, "adhoc.json")]));
		return r.ok ? r.registry : r.errors.join("\n");
	};
	const r = made({ web });
	assert.ok(typeof r === "object", String(r));
	assert.deepEqual([r.types.get("gm.daily_review")!.web, r.adhoc.type({ role: "gm", skill: "gm" }).web], [web, null]);
	const plain = made({});
	assert.ok(typeof plain === "object" && plain.types.get("gm.daily_review")!.web === null);
	for (const [bad, why] of [
		[{ web: "docs.stripe.com" }, /web is not an object/],
		[{ web: { ...web, reads: 0 } }, /web\.reads is not a positive whole number/],
		[{ web: { hosts: [], searches: [] } }, /web has hosts, searches and reads/],
		[{ web: { ...web, hosts: "docs.stripe.com" } }, /web\.hosts is a list of names/],
		[{ web: { ...web, hosts: ["example.com"] } }, /web\.hosts names example\.com/],
		[{ web: { ...web, searches: ["everything"] } }, /web\.searches names everything/],
		[{ web, tools: ["report"] }, /web is read with query/],
	] as const)
		assert.match(String(made(bad)), why);
});

// G-36: the evaluation key covers a task type's content, not only its name.
const hashOf = (raw: Record<string, unknown>, extra: Record<string, string> = {}) => {
	const r = loadRegistry(files(raw), context(files(raw), extra));
	assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
	return r.registry.types.get(String(raw.name))!.sha256;
};

test("G-36: a task type's content hash covers its file with both schemas, its playbook and its evaluation set, each with its path", () => {
	const base = taskType("gm.daily_review");
	const was = hashOf(base);
	assert.match(was, /^[0-9a-f]{64}$/);
	assert.equal(hashOf(taskType("gm.daily_review")), was, "the same files give the same hash");
	const changed: [string, string][] = [
		["the input schema", hashOf(taskType("gm.daily_review", { input: object({ business: text({ pattern: "^biz_[0-9A-HJKMNP-TV-Z]{26}$", maxLength: 30 }) }) }))],
		["the output schema", hashOf(taskType("gm.daily_review", { output: { kind: "fixture.result", schema: object({ summary: text({ maxLength: 199 }) }) } }))],
		["the budget", hashOf(taskType("gm.daily_review", { budget: { calls: 21, tokens: 60000, usage_bps: 20 } }))],
		["the acceptance", hashOf(taskType("gm.daily_review", { acceptance: { kind: "reviewer", tier: "frontier" } }))],
		["the playbook", hashOf(base, { "gm/daily_review.md": "# Playbook, edited\n" })],
		["the evaluation set", hashOf(base, { "gm/daily_review.eval.json": evalSet().replace("10000", "9000") })],
		["the playbook's path, with the same text", hashOf(taskType("gm.daily_review", { playbook: "gm/other.md" }), { "gm/other.md": "# Playbook\n" })],
		["the evaluation set's path, with the same text", hashOf(taskType("gm.daily_review", { eval_set: "gm/other.eval.json" }), { "gm/other.eval.json": evalSet() })],
	];
	const same = changed.filter(([, k]) => k === was).map(([what]) => what);
	assert.deepEqual(same, [], `the hash stays the same when these change: ${same.join(", ")}`);
	assert.equal(new Set(changed.map(([, k]) => k)).size, changed.length);
});

test("G-36: adhoc's content hash covers adhoc.json and adhoc.md, and is the same under every skill that takes adhoc work", () => {
	const of = (adhoc: Record<string, unknown>, extra: Record<string, string> = {}) => {
		const r = loadRegistry([fileOf(adhoc, "adhoc.json")], context([], extra));
		assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
		return r.registry.adhoc;
	};
	const a = of(ADHOC);
	const was = a.type({ role: "gm", skill: "gm" }).sha256;
	assert.match(was, /^[0-9a-f]{64}$/);
	assert.equal(a.type({ role: "worker", skill: "support" }).sha256, was);
	assert.notEqual(of({ ...ADHOC, usual_budget: { calls: 22, tokens: 60000, usage_bps: 20 } }).type({ role: "gm", skill: "gm" }).sha256, was, "adhoc.json");
	assert.notEqual(of(ADHOC, { "adhoc.md": "# Ad hoc work, edited\n" }).type({ role: "gm", skill: "gm" }).sha256, was, "adhoc.md");
});

test("SF1: a task type's priority class is the one its file declares, else P2, and adhoc's is P2; a task may take a lower class, never a higher one", () => {
	const r = registry(taskType("gm.daily_review", { priority: "P1" }), taskType("gm.weekly"));
	const daily = r.types.get("gm.daily_review")!;
	assert.deepEqual([daily.priority, r.types.get("gm.weekly")!.priority, r.adhoc.type({ role: "gm", skill: "gm" }).priority], ["P1", "P2", "P2"]);
	assert.match(errors(taskType("gm.daily_review", { priority: "P5" })), /gm\.daily_review: priority must be one of P0, P1, P2, P3/);
	assert.match(errors(taskType("gm.daily_review", { priority: null })), /gm\.daily_review: priority must be one of P0, P1, P2, P3/);
	assert.deepEqual(taskClass(daily, undefined), { ok: true, priority: "P1" });
	assert.deepEqual(taskClass(daily, "P1"), { ok: true, priority: "P1" });
	assert.deepEqual(taskClass(daily, "P3"), { ok: true, priority: "P3" });
	for (const [asked, reason] of [["P0", "priority_above_type"], ["P9", "bad_priority"], [null, "bad_priority"]] as const) assert.equal((taskClass(daily, asked) as { reason?: string }).reason, reason, String(asked));
});
