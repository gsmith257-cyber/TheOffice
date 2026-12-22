// Breaks one G-55 rule at a time in a temporary copy of packages/core and checks that infra.test.ts fails.
// Run: node packages/core/infra/mutations.ts
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged } from "../mutants.ts";

const run = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "../../..");

type Mutation = [name: string, file: "board.ts" | "grant.ts" | "plan.ts", from: string, to: string];

const mutations: Mutation[] = [
	["the requester may vote on its own plan", "board.ts", 'if (v.role === plan.requester.role || v.title === plan.requester.title) return "requester";', ""],
	["the requester's seat stays open", "board.ts", "policy.members.filter((s) => s !== plan.requester.title)", "policy.members"],
	["one approval is enough", "board.ts", "approvals.length >= policy.approvals_required", "approvals.length >= 1"],
	["weekends count as business days", "board.ts", "while (local.getUTCDay() === 0 || local.getUTCDay() === 6);", "while (false);"],
	["the next business day is the UTC day, whatever the time zone", "board.ts", "const local = wall(Date.parse(at), tz);", 'const local = wall(Date.parse(at), "UTC");'],
	["the local time is read as UTC", "board.ts", "return new Date(found.length ? Math.min(...found) : before).toISOString() as Instant;", "return new Date(due).toISOString() as Instant;"],
	["a daylight saving change keeps the offset of the day before", "board.ts", "due - offset(due + DAY)]", "due - offset(due - DAY)]"],
	["a repeated local time is its later instant", "board.ts", "Math.min(...found)", "Math.max(...found)"],
	["any severity opens the S1 path", "board.ts", 'if (incident.severity !== "S1") return refuse("not_s1");', ""],
	["a venture's plan cites another venture's S1 ticket", "board.ts", 'if (plan.body.business !== null && plan.body.business !== incident.business) return refuse("other_business");', ""],
	["any role approves an S1 plan alone", "board.ts", 'if (by.title !== "ceo") return refuse("not_ceo");', ""],
	["another worker's grant covers the change", "grant.ts", "(g) => g.worker === worker && ms(g.issued_at)", "(g) => ms(g.issued_at)"],
	["an expired grant covers the change", "grant.ts", "ms(now) < ms(g.expires_at));", "true);"],
	[
		"a grant covers a resource it does not list",
		"grant.ts",
		'live.filter((g) => g.scope.resources.some((r) => r.id === t.resource));\n\tif (!listing.length) return { ok: false, reason: "outside_plan" };\n\tconst grant = listing.find((g) => g.scope.resources.some((r) => r.id === t.resource && r.change',
		"live;\n\tconst grant = listing.find((g) => g.scope.resources.some((r) => r.change",
	],
	["a grant covers any size", "grant.ts", "r.size === t.size", "true"],
	["a plan is delegated before treasury reserves it", "grant.ts", 'if (state !== "reserved") return "not_reserved";', ""],
	["a grant may cover part of the plan", "grant.ts", "g.scope.resources.length !== want.size || ", ""],
	// L48: the resource's template reference, under the digest and on the call.
	["L48: a resource's template is left out of the plan, so its digest does not cover it", "plan.ts", "size: text, template });", "size: text, template: () => ok(undefined) });"],
	["L48: a template reference parses with any SHA-256", "plan.ts", "object({ item: (r, p) => parseId(\"library_item\", r, p), version: text, sha256, variables })", "object({ item: (r, p) => parseId(\"library_item\", r, p), version: text, sha256: text, variables })"],
	["L48: the call carries no template", "grant.ts", "template: ref && body ? { ...ref, body } : null", "template: null"],
];

function copy(): string {
	const tmp = mkdtempSync(join(tmpdir(), "core-infra-mutant-"));
	cpSync(join(here, ".."), join(tmp, "packages/core"), { recursive: true, filter: (src) => !src.includes("node_modules") });
	mkdirSync(join(tmp, "spec/policy"), { recursive: true });
	cpSync(join(repo, "spec/policy/operating.launch.json"), join(tmp, "spec/policy/operating.launch.json"));
	return tmp;
}

async function mutant([name, file, from, to]: Mutation): Promise<string> {
	const source = readFileSync(join(here, file), "utf8");
	const count = source.split(from).length - 1;
	if (count !== 1) return `FAIL ${name}: the target text appears ${count} times in ${file}, not once`;
	const tmp = copy();
	try {
		writeFileSync(join(tmp, "packages/core/infra", file), source.replace(from, () => to));
		const failed = await judged(() => run(process.execPath, ["--test", join(tmp, "packages/core/infra/infra.test.ts")], { cwd: tmp }).then(
			(): Failure | null => null,
			failure,
		));
		return failed ? caught(name, failed) : `FAIL ${name}: the suite still passes`;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

answerCheck(here, mutations.map(([name, file, from, to]) => ({ name, file, from, to })));
const results: string[] = [];
for (const m of mutations) results.push(await mutant(m));
for (const r of results) console.log(r);
const failed = results.filter(failsSuite).length;
console.log(failed ? `${failed} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught`);
process.exitCode = failed ? 1 : 0;
