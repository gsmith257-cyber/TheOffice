// The task-type registry (docs/spec/14-operating-loop.md#task-types, build plan PR-12a). A task-type file in
// `task-types/` holds the definition only: control keeps each task type's level and stats per business (G-35). Load is
// all or nothing: one bad file fails it, so no run starts from a half-loaded registry. The file reader, the role skills
// and the agent tools come in through Context, so this stays pure.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DataClass } from "../authority/kinds.ts";
import { CHECKS } from "./accept.ts";
import { isFilePath } from "../library/library.ts";
import { BadSchema, holds, isObj, parseSchema, partial, type Schema, validate } from "./schema.ts";
import { badAccess, type WebAccess } from "../web/sites.ts";

export const TIERS = ["small", "fast", "strong", "frontier"] as const;
export type Tier = (typeof TIERS)[number];
// The company library's kinds (docs/spec/19-company-library.md, spec/library/library.ts).
export const REUSABLE_KINDS = ["legal", "brand", "design", "code", "infra", "vendor", "support"] as const;
// The command a development session opens with (G-80).
export const POTETO_MODE = "/pstack:poteto-mode";

// The scheduler's priority classes, most urgent first (docs/spec/14-operating-loop.md#scheduling-and-usage).
export const PRIORITIES = ["P0", "P1", "P2", "P3"] as const;
export type Priority = (typeof PRIORITIES)[number];

export type Budget = { calls: number; tokens: number; usage_bps: number };
// How a result is accepted: a named deterministic check in accept.ts, a reviewer model of a tier, or a person.
export type Acceptance = { kind: "check"; check: string } | { kind: "reviewer"; tier: Tier } | { kind: "person"; role: string };
// What a replay of a case gives the session (packages/runner/replay.ts): the briefing's sections after the task's input,
// what each of its granted tools answers, the files in a sandboxed session's repository, and the values its result must hold.
// An answer's `ask` names fields its call must hold, so a case can answer one venture's view and refuse another's.
// A case without one tests the acceptance check only, and no session runs it.
export type CaseAnswer = { tool: string; of: string | null; ask: Readonly<Record<string, unknown>>; answer: { ok: true; result: unknown } | { ok: false; refused: string; message: string } };
export type CaseReplay = { briefing: string | null; answers: readonly CaseAnswer[]; files: Readonly<Record<string, string>>; expect: Readonly<Record<string, unknown>> };
export type EvalCase = { name: string; input: unknown; output: unknown; accepted: boolean | null; replay: CaseReplay | null };
export type EvalSet = { file: string; pass_bps: number; cases: readonly EvalCase[] };

export type TaskType = {
	name: string;
	// The role identity that runs it, which must be in the skill's runs_as.
	role: string;
	skill: string;
	// The command a session opens with: /pstack:poteto-mode for development work, or null.
	opens_with: string | null;
	sandbox: boolean;
	reusable_kind: (typeof REUSABLE_KINDS)[number] | null;
	tier: Tier;
	// The most urgent class its tasks open in: the file's `priority`, else P2. adhoc's is P2.
	priority: Priority;
	budget: Budget;
	// The agent tools its runs are granted.
	tools: readonly string[];
	// The public sites and searches its runs may read through `query`, and how many reads one task has, or null for none.
	web: WebAccess | null;
	input: Schema;
	// The report kind its result is attached as, and that report body's schema.
	// `text` is the schema as a session reads it in its briefing: as the file writes it, less the marks only code reads.
	output: { kind: string; schema: Schema; text: string };
	acceptance: Acceptance;
	eval_set: EvalSet;
	playbook: { file: string; text: string };
	// From the schemas' annotations, never declared.
	touches: { money: boolean; customer_data: boolean; data_classes: readonly DataClass[] };
	adhoc: boolean;
	// G-36: the SHA-256 over the task type's files as loaded, each path with its text, in this order: its own file, which
	// holds both schemas, then its playbook, then its evaluation set. The runner's evaluation key includes it.
	sha256: string;
};

// Work that fits no task type: half the usual budget, and a reviewer model accepts every result.
export type Adhoc = { budget: Budget; type(x: { role: string; skill: string; description?: string }): TaskType };
export type Registry = { types: ReadonlyMap<string, TaskType>; adhoc: Adhoc };

// A task-type file's path under task-types/ and its text, which load parses and hashes.
export type TaskTypeFile = { path: string; text: string };
export type SkillInfo = { name: string; runs_as: readonly string[]; uses: readonly string[]; tier: string };
export type Context = {
	// roles/<name>/SKILL.md's frontmatter, or null when roles/ has no such skill.
	skill(name: string): SkillInfo | null;
	// Every role identity a skill in roles/ runs as. A person's acceptance names none of them.
	agents: readonly string[];
	// The command a pinned third-party skill is invoked with (roles/third-party.json), or null.
	invoke(thirdParty: string): string | null;
	tools: readonly string[];
	// A file under task-types/, or null.
	read(path: string): string | null;
};

const FIELDS = ["name", "role", "skill", "opens_with", "sandbox", "reusable_kind", "tier", "priority", "budget", "tools", "web", "input", "output", "acceptance", "eval_set", "playbook"];
const ADHOC_FIELDS = ["name", "usual_budget", "tools", "acceptance", "output", "playbook"];
const CUSTOMER = new Set<DataClass>(["customer_personal", "payment_reference"]);
// The agent tools that never move money. Every other tool can, so a task type granted one touches money whatever its
// schemas say: request_action and decide reach authority, and submit will create ledger corrections and change plans
// (docs/spec/06-agents-and-models.md#runtime-contract).
const NO_MONEY_TOOLS: readonly string[] = ["query", "report", "consult", "propose_claim", "propose_improvement"];
// The people who accept a task type's results: the owner (docs/spec/04-authority.md#roles-at-launch) and counsel
// (docs/spec/11-legal-compliance.md). Any other name, a misspelling included, would leave its tasks never done.
const PERSON_ROLES: readonly string[] = ["owner", "counsel"];
const NAME = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

class Bad extends Error {}
const need = (ok: unknown, message: string): void => {
	if (!ok) throw new Bad(message);
};
const oneOf = <T extends string>(v: unknown, all: readonly T[], at: string): T => (need(all.includes(v as T), `${at} must be one of ${all.join(", ")}`), v as T);
const count = (v: unknown, at: string) => (need(Number.isSafeInteger(v) && (v as number) > 0, `${at} is not a positive whole number`), v as number);
const schema = (v: unknown, at: string): Schema => {
	try {
		return parseSchema(v, at);
	} catch (e) {
		throw e instanceof BadSchema ? new Bad(e.message) : e;
	}
};
function budget(v: unknown, at: string): Budget {
	need(isObj(v), `${at} is not an object`);
	const b = v as Record<string, unknown>;
	need(Object.keys(b).sort().join() === "calls,tokens,usage_bps", `${at} has calls, tokens and usage_bps`);
	return { calls: count(b.calls, `${at}.calls`), tokens: count(b.tokens, `${at}.tokens`), usage_bps: count(b.usage_bps, `${at}.usage_bps`) };
}
function acceptance(v: unknown, checks: readonly string[], ctx: Context): Acceptance {
	need(isObj(v), "acceptance is not an object");
	const a = v as Record<string, unknown>;
	if (a.kind === "check") return (need(checks.includes(a.check as string), `acceptance.check must be one of ${checks.join(", ")}`), { kind: "check", check: a.check as string });
	if (a.kind === "reviewer") return { kind: "reviewer", tier: oneOf(a.tier, TIERS, "acceptance.tier") };
	if (a.kind === "person") {
		need(typeof a.role === "string" && a.role, "acceptance.role names the person's role");
		need(!ctx.agents.includes(a.role as string), `acceptance.role ${String(a.role)} is an agent identity: a person accepts, such as the owner`);
		need(PERSON_ROLES.includes(a.role as string), `acceptance.role ${JSON.stringify(a.role)} is not a person role: ${PERSON_ROLES.join(" or ")}`);
		return { kind: "person", role: a.role as string };
	}
	throw new Bad("acceptance.kind must be check, reviewer or person");
}
function tools(v: unknown, ctx: Context): string[] {
	need(Array.isArray(v) && v.length, "tools is a non-empty list");
	for (const t of v as unknown[]) need(ctx.tools.includes(t as string), `${String(t)} is not an agent tool`);
	return v as string[];
}
function web(v: unknown, granted: readonly string[]): WebAccess {
	need(isObj(v), "web is not an object");
	const w = v as Record<string, unknown>;
	const names = (k: string) => (need(Array.isArray(w[k]) && (w[k] as unknown[]).every((x) => typeof x === "string"), `web.${k} is a list of names`), w[k] as string[]);
	need(Object.keys(w).sort().join() === "hosts,reads,searches", "web has hosts, searches and reads");
	need(granted.includes("query"), "web is read with query, which tools does not grant");
	const access = { hosts: names("hosts"), searches: names("searches"), reads: count(w.reads, "web.reads") };
	const why = badAccess(access);
	need(why === null, String(why));
	return access;
}
const plain = (v: unknown): unknown => (Array.isArray(v) ? v.map(plain) : isObj(v) ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (k.startsWith("x-") ? [] : [[k, plain(x)]]))) : v);
function output(v: unknown) {
	need(isObj(v), "output is not an object");
	const o = v as Record<string, unknown>;
	need(typeof o.kind === "string" && /^[a-z_]+(\.[a-z_]+)*$/.test(o.kind), "output.kind is a dotted lower-case report kind");
	return { kind: o.kind as string, schema: schema(o.schema, "output.schema"), text: JSON.stringify(plain(o.schema)) };
}
function playbook(v: unknown, ctx: Context) {
	need(typeof v === "string" && v.endsWith(".md"), "playbook names a Markdown file");
	const text = ctx.read(v as string);
	need(text?.trim(), `playbook ${String(v)} does not exist or is empty`);
	return { file: v as string, text: text as string };
}
function touches(input: Schema, out: Schema, granted: readonly string[]): TaskType["touches"] {
	const [a, b] = [holds(input), holds(out)];
	const classes = [...new Set([...a.dataClasses, ...b.dataClasses])].sort();
	return { money: a.money || b.money || granted.some((t) => !NO_MONEY_TOOLS.includes(t)), customer_data: classes.some((c) => CUSTOMER.has(c)), data_classes: classes };
}
const contentHash = (files: readonly (readonly [path: string, text: string])[]) => createHash("sha256").update(JSON.stringify(files)).digest("hex");

// The type a task's row names: a registered one, or adhoc work's, under the role and skill that took it. Null when the
// registry holds it no longer.
export const typeNamed = (r: Registry, name: string, adhoc: { role: string; skill: string } | null): TaskType | null => (name === "adhoc" && adhoc ? r.adhoc.type(adhoc) : (r.types.get(name) ?? null));

// Why a report is not the type's result, or null when it fits or is of another kind, such as a challenge's evidence. A
// session reads each way it breaks the schema, up to ten.
export function badReport(t: Pick<TaskType, "output">, kind: string, body: unknown): string | null {
	const bad = kind === t.output.kind ? validate(t.output.schema, body) : [];
	return bad.length ? `the body does not fit your report's schema: ${bad.slice(0, 10).join("; ")}` : null;
}

// Whether a value holds what a case states of it: every field an object states, the same number of items in a list, each
// holding what its own states, and any other value the same.
export function agrees(got: unknown, want: unknown): boolean {
	if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((w, i) => agrees(got[i], w));
	if (isObj(want)) return isObj(got) && Object.entries(want).every(([k, w]) => Object.hasOwn(got, k) && agrees(got[k], w));
	return isDeepStrictEqual(got, want);
}

// A case's replay. Its `expect` fits the output schema's own fields, and agrees with the case's output when that output
// is an accepted one, so a replay never asks a session for a result the case itself does not hold. It may state nothing
// only where a reviewer or a person judges the result, such as an idea card's words.
function caseReplay(v: unknown, c: Record<string, unknown>, t: Pick<TaskType, "output" | "tools" | "sandbox" | "acceptance">): CaseReplay {
	const at = `eval_set case ${String(c.name)}: its replay`;
	need(isObj(v), `${at} is an object`);
	const r = v as Record<string, unknown>;
	const other = Object.keys(r).filter((k) => !["briefing", "answers", "files", "expect"].includes(k));
	need(!other.length, `${at} has no ${other.join(", ")}`);
	need(isObj(r.expect) && (t.acceptance.kind !== "check" || Object.keys(r.expect).length), `${at} names in expect the values its result must hold`);
	const expect = r.expect as Record<string, unknown>;
	const bad = validate(partial(t.output.schema), expect);
	need(!bad.length, `${at}'s expect ${bad.join("; ")}`);
	if (c.accepted === true)
		for (const [k, want] of Object.entries(expect)) need(agrees((c.output as Record<string, unknown>)[k], want), `${at} expects ${k} other than the case's accepted output has it`);
	need(r.briefing === undefined || (typeof r.briefing === "string" && r.briefing), `${at}'s briefing is text`);
	need(r.files === undefined || (t.sandbox && isObj(r.files) && Object.entries(r.files).every(([p, x]) => isFilePath(p) && typeof x === "string")), `${at}'s files are a sandboxed type's, each a relative path with its text`);
	need(r.answers === undefined || Array.isArray(r.answers), `${at}'s answers are a list`);
	const answers = ((r.answers ?? []) as unknown[]).map((a, i): CaseAnswer => {
		need(isObj(a) && typeof a.tool === "string" && a.tool !== "report" && t.tools.includes(a.tool), `${at}'s answer ${i} is of a tool the type grants, and never report`);
		const x = a as Record<string, unknown>;
		need(x.of === undefined || typeof x.of === "string", `${at}'s answer ${i}: of is a view or a kind`);
		need(x.ask === undefined || isObj(x.ask), `${at}'s answer ${i}: ask holds fields of the call it answers`);
		need(Object.hasOwn(x, "result") !== Object.hasOwn(x, "refused"), `${at}'s answer ${i} holds a result or a refusal`);
		return { tool: x.tool as string, of: (x.of as string | undefined) ?? null, ask: (x.ask ?? {}) as Record<string, unknown>, answer: Object.hasOwn(x, "result") ? { ok: true, result: x.result } : { ok: false, refused: String(x.refused), message: String(x.message ?? x.refused) } };
	});
	return { briefing: (r.briefing as string | undefined) ?? null, answers, files: (r.files ?? {}) as Record<string, string>, expect };
}

// The evaluation set: held-out inputs, each with the output it expects and whether that output is accepted. Every case
// must fit the schemas, and when the task type is accepted by a deterministic check, the check must agree with it.
function evalSet(v: unknown, text: string | null, t: Pick<TaskType, "input" | "output" | "tools" | "sandbox" | "acceptance">): EvalSet {
	need(text, `eval_set ${String(v)} does not exist`);
	let raw: unknown;
	try {
		raw = JSON.parse(text as string);
	} catch {
		throw new Bad(`eval_set ${String(v)} is not JSON`);
	}
	need(isObj(raw) && Array.isArray(raw.cases) && raw.cases.length, `eval_set ${String(v)} holds a non-empty list of cases`);
	const r = raw as { pass_bps: unknown; cases: unknown[] };
	need(Number.isSafeInteger(r.pass_bps) && (r.pass_bps as number) > 0 && (r.pass_bps as number) <= 10_000, "eval_set.pass_bps is between 1 and 10000");
	const cases = r.cases.map((c, i): EvalCase => {
		need(isObj(c) && typeof c.name === "string" && c.name, `eval_set case ${i} has a name`);
		const x = c as Record<string, unknown>;
		const bad = validate(t.input, x.input);
		need(!bad.length, `eval_set case ${String(x.name)}: ${bad.join("; ")}`);
		need(x.accepted === undefined || typeof x.accepted === "boolean", `eval_set case ${String(x.name)}: accepted is true or false`);
		if (x.output !== undefined && x.accepted !== false) {
			const out = validate(t.output.schema, x.output);
			need(!out.length, `eval_set case ${String(x.name)}: its output ${out.join("; ")}`);
		}
		return { name: x.name as string, input: x.input, output: x.output ?? null, accepted: (x.accepted as boolean | undefined) ?? null, replay: x.replay === undefined ? null : caseReplay(x.replay, x, t) };
	});
	return { file: v as string, pass_bps: r.pass_bps as number, cases };
}

function taskType(path: string, text: string, raw: unknown, ctx: Context, checks: readonly string[]): TaskType {
	need(isObj(raw), "the file is not a JSON object");
	const f = raw as Record<string, unknown>;
	for (const k of Object.keys(f)) need(FIELDS.includes(k), `${k} is not a task-type field${k === "level" || k === "stats" ? ": control keeps it per business (G-35)" : ""}`);
	need(typeof f.name === "string" && NAME.test(f.name), "name is <area>.<task>, lower case");
	need(path === `${(f.name as string).replace(".", "/")}.json`, `${path} must be named ${path.replace(/\.json$/, "").replace("/", ".")}`);
	// G-67: every task type names one skill that roles/ holds, and its role may run it.
	need(typeof f.skill === "string" && f.skill, "skill is missing: every task type names one role skill");
	const skill = ctx.skill(f.skill as string);
	if (!skill) throw new Bad(`skill ${String(f.skill)} is not in roles/`);
	need(typeof f.role === "string" && skill.runs_as.includes(f.role), `${String(f.role)} is not in the runs_as of ${skill.name}`);
	// G-80: development work opens with poteto-mode, and a session opens only with a command of a skill it loads.
	if (skill.uses.includes("pstack")) need(f.opens_with === POTETO_MODE, `a development task type opens with ${POTETO_MODE}`);
	need(f.opens_with === null || skill.uses.some((u) => ctx.invoke(u) === f.opens_with), `opens_with ${String(f.opens_with)} is not the command of a third-party skill ${skill.name} uses`);
	need(typeof f.sandbox === "boolean", "sandbox is true or false");
	const input = schema(f.input, "input");
	const out = output(f.output);
	const granted = tools(f.tools, ctx);
	const t = {
		name: f.name as string,
		role: f.role as string,
		skill: skill.name,
		opens_with: f.opens_with as string | null,
		sandbox: f.sandbox as boolean,
		reusable_kind: f.reusable_kind === null ? null : oneOf(f.reusable_kind, REUSABLE_KINDS, "reusable_kind"),
		tier: oneOf(f.tier, TIERS, "tier"),
		priority: "priority" in f ? oneOf(f.priority, PRIORITIES, "priority") : "P2",
		budget: budget(f.budget, "budget"),
		tools: granted,
		web: f.web === undefined ? null : web(f.web, granted),
		input,
		output: out,
		acceptance: acceptance(f.acceptance, checks, ctx),
		playbook: playbook(f.playbook, ctx),
		touches: touches(input, out.schema, granted),
		adhoc: false,
	};
	need(typeof f.eval_set === "string" && f.eval_set.endsWith(".eval.json"), "eval_set names a .eval.json file");
	const evalText = ctx.read(f.eval_set as string);
	const evals = evalSet(f.eval_set, evalText, t);
	return { ...t, eval_set: evals, sha256: contentHash([[path, text], [t.playbook.file, t.playbook.text], [evals.file, evalText as string]]) };
}

// adhoc has no evaluation set, so its content hash covers adhoc.json and its playbook only.
function adhocRules(text: string, raw: unknown, ctx: Context): Omit<Adhoc, "type"> & { base: Omit<TaskType, "name" | "role" | "skill" | "opens_with" | "sandbox" | "tier" | "eval_set"> } {
	need(isObj(raw), "adhoc.json is not a JSON object");
	const f = raw as Record<string, unknown>;
	for (const k of Object.keys(f)) need(ADHOC_FIELDS.includes(k), `${k} is not an adhoc field`);
	need(f.name === "adhoc", "adhoc.json names adhoc");
	const usual = budget(f.usual_budget, "usual_budget");
	const accept = acceptance(f.acceptance, [], ctx);
	need(accept.kind === "reviewer", "a reviewer model accepts every adhoc result");
	const input = schema({ type: "object", properties: { description: { type: "string", maxLength: 500, "x-data-class": "business_internal", "x-money": false } }, required: ["description"], additionalProperties: false }, "input");
	const out = output(f.output);
	const granted = tools(f.tools, ctx);
	const half = (n: number) => Math.max(1, Math.floor(n / 2));
	const b = { calls: half(usual.calls), tokens: half(usual.tokens), usage_bps: half(usual.usage_bps) };
	const book = playbook(f.playbook, ctx);
	const sha256 = contentHash([["adhoc.json", text], [book.file, book.text]]);
	return { budget: b, base: { reusable_kind: null, priority: "P2", budget: b, tools: granted, web: null, input, output: out, acceptance: accept, playbook: book, touches: touches(input, out.schema, granted), adhoc: true, sha256 } };
}

export function loadRegistry(files: readonly TaskTypeFile[], ctx: Context, checks: readonly string[] = Object.keys(CHECKS)): { ok: true; registry: Registry } | { ok: false; errors: string[] } {
	const errors: string[] = [];
	const types = new Map<string, TaskType>();
	let adhoc: ReturnType<typeof adhocRules> | null = null;
	for (const f of files) {
		let raw: unknown = null;
		try {
			raw = JSON.parse(f.text);
		} catch {
			// Not JSON: the file's checks refuse it below as not a JSON object.
		}
		const at = isObj(raw) && typeof raw.name === "string" ? raw.name : f.path;
		try {
			if (f.path === "adhoc.json") adhoc = adhocRules(f.text, raw, ctx);
			else {
				const t = taskType(f.path, f.text, raw, ctx, checks);
				need(!types.has(t.name), `${t.name} is defined twice`);
				types.set(t.name, t);
			}
		} catch (e) {
			if (!(e instanceof Bad)) throw e;
			errors.push(`${at}: ${e.message}`);
		}
	}
	// A deterministic check must agree with every evaluation case that gives an output and its verdict.
	for (const t of types.values())
		if (t.acceptance.kind === "check")
			for (const c of t.eval_set.cases.filter((c) => c.output !== null && c.accepted !== null && !validate(t.output.schema, c.output).length)) {
				const reason = CHECKS[t.acceptance.check]!(c.input, c.output, { types });
				if ((reason === null) !== c.accepted) errors.push(`${t.name}: eval_set case ${c.name} expects ${c.accepted ? "accepted" : "rejected"}, and the check ${reason === null ? "accepts it" : `rejects it: ${reason}`}`);
			}
	if (!adhoc && !errors.length) errors.push("adhoc.json: the adhoc rules are missing");
	if (errors.length || !adhoc) return { ok: false, errors };
	const rules = adhoc;
	// An adhoc task runs under the skill and role that take it, on the skill's default tier.
	const type: Adhoc["type"] = ({ role, skill: name }) => {
		const skill = ctx.skill(name);
		if (!skill) throw new Error(`adhoc: skill ${name} is not in roles/`);
		if (!skill.runs_as.includes(role)) throw new Error(`adhoc: ${role} is not in the runs_as of ${name}`);
		const opens = skill.uses.includes("pstack") ? POTETO_MODE : null;
		return { ...rules.base, name: "adhoc", role, skill: name, opens_with: opens, sandbox: opens !== null, tier: oneOf(skill.tier, TIERS, `${name}'s tier`), eval_set: { file: "", pass_bps: 10_000, cases: [] } };
	};
	return { ok: true, registry: { types, adhoc: { budget: rules.budget, type } } };
}

// A task's priority class (docs/spec/14-operating-loop.md#scheduling-and-usage): its task type's, or a lower one the
// caller asks for, never a higher one. So only a P0 task type opens P0 work, which no per-role cap refuses.
export function taskClass(t: Pick<TaskType, "name" | "priority">, asked: unknown): { ok: true; priority: Priority } | { ok: false; reason: "bad_priority" | "priority_above_type"; message: string } {
	if (asked === undefined) return { ok: true, priority: t.priority };
	if (!PRIORITIES.includes(asked as Priority)) return { ok: false, reason: "bad_priority", message: `${String(asked)} is not a priority class` };
	const p = asked as Priority;
	return PRIORITIES.indexOf(p) < PRIORITIES.indexOf(t.priority) ? { ok: false, reason: "priority_above_type", message: `${t.name} opens at ${t.priority} or lower, not ${p}` } : { ok: true, priority: p };
}

// A hire names one skill, and every task type in it must name that skill (docs/spec/06-agents-and-models.md#hiring-workers).
export function checkHire(r: Registry, h: { skill: string; task_types: readonly string[] }): { ok: true } | { ok: false; reason: "no_task_types" | "unknown_task_type" | "skill_mismatch"; message: string } {
	if (!h.task_types.length) return { ok: false, reason: "no_task_types", message: "a hire names its task types" };
	const unknown = h.task_types.filter((t) => !r.types.has(t));
	if (unknown.length) return { ok: false, reason: "unknown_task_type", message: `not registered: ${unknown.join(", ")}` };
	const other = h.task_types.filter((t) => r.types.get(t)!.skill !== h.skill);
	if (other.length) return { ok: false, reason: "skill_mismatch", message: `the hire names skill ${h.skill}, and ${other.map((t) => `${t} names ${r.types.get(t)!.skill}`).join(", ")}` };
	return { ok: true };
}

