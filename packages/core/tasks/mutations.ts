// Breaks one task-type rule at a time in a temporary copy of packages/core, and checks that the task tests fail on
// each: at least one per build plan PR-12a Unit item, and G-34's and G-35's rules.
//   node packages/core/tasks/mutations.ts
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails } from "../mutants.ts";

const run = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "../../..");

type Mutation = [name: string, file: "accept.ts" | "registry.ts" | "ladder.ts" | "adhoc.ts" | "schema.ts", from: string, to: string];

const mutations: Mutation[] = [
	["Unit 1: a result is judged without its output schema", "accept.ts", 'if (bad.length) return { via: "schema", accepted: false, reason: bad.join("; ") };', ""],
	["Unit 1: an extra output field is allowed", "schema.ts", ": [`${at}.${k} is not allowed`]", ": []"],
	["Unit 2: a task type may name no skill", "registry.ts", 'need(typeof f.skill === "string" && f.skill, "skill is missing: every task type names one role skill");', ""],
	["Unit 2: a skill missing from roles/ loads", "registry.ts", "if (!skill) throw new Bad(`skill ${String(f.skill)} is not in roles/`);", 'if (!skill) return { name: "", touches: {} } as never;'],
	["Unit 2: a development task type may open without poteto-mode", "registry.ts", 'if (skill.uses.includes("pstack")) need(', "if (false) need("],
	["Unit 3: a hire may mix skills", "registry.ts", 'if (other.length) return { ok: false, reason: "skill_mismatch"', 'if (false) return { ok: false, reason: "skill_mismatch"'],
	["Unit 4: L2 after 19 runs", "ladder.ts", "n.runs < p.l2_min_runs", "n.runs < p.l2_min_runs - 1"],
	["Unit 4: L2 at a 90% acceptance rate", "ladder.ts", "n.accepted * 10_000 < p.l2_min_accepted_bps * n.runs", "n.accepted * 10_000 < 9000 * n.runs"],
	["Unit 4: a held task type moves up", "ladder.ts", "return n.incident !== null || n.runs", "return n.runs"],
	["Unit 4: an incident at L2 does not move it back", "ladder.ts", 'L2: {\n\t\tjudged: count,\n\t\tincident: down("L1"),', 'L2: {\n\t\tjudged: count,\n\t\tincident: down("L2"),'],
	["Unit 4: an incident review is not needed after a demotion", "ladder.ts", "rung: at(to, e.ref)", "rung: at(to, null)"],
	["Should-fix 4: a review of another incident releases the hold", "ladder.ts", "stay(e.ref === r.incident ? { ...r, incident: null } : r)", "stay({ ...r, incident: null })"],
	["Unit 4: L3 without the replay", "ladder.ts", "e.matched === e.runs", "true"],
	["Unit 5: the third repeat files nothing", "adhoc.ts", "nth >= ADHOC_REPEATS", "nth > ADHOC_REPEATS"],
	["Unit 5: a repeat after the third files nothing", "adhoc.ts", "nth >= ADHOC_REPEATS", "nth === ADHOC_REPEATS"],
	["Unit 5: the second repeat files", "adhoc.ts", "nth >= ADHOC_REPEATS", "nth >= ADHOC_REPEATS - 1"],
	["Unit 5: ids and dates make work different", "adhoc.ts", '.map((w) => (/\\d/.test(w) ? "#" : w))', ""],
	["Unit 6: a money task type keeps its level elsewhere", "ladder.ts", "if (touches.money || touches.customer_data || !elsewhere.length)", "if (touches.customer_data || !elsewhere.length)"],
	["Unit 6: money fields are not seen in a schema", "schema.ts", 'money: s.type !== "boolean" && s.money', "money: false"],
	["Should-fix 1: a field may omit its data class", "schema.ts", "if (dc === undefined) throw new BadSchema(", 'if (dc === undefined) return "business_internal";\n\tif (false) throw new BadSchema('],
	["Should-fix 1: an integer or string may omit x-money", "schema.ts", "if (m === undefined) throw new BadSchema(", "if (m === undefined) return false;\n\tif (false) throw new BadSchema("],
	["Should-fix 1: a tool that can move money leaves the type untouched", "registry.ts", " || granted.some((t) => !NO_MONEY_TOOLS.includes(t))", ""],
	["Should-fix 7: validate reads a property through the prototype", "schema.ts", "Object.hasOwn(s.properties, k) ? validate(", "s.properties[k] ? validate("],
	["Should-fix 7: required accepts an inherited key", "schema.ts", "!Object.hasOwn(properties, r)", "!(r in properties)"],
	["Nit: a hyphen splits a word", "adhoc.ts", '.replace(/\\p{Pd}/gu, "")', '.replace(/\\p{Pd}/gu, " ")'],
	["Nit: punctuation alone is work with a key", "adhoc.ts", "return words ? createHash", "return true ? createHash"],
	["L131: an inbox report may leave an item out", "accept.ts", "if (missing.length) return", "if (false) return"],
	["L131: an inbox report may call one item done and left", "accept.ts", "if (twice.length) return", "if (false) return"],
	["L131: an inbox report may name an item its task never did", "accept.ts", "return other.length ?", "return false ?"],
	["G-34: a claimant may accept its own result", "accept.ts", "if (r.reviewer === x.claimant) throw new SelfReview", "if (false) throw new SelfReview"],
	["L33: with no reviewer, a result a reviewer must judge is accepted", "accept.ts", 'if (!x.review) return { via: "awaiting_review", accepted: null, tier: a.tier, draw };', 'if (!x.review) return { via: "sample", accepted: true, reason: null, draw: draw ?? 0 };'],
	["L33: a review's verdict may name another run", "accept.ts", "return o.run === i.run ? null :", "return true ? null :"],
	["G-34: L1 results are sampled like L2", "ladder.ts", 'level === "L1" || draw < p.l2_sample_bps', "draw < p.l2_sample_bps"],
	["G-35: a task-type file may declare its level", "registry.ts", "const FIELDS = [", 'const FIELDS = ["level", "stats", '],
	["G-36: the content hash leaves out the task type's own file and its schemas", "registry.ts", "contentHash([[path, text], [t.playbook.file", "contentHash([[t.playbook.file"],
	["G-36: the content hash leaves out the playbook", "registry.ts", ", [t.playbook.file, t.playbook.text], [evals.file", ", [evals.file"],
	["G-36: the content hash leaves out the evaluation set", "registry.ts", ", [evals.file, evalText as string]]", "]"],
	["G-36: adhoc's content hash leaves out its playbook", "registry.ts", '[["adhoc.json", text], [book.file, book.text]]', '[["adhoc.json", text]]'],
	["G-36: a replay may expect what the case's accepted output does not hold", "registry.ts", "if (c.accepted === true)\n\t\tfor", "if (false)\n\t\tfor"],
	["G-36: a replay may name no expected value", "registry.ts", "need(isObj(r.expect) && (t.acceptance.kind !== \"check\" || Object.keys(r.expect).length),", "need(isObj(r.expect),"],
	["L150: a value the case names in part need not fit the result's schema", "registry.ts", "const bad = validate(partial(t.output.schema), expect);", "const bad: string[] = [];"],
	["L150: a longer list agrees with the case's", "registry.ts", " && got.length === want.length", ""],
	["L150: a field the case names and the result lacks agrees", "registry.ts", "Object.hasOwn(got, k) && agrees(got[k], w)", "(!Object.hasOwn(got, k) || agrees(got[k], w))"],
	["L150: a field below the first level is still required of the case", "schema.ts", "map(([k, x]) => [k, partial(x)])", "map(([k, x]) => [k, x])"],
	["L150: an answer's ask is any value", "registry.ts", "need(x.ask === undefined || isObj(x.ask),", "need(true,"],
	["G-36: a replay's answers may be of a tool the type does not grant", "registry.ts", ' && a.tool !== "report" && t.tools.includes(a.tool)', ' && a.tool !== "report"'],
	["G-36: a replay's files may leave the session's folder", "registry.ts", "isFilePath(p) && typeof x", "typeof x"],
	["Should-fix 3: submit is a tool that never moves money", "registry.ts", '["query", "report", "consult", "propose_claim", "propose_improvement"]', '["query", "report", "submit", "consult", "propose_claim", "propose_improvement"]'],
	["Should-fix 5: money in a list's items is not seen", "schema.ts", ": [s.items]) {", ": []) {"],
	["Nit N1: a person acceptance may name an agent identity", "registry.ts", "need(!ctx.agents.includes(a.role as string),", "need(true,"],
	["rv2 nit 1: a person acceptance may name a role no person holds", "registry.ts", "need(PERSON_ROLES.includes(a.role as string),", "need(true,"],
	["Nit N3: a pattern that is not a regular expression throws past load", "schema.ts", "} catch {\n\t\tthrow new BadSchema(`${at}.pattern", "} catch (e) {\n\t\tthrow e;\n\t\tthrow new BadSchema(`${at}.pattern"],
	["L143: a task type names any site as its web", "registry.ts", "\tconst why = badAccess(access);\n\tneed(why === null, String(why));\n", ""],
	["L143: a task type reads the web with no query tool", "registry.ts", "\tneed(granted.includes(\"query\"), \"web is read with query, which tools does not grant\");\n", ""],
	["L143: a task type's web is lost", "registry.ts", "web: f.web === undefined ? null : web(f.web, granted),", "web: f.web === undefined || web(f.web, granted) ? null : null,"],
];

function copy(): string {
	const tmp = mkdtempSync(join(tmpdir(), "tasks-mutation-"));
	cpSync(join(repo, "packages/core"), join(tmp, "packages/core"), { recursive: true, filter: (p) => !p.includes("node_modules") });
	cpSync(join(repo, "spec/policy"), join(tmp, "spec/policy"), { recursive: true });
	// The accept tests check each committed task type against its evaluation set.
	cpSync(join(repo, "task-types"), join(tmp, "task-types"), { recursive: true });
	return tmp;
}

// The task tests in the copy.
async function suite(dir: string): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-reporter=tap", ...["accept", "adhoc", "ladder", "registry"].map((t) => `tasks/${t}.test.ts`)], { cwd: join(dir, "packages/core"), maxBuffer: 1 << 24 });
		return null;
	} catch (e) {
		return failure(e);
	}
}

async function mutant([name, file, from, to]: Mutation): Promise<string> {
	const source = readFileSync(join(here, file), "utf8");
	const count = source.split(from).length - 1;
	if (count !== 1) return `FAIL ${name}: the target text appears ${count} times in ${file}, not once`;
	const tmp = copy();
	try {
		writeFileSync(join(tmp, "packages/core/tasks", file), source.replace(from, () => to));
		const failed = await judged(() => suite(tmp));
		return failed ? caught(name, failed) : `FAIL ${name}: the suite still passes`;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

answerCheck(here, mutations.map(([name, file, from, to]) => ({ name, file, from, to })));
const baseline = copy();
const broken = await suite(baseline);
rmSync(baseline, { recursive: true, force: true });
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
const lines: string[] = new Array(mutations.length);
let next = 0;
await Promise.all(
	Array.from({ length: Math.min(availableParallelism(), mutations.length) }, async () => {
		while (next < mutations.length) {
			const i = next++;
			lines[i] = await mutant(mutations[i] as Mutation);
		}
	}),
);
console.log(lines.join("\n"));
const failed = lines.filter(failsSuite).length;
console.log(failed ? `${failed} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught`);
process.exit(failed ? 1 : 0);
