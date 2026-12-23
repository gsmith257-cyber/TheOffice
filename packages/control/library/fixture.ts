// Fixtures for the library's database tests: a scratch database, an entity with the launch policies, the roles the
// spec's cases name, the task types (the registry's own plus four whose output the library holds, one of them accepted
// by a person, and one that holds none), task control, and the library itself.
import { createHash, generateKeyPairSync } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type BusinessId, type LegalEntityId, type RoleId } from "../../core/ids.ts";
import { tagFile } from "../../core/library/library.ts";
import type { Reviewer } from "../../core/tasks/accept.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { authority } from "../authority/authority.ts";
import { brain, type Brain } from "../brain/brain.ts";
import { fakeWorker } from "../brain/worker.ts";
import { loadTaskTypes, REPO } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { type Scratch, vectors } from "../treasury/fixture.ts";
import { openTreasury } from "../treasury/treasury.ts";
import { library, type TemplateRecord } from "./library.ts";

export const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const AT = "2026-12-11T09:00:00.000Z" as Instant;
// A design or code version's commit and the one file that pins it, its tag.
export const tagged = (slug: string, version: string) => {
	const commit = createHash("sha1").update(`${slug}@${version}`).digest("hex");
	return { commit, files: [tagFile(slug, version, commit)] };
};

// Task types whose output the library holds, one per kind the Result reuses, and a memo it does not hold.
const text = { type: "string", maxLength: 500, "x-data-class": "business_internal", "x-money": false };
const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const FIXTURE_TYPES = [
	{ name: "compliance.legal_documents", role: "compliance", skill: "compliance", opens_with: null, reusable_kind: "legal" },
	{ name: "designer.brand_kit", role: "worker", skill: "designer", opens_with: "/pstack:poteto-mode", reusable_kind: "brand" },
	{ name: "developer.site", role: "worker", skill: "developer", opens_with: "/pstack:poteto-mode", reusable_kind: "code" },
	{ name: "compliance.memo", role: "compliance", skill: "compliance", opens_with: null, reusable_kind: null },
	// Counsel accepts this one's result, so its G-81 check runs in acceptByPerson rather than judgeRun.
	{ name: "compliance.counsel_terms", role: "compliance", skill: "compliance", opens_with: null, reusable_kind: "legal", acceptance: { kind: "person", role: "counsel" } },
];
export const OUTPUT = "fixture.result";

export function taskTypesDir(): { dir: string; done(): void } {
	const tmp = mkdtempSync(join(tmpdir(), "library-"));
	const dir = join(tmp, "task-types");
	cpSync(join(REPO, "task-types"), dir, { recursive: true });
	for (const t of FIXTURE_TYPES) {
		const [area, task] = t.name.split(".") as [string, string];
		mkdirSync(join(dir, area), { recursive: true });
		const file = {
			acceptance: { kind: "reviewer", tier: "strong" }, ...t, sandbox: t.opens_with !== null, tier: "strong", budget: { calls: 10, tokens: 20000, usage_bps: 10 }, tools: ["query", "report"],
			input: object({ business: text }), output: { kind: OUTPUT, schema: object({ summary: text }) },
			eval_set: `${area}/${task}.eval.json`, playbook: `${area}/${task}.md`,
		};
		writeFileSync(join(dir, area, `${task}.json`), JSON.stringify(file));
		writeFileSync(join(dir, area, `${task}.md`), "# Fixture\n");
		writeFileSync(join(dir, area, `${task}.eval.json`), JSON.stringify({ pass_bps: 10000, cases: [{ name: "one", input: { business: "x" }, output: { summary: "ok" }, accepted: true }] }));
	}
	return { dir, done: () => rmSync(tmp, { recursive: true, force: true }) };
}

// The roles the spec's fixture names, by the name it uses, and two ventures.
export type World = Awaited<ReturnType<typeof world>>;
export async function world(s: Scratch, dir: string, o: { brainDir?: string; reviewerOf?: () => string } = {}) {
	const entity = newId("legal_entity") as LegalEntityId;
	await s.admin.query("insert into entity values ($1, 'Example Company LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, { ...operating, ...(vectors.policy as object) }]);
	// Authority reads the treasury as it records an approval.
	await openTreasury(s.control, entity);
	const biz = { biz_a: newId("business") as BusinessId, biz_b: newId("business") as BusinessId };
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Quiet Hours Audio', 'operating'), ($2, $3, 'Ledger Lane', 'incubating')", [biz.biz_a, biz.biz_b, entity]);
	const spec: [string, string | null, string][] = [
		["compliance", null, "compliance"], ["independent-reviewer", null, "independent_reviewer"], ["ceo", null, "ceo"], ["platform-lead", null, "platform_lead"],
		["controller", null, "controller"], ["designer@company", null, "worker"], ["developer@biz_a", biz.biz_a, "worker"], ["designer@biz_a", biz.biz_a, "worker"],
		["gm@biz_a", biz.biz_a, "gm"], ["gm@biz_b", biz.biz_b, "gm"], ["developer@biz_b", biz.biz_b, "worker"], ["designer@biz_b", biz.biz_b, "worker"],
		["counsel", null, "counsel"],
	];
	const roles = new Map<string, RoleId>();
	for (const [name, business, title] of spec) {
		const id = newId("role") as RoleId;
		roles.set(name, id);
		await s.admin.query("insert into role values ($1, $2, $3)", [id, business, title]);
	}
	roles.set("gm", roles.get("gm@biz_a")!);
	const role = (name: string) => roles.get(name) ?? (name as RoleId);
	const registry = loadTaskTypes(dir);
	// The reviewer model accepts every result: the library's own check decides first.
	const review: Reviewer = async () => ({ reviewer: o.reviewerOf?.() ?? role("platform-lead"), accepted: true, reason: null });
	const tc = taskControl({
		pool: s.control, registry, policy: operating.loop.ladder, briefingCap: operating.loop.briefing_max_tokens, review, tz: "UTC",
		caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
	});
	await tc.sync();
	let b: Brain | undefined;
	if (o.brainDir) {
		b = brain({ pool: s.control, entity, dir: o.brainDir, worker: fakeWorker(o.brainDir) });
		await b.open(AT);
	}
	// The template registry the library reads counsel's confirmations from: the fixture's own, empty until a test
	// confirms the text at `playbooks/<file>` by its SHA-256 with `confirm`, which returns the step that takes it back.
	const templates: TemplateRecord[] = [];
	const confirm = (sha: string, file: string) => {
		const t = { id: `fixture-${templates.length}`, file, sha256: sha, counsel: { confirmed_by: "Fixture Counsel", confirmed_on: "2026-12-01", sha256: sha } };
		templates.push(t);
		return () => void templates.splice(templates.indexOf(t), 1);
	};
	// The reviewers' infra delegations, which a design or code version's approval decides its publish under.
	const delegated = (name: string) =>
		s.admin.query("insert into delegation (id, role, kind, scope, limits, version, signature, revoked) values ($1, $2, 'infra', $3, '{}', 1, 'fixture', false)", [newId("delegation"), role(name), { entity }]);
	for (const name of ["platform-lead", "independent-reviewer"]) await delegated(name);
	const auth = authority({ pool: s.control, entity, ownerKey: generateKeyPairSync("ed25519").publicKey, signingKey: generateKeyPairSync("ed25519").privateKey, operating, claims: async () => new Map() });
	const lib = library({ pool: s.control, entity, allowed: operating.provisioning.open_source_allowed, policy: operating.library, ...(b ? { brain: b } : {}), open: tc.open, publish: auth.filePublish, templates });
	// The task in biz_a that makes the design and code versions, and the executor's successful run of every publish filed.
	const made = await task("compliance.memo", biz.biz_a, "compliance");
	const published = () => s.admin.query("update action_request set state = 'succeeded' where action ->> 'kind' = 'library.publish' and action ->> 'entity' = $1 and state = 'approved'", [entity]);
	// A task of the type for the business, owned by `owner`, and a finished run of it by `by` with its result and, when
	// given, its library search record.
	async function task(type: string, business: BusinessId, owner: string): Promise<string> {
		const t = await tc.open({ type, entity, business, owner: role(owner), creator: null, input: { business }, deadline: new Date(Date.parse(AT) + 86_400_000).toISOString() });
		if (!t.ok) throw new Error(`open ${type}: ${t.reason} ${t.message}`);
		return t.task;
	}
	async function started(taskId: string, by: string): Promise<string> {
		const run = newId("agent_run");
		await s.admin.query("insert into agent_run (id, task, role, entity) values ($1, $2, $3, $4)", [run, taskId, role(by), entity]);
		return run;
	}
	// A run of the task that searches the library for its kind, as `by`, and cites the search in its record.
	async function searched(taskId: string, by: string, kind: string, query: string) {
		const run = await started(taskId, by);
		const r = await lib.search({ role: role(by), kind: kind as never, query, run });
		if (!r.ok) throw new Error(`search: ${r.reason}`);
		return { run, search: r.value.search, hits: r.value.hits };
	}
	async function ran(taskId: string, by: string, record?: unknown, existing?: string): Promise<string> {
		const run = existing ?? (await started(taskId, by));
		await s.admin.query("update agent_run set finished_at = now() where id = $1", [run]);
		const reports: [string, unknown][] = [[OUTPUT, { summary: "ok" }], ...(record === undefined ? [] : [["library.search", record] as [string, unknown]])];
		for (const [i, [kind, body]] of reports.entries())
			await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, $2, $3, $4, $5, $6)", [run, i + 1, taskId, kind, JSON.stringify(body), sha256(JSON.stringify(body))]);
		return run;
	}
	return { entity, biz, role, registry, templates, tc, auth, lib, brain: b, made, delegated, published, task, ran, started, searched, confirm };
}
