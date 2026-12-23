// The company library on Postgres (build plan PR-13a, gates G-81 to G-83). Unit: each case in spec/library/check.ts
// gives the same result against the database, through control; the database's own constraints refuse the same breaks
// when control's checks are passed by; the update job, the cards in the brain, and the search's Perf bound.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { newId, type BusinessId, type RoleId } from "../../core/ids.ts";
import { type Instance, type Item, type SearchRecord, TAGGED, tagFile, type Update } from "../../core/library/library.ts";
import { after, before, test } from "../../db/db-test.ts";
import { close, type Scratch, scratch } from "../treasury/fixture.ts";
import { FakeGitLab } from "../../connectors/gitlab/fake.ts";
import { gitlab } from "../../connectors/gitlab/gitlab.ts";
import type { Receiver } from "../../connectors/processor/receive.ts";
import { librarySend, libraryTags } from "../../executor/library/tags.ts";
import { launchBlockers, runLaunchGate } from "../compliance/gate.ts";
import { loadLibrary } from "../compliance/library.ts";
import { loadPlaybooks, mergePatch } from "../compliance/playbook.ts";
import type { Venture } from "../compliance/venture.ts";
import { AT, operating, OUTPUT, sha256, tagged, taskTypesDir, world, type World } from "./fixture.ts";
import { templateSha } from "../../core/infra/plan.ts";
import { infraVersion, legalInstances, library, reuseProblem, withdrawnLegal } from "./library.ts";

let s: Scratch;
let types: ReturnType<typeof taskTypesDir>;
const DAY = 86_400_000;
const spec = (path: string) => import(new URL(`../../../spec/library/${path}`, import.meta.url).href);

before(async () => {
	s = await scratch("library");
	types = taskTypesDir();
});
after(async () => {
	await s.drop();
	types.done();
});

const counsel = (sha: string) => ({ confirmed_by: "Fixture Counsel", confirmed_on: "2026-12-01", sha256: sha });
// A terms case of the world's entity as the compliance module records it: its facts on case.opened, then each decision
// on case.decided, decided once it has one unless `state` says otherwise. It is biz_a's case unless `business` says
// otherwise, null for the company's.
async function termsCase(w: World, facts: object, outcomes: string[], state = outcomes.length ? "decided" : "open", business: BusinessId | null = w.biz.biz_a) {
	const id = newId("compliance_case");
	const policy = (await s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id;
	const append = (type: string, payload: object) => s.control.query("select append_event($1, $2, $3, $4, $5, $6, $7)", [newId("event"), type, w.entity, business, policy, payload, w.role("compliance")]);
	await s.admin.query("insert into compliance_case (id, business, state) values ($1, $2, $3)", [id, business, state]);
	await append("case.opened", { case: id, reason: "dependency_license", activity: "library", authorities: [], affected: null, review_on: "2027-06-01", ...facts });
	for (const outcome of outcomes) await append("case.decided", { case: id, outcome, conditions: [], review_on: "2027-06-01", playbooks: [] });
	return id;
}
const codeOf = (e: unknown) => {
	const x = e as { constraint?: string; message?: string };
	if (x.constraint === "library_version_reviewed") return "unreviewed";
	if (x.constraint === "library_version_not_self") return "self_approved";
	return /: ([a-z_]+)/.exec(x.message ?? "")?.[1] ?? String(x.message);
};

// The spec's cases as control on Postgres answers them. Each model item is submitted, approved, withdrawn and taken by
// its ventures through control, in version order, so the database reaches the state the model's list describes; a
// case that needs a write control's own calls cannot express, an approval with no reviewer, goes to the database as
// office_control. Model ids, roles and ventures map to the world's.
function onPostgres() {
	let n = 0;
	const worlds = new Map<readonly Item[], Promise<{ w: World; ids: Map<string, string> }>>();
	const scopeOf = (w: World, i: Item): BusinessId | null => (i.owner_role === "gm" ? w.biz.biz_a : null);
	// The model's terms case as an allowing case about the item's own license, of the item's business.
	const caseOf = async (w: World, i: Item) => (i.terms_case ? termsCase(w, { reason: "library_license", license: i.license }, ["allow"], "decided", scopeOf(w, i)) : null);
	const submission = async (w: World, i: Item, slug: string) => ({
		role: w.role(i.author), kind: i.kind, slug, business: scopeOf(w, i), version: i.version, title: `${i.id} ${i.version}`, description: `The fixture item ${i.id}.`,
		owner_role: i.owner_role ? w.role(i.owner_role) : ("" as const), license: i.license, terms_case: await caseOf(w, i), provenance: { task: null, from: [] }, at: AT,
		// A legal template's file sits in playbooks/, where the registry confirms it.
		files: i.kind === "legal" ? i.files.map((f) => ({ ...f, path: `playbooks/${f.path}` })) : i.files,
		...(i.kind === "code" ? { dependencies: [] } : {}),
		// A design or code version's one file is its own tag, once the model's item names any.
		...(TAGGED.includes(i.kind) ? { ...tagged(slug, i.version), provenance: { task: w.made, from: [] }, ...(i.files.length && i.files.every((f) => f.sha256) ? {} : { files: i.files }) } : {}),
	});
	// One item version through control: submitted, approved when the model's status says so, withdrawn when it says so.
	async function publish(w: World, i: Item, slug: string, then?: (item: string) => Promise<void>): Promise<{ problems: { code: string }[]; item?: string }> {
		const sub = await w.lib.submit(await submission(w, i, slug));
		if (!sub.ok) return { problems: [{ code: sub.reason }] };
		const item = sub.value.item;
		if (i.status === "draft") return { problems: [], item };
		if (!i.reviewer) {
			try {
				await s.control.query("update library_version set status = 'approved', approved_at = now() where item = $1 and version = $2", [item, i.version]);
				return { problems: [], item };
			} catch (e) {
				return { problems: [{ code: codeOf(e) }] };
			}
		}
		// Counsel's confirmation is the registry's, for this approval only, so a later broken case is not confirmed by it.
		const unconfirm = i.counsel_confirmed ? w.confirm(i.files[0]!.sha256, i.files[0]!.path) : () => {};
		const ap = await w.lib.approve({ role: w.role(i.reviewer), item, version: i.version, at: AT });
		unconfirm();
		if (!ap.ok) return { problems: [{ code: ap.reason }] };
		await w.published();
		await then?.(item);
		return { problems: [], item };
	}
	// The model's list in the database: each item's versions in order, each venture's instance taken while its version
	// was approved, then the withdrawals.
	async function state(items: readonly Item[], instances: readonly Instance[]) {
		const w = await world(s, types.dir);
		const ids = new Map<string, string>();
		const tasks = new Map<string, string>();
		const taskOf = async (b: BusinessId) => tasks.get(b) ?? (tasks.set(b, await w.task("compliance.memo", b, "compliance")), tasks.get(b)!);
		const sorted = [...items].sort((a, b) => a.id.localeCompare(b.id) || a.version.localeCompare(b.version, "en", { numeric: true }));
		for (const i of sorted) {
			const r = await publish(w, { ...i, status: i.status === "draft" ? "draft" : "approved" }, i.id.replace(/^lib_/, "").replaceAll("_", "-"), async (item) => {
				for (const x of instances.filter((x) => x.item === i.id && x.version === i.version)) {
					const b = w.biz[x.business as "biz_a" | "biz_b"];
					const gm = w.role(`gm@${x.business}`);
					const rec = await w.lib.record({ role: gm, business: b, item, version: i.version, variables: {}, task: await taskOf(b), at: AT });
					assert.ok(rec.ok, JSON.stringify(rec));
				}
			});
			assert.deepEqual(r.problems, [], `${i.id}@${i.version}`);
			ids.set(i.id, r.item!);
		}
		for (const i of sorted.filter((x) => x.status === "withdrawn")) {
			const r = await w.lib.withdraw({ role: w.role(i.owner_role), item: ids.get(i.id)!, version: i.version, reason: "a law changed", at: AT });
			assert.ok(r.ok, JSON.stringify(r));
		}
		return { w, ids };
	}
	let items: World | undefined;
	return {
		async checkItem(i: Item) {
			items ??= await world(s, types.dir);
			return (await publish(items, i, `case-${++n}`)).problems;
		},
		async acceptResult(reusable: boolean, record: SearchRecord | undefined, list: readonly Item[]) {
			if (!worlds.has(list)) worlds.set(list, state(list, []));
			const { w, ids } = await worlds.get(list)!;
			const map = (id: string) => ids.get(id) ?? id;
			const mapped = record && { ...record, considered: record.considered.map(map), decision: record.decision.kind === "new" ? record.decision : { ...record.decision, item: map(record.decision.item) } };
			const t = await w.task(reusable ? "compliance.legal_documents" : "compliance.memo", w.biz.biz_a, "compliance");
			// The model's record cites a logged search of its run that returned what it considered, so the model's own
			// rules decide; the search log's checks have their own test.
			const started = await w.started(t, "compliance");
			const hits = JSON.stringify((mapped?.considered ?? []).map((item) => ({ item, version: "1.0.0", status: "approved" })));
			const search = mapped && (await s.admin.query("insert into library_search (entity, role, run, kind, query, adapt, hits, searched_at) values ($1, $2, $3, 'legal', $4, true, $5, now()) returning id", [w.entity, w.role("compliance"), started, mapped.query, hits])).rows[0].id;
			const run = await w.ran(t, "compliance", mapped && { ...mapped, search: String(search) }, started);
			const sql = (await s.control.query("select library_search_problem($1, $2) as p", [run, t])).rows[0].p;
			const v = await w.tc.judgeRun(run);
			assert.ok(v.ok, JSON.stringify(v));
			const got = v.verdict.via === "library" ? v.verdict.reason : v.verdict.via === "reviewer" && v.verdict.accepted ? null : `rejected:${v.verdict.via}`;
			// The database's own check answers the same, for a type whose output the library holds.
			if (reusable && sql !== got) return [{ code: `database:${sql}` }];
			return got ? [{ code: got }] : [];
		},
		async updatesFor(list: readonly Item[], instances: readonly Instance[]) {
			const { w, ids } = await state(list, instances);
			const opened = await w.lib.updates(AT);
			assert.deepEqual(opened.skipped, []);
			const back = new Map([...ids].map(([k, v]) => [v, k]));
			const name = new Map(Object.entries(w.biz).map(([k, v]) => [v as string, k]));
			const rows = (await s.control.query("select u.*, t.owner_role, t.deadline from library_update u join task t on t.id = u.task join library_item i on i.id = u.item where i.entity = $1", [w.entity])).rows;
			return rows.map((r): Update => {
				assert.equal(r.owner_role, w.role(`gm@${name.get(r.business)}`), "the venture's GM owns the update task");
				assert.equal(r.deadline.getTime(), r.due_at.getTime());
				return { business: name.get(r.business)!, item: back.get(r.item)!, from: r.from_version, to: r.to_version, due_days: Math.round((r.due_at.getTime() - Date.parse(AT)) / DAY), blocks_checkout: r.blocks_checkout };
			});
		},
	};
}

test("Unit: each case in spec/library/check.ts gives the same result against the database, through control", async () => {
	const { failures } = await spec("check.ts");
	const model = await failures(await spec("library.ts"));
	const db = await failures(onPostgres());
	assert.deepEqual(model.failures, []);
	assert.deepEqual(db.failures, []);
	assert.equal(db.cases, model.cases);
});

test("the database refuses each break of the item and reuse rules that control's checks would catch first", async () => {
	const w = await world(s, types.dir);
	const file = [{ path: "playbooks/terms.md", sha256: sha256("terms") }];
	const sub = async (slug: string, kind = "legal", version = "1.0.0") => {
		const r = await w.lib.submit({ role: w.role("compliance"), kind, slug, business: null, version, title: "Terms", description: "Terms of service.", owner_role: w.role("compliance"), license: "company-owned", files: file, provenance: { task: null, from: [] }, at: AT });
		assert.ok(r.ok, JSON.stringify(r));
		return r.value.item;
	};
	const refused = async (sql: string, args: unknown[], want: string | RegExp, as = s.control, code = "23514") => {
		const e = await as.query(sql, args).then(() => null, (x: unknown) => x);
		assert.ok(e, `${want}: the database took it`);
		assert.equal((e as { code?: string }).code, code, String(e));
		if (typeof want === "string") assert.equal(codeOf(e), want);
		else assert.match(String((e as Error).message), want);
	};
	const terms = await sub("terms");
	const approve = "update library_version set status = 'approved', reviewer = $2, approved_at = now(), counsel = $3 where item = $1 and version = '1.0.0'";
	await refused(approve, [terms, w.role("compliance"), counsel(file[0]!.sha256)], "self_approved");
	await refused(approve, [terms, w.role("independent-reviewer"), null], "legal_unconfirmed");
	await refused("update library_version set status = 'withdrawn', withdrawn_reason = 'x' where item = $1", [terms], "unreviewed");
	await s.control.query(approve, [terms, w.role("independent-reviewer"), counsel(file[0]!.sha256)]);
	// control holds no grant on a version's content, and the trigger refuses even the owner.
	await refused("update library_version set title = 'Other terms' where item = $1", [terms], /permission denied/, s.control, "42501");
	await refused("update library_version set title = 'Other terms' where item = $1", [terms], /content never changes/, s.admin);
	await refused("update library_version set status = 'deprecated' where item = $1", [terms], /only once a newer version is approved/);
	await refused(
		"insert into library_version (item, version, status, title, description, owner_role, author, license, files, provenance, submitted_at) select item, '0.9.0', 'draft', title, description, owner_role, author, license, files, provenance, now() from library_version where item = $1",
		[terms],
		"version_not_newer",
	);
	await refused("insert into library_version (item, version, status, title, description, owner_role, author, license, files, provenance, submitted_at) select item, '2.0.0', 'draft', title, description, owner_role, author, license, '[{\"path\": \"terms.md\", \"sha256\": \"\"}]', provenance, now() from library_version where item = $1", [terms], /library_version_files_check/);
	// An instance takes only an approved version, and an accepted result of a reusable type needs its record.
	const draft = await sub("footer");
	const memo = await w.task("compliance.memo", w.biz.biz_a, "compliance");
	await refused("insert into library_instance (business, item, version, task, recorded_at) values ($1, $2, '1.0.0', $3, now())", [w.biz.biz_a, draft, memo], "not_reusable");
	const t = await w.task("compliance.legal_documents", w.biz.biz_a, "compliance");
	const run = await w.ran(t, "compliance");
	await refused(
		"insert into task_acceptance (run, task, task_type, claimant, via, accepted, reviewer, level, usage_bps) select $1, $2, id, $3, 'reviewer', true, $4, 'L1', 0 from task_type where name = 'compliance.legal_documents'",
		[run, t, w.role("compliance"), w.role("platform-lead")],
		/\(G-81\): missing_search$/,
	);
});

test("G-81: a reusable result with no search record is judged `library` before any reviewer, and files its improvement", async () => {
	const w = await world(s, types.dir);
	const t = await w.task("compliance.legal_documents", w.biz.biz_a, "compliance");
	const run = await w.ran(t, "compliance");
	const v = await w.tc.judgeRun(run);
	assert.ok(v.ok && v.verdict.via === "library" && !v.verdict.accepted && v.verdict.reason === "missing_search", JSON.stringify(v));
	const row = (await s.admin.query("select via, accepted, reason from task_acceptance where run = $1", [run])).rows[0];
	assert.deepEqual(row, { via: "library", accepted: false, reason: "missing_search" });
	assert.equal((await s.admin.query("select count(*)::int as n from improvement_item where entity = $1 and source = 'rejected_result' and task_type = (select id from task_type where name = 'compliance.legal_documents')", [w.entity])).rows[0].n, 1);
	// Judged again, the recorded verdict comes back.
	const again = await w.tc.judgeRun(run);
	assert.ok(again.ok && again.verdict.via === "library");
});

test("G-83: a new version opens one update task per venture, due in its window, and a withdrawn legal version is due now and holds checkout", async () => {
	const w = await world(s, types.dir);
	const legal = (v: string, sha: string) => ({ role: w.role("compliance"), kind: "legal", slug: "privacy-notice", business: null, version: v, title: "Privacy notice", description: "The privacy notice.", owner_role: w.role("compliance"), license: "company-owned", files: [{ path: "playbooks/privacy.md", sha256: sha }], variables: ["business_name"], provenance: { task: null, from: [] }, at: AT });
	const one = await w.lib.submit(legal("1.0.0", sha256("a")));
	assert.ok(one.ok);
	const item = one.value.item;
	w.confirm(sha256("a"), "privacy.md");
	w.confirm(sha256("b"), "privacy.md");
	assert.ok((await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.0.0", at: AT })).ok);
	const memo = await w.task("compliance.memo", w.biz.biz_b, "compliance");
	assert.deepEqual(await w.lib.record({ role: w.role("gm@biz_b"), business: w.biz.biz_b, item, version: "1.0.0", variables: {}, task: memo, at: AT }), { ok: false, reason: "wrong_variables", errors: ["takes business_name"] });
	assert.ok((await w.lib.record({ role: w.role("gm@biz_b"), business: w.biz.biz_b, item, version: "1.0.0", variables: { business_name: "Ledger Lane" }, task: memo, at: AT })).ok);
	assert.ok((await w.lib.submit(legal("1.1.0", sha256("b")))).ok);
	assert.deepEqual((await w.lib.updates(AT)).opened, [], "a draft opens no update task");
	assert.ok((await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.1.0", at: AT })).ok);
	const first = await w.lib.updates(AT);
	assert.equal(first.opened.length, 1);
	const task = (await s.admin.query("select t.owner_role, t.deadline, t.priority, tt.name, t.input from task t join task_type tt on tt.id = t.task_type where t.id = $1", [first.opened[0]!.task])).rows[0];
	assert.deepEqual({ ...task, deadline: task.deadline.toISOString() }, { owner_role: w.role("gm@biz_b"), deadline: new Date(Date.parse(AT) + 7 * DAY).toISOString(), priority: "P2", name: "gm.library_update", input: { business: w.biz.biz_b, item, from: "1.0.0", to: "1.1.0", blocks_checkout: false } });
	assert.deepEqual((await w.lib.updates(AT)).opened, [], "a second run opens nothing");
	assert.deepEqual(await withdrawnOf(w.biz.biz_b), []);
	// The venture stays on 1.0.0, which is withdrawn: due at once, P1, and checkout and campaigns hold until it moves.
	assert.ok((await w.lib.withdraw({ role: w.role("compliance"), item, version: "1.0.0", reason: "it misstates the retention period", at: AT })).ok);
	const second = await w.lib.updates(AT);
	assert.equal(second.opened.length, 1);
	assert.deepEqual([second.opened[0]!.due_days, second.opened[0]!.blocks_checkout], [0, true]);
	assert.equal((await s.admin.query("select priority from task where id = $1", [second.opened[0]!.task])).rows[0].priority, "P1");
	assert.deepEqual(await withdrawnOf(w.biz.biz_b), [`${item}@1.0.0`]);
	assert.ok((await w.lib.record({ role: w.role("gm@biz_b"), business: w.biz.biz_b, item, version: "1.1.0", variables: { business_name: "Ledger Lane" }, task: memo, at: AT })).ok);
	assert.deepEqual(await withdrawnOf(w.biz.biz_b), []);
	assert.deepEqual((await w.lib.due()).length, 0);
	const events = (await s.admin.query("select type from event where entity = $1 and type like 'library.%' order by seq", [w.entity])).rows.map((r) => r.type);
	assert.deepEqual(events, ["library.submitted", "library.approved", "library.instance_recorded", "library.submitted", "library.approved", "library.deprecated", "library.update_opened", "library.withdrawn", "library.update_opened", "library.instance_recorded"]);
});

// A legal item's version through control, and a finished run of an update task whose report says the venture moved.
const legalOf = (w: World, slug: string) => (v: string) => ({ role: w.role("compliance"), kind: "legal", slug, business: null, version: v, title: "Terms of service", description: "The terms of service.", owner_role: w.role("compliance"), license: "company-owned", files: [{ path: `playbooks/${slug}.md`, sha256: sha256(`${slug}@${v}`) }], variables: ["business_name"], provenance: { task: null, from: [] }, at: AT });
const okOf = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(JSON.stringify(r)));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
const withdrawnOf = async (business: string) => withdrawnLegal(await legalInstances(s.control, business));
async function publishLegal(w: World, slug: string, versions: string[]): Promise<string> {
	let item = "";
	for (const v of versions) {
		item = okOf(await w.lib.submit(legalOf(w, slug)(v))).item;
		w.confirm(sha256(`${slug}@${v}`), `${slug}.md`);
		okOf(await w.lib.approve({ role: w.role("independent-reviewer"), item, version: v, at: AT }));
	}
	return item;
}
async function updateRun(w: World, task: string, body: { item: string; version: string }): Promise<string> {
	const run = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, task, w.role("gm@biz_b"), w.entity]);
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'library.update', $3, $4)", [run, task, JSON.stringify(body), sha256(JSON.stringify(body))]);
	return run;
}
// judgeRun's verdict on a run, or the error it threw.
const verdictOf = (w: World, run: string) => w.tc.judgeRun(run).then((v) => (v.ok ? v.verdict : v), (e: Error) => ({ threw: e.message }));

test("G-83: an update task is accepted only once the venture's newest instance is at its version or a newer one, never on the GM's word (PROBE-6)", async () => {
	const w = await world(s, types.dir);
	const item = await publishLegal(w, "terms", ["1.0.0"]);
	const memo = await w.task("compliance.memo", w.biz.biz_b, "compliance");
	okOf(await w.lib.record({ role: w.role("gm@biz_b"), business: w.biz.biz_b, item, version: "1.0.0", variables: { business_name: "B" }, task: memo, at: AT }));
	okOf(await w.lib.submit(legalOf(w, "terms")("1.1.0")));
	w.confirm(sha256("terms@1.1.0"), "terms.md");
	okOf(await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.1.0", at: AT }));
	okOf(await w.lib.withdraw({ role: w.role("compliance"), item, version: "1.0.0", reason: "it misstates the retention period", at: AT }));
	const task = (await w.lib.updates(AT)).opened[0]!.task;
	// The GM reports the move without recording it: judgeRun asks the database's own check before the task type's, and
	// records the result rejected as `library`, so checkout stays held with the task still open.
	assert.deepEqual(await verdictOf(w, await updateRun(w, task, { item, version: "1.1.0" })), { via: "library", accepted: false, reason: "not_moved" });
	assert.deepEqual((await s.admin.query("select via, accepted, reason from task_acceptance where task = $1", [task])).rows, [{ via: "library", accepted: false, reason: "not_moved" }]);
	assert.deepEqual(await withdrawnOf(w.biz.biz_b), [`${item}@1.0.0`]);
	assert.equal((await w.lib.due()).length, 1);
	// Once the venture records 1.1.0, the same report is accepted, and nothing is due or held.
	okOf(await w.lib.record({ role: w.role("gm@biz_b"), business: w.biz.biz_b, item, version: "1.1.0", variables: { business_name: "B" }, task: memo, at: AT }));
	const v = await w.tc.judgeRun(await updateRun(w, task, { item, version: "1.1.0" }));
	assert.ok(v.ok && v.verdict.via === "check" && v.verdict.accepted, JSON.stringify(v));
	assert.deepEqual(await withdrawnOf(w.biz.biz_b), []);
	assert.deepEqual(await w.lib.due(), []);
});

test("G-83: a newer approved version supersedes the open update task for the same instance, and a withdrawal's P1 task opens beside it (PROBE-4)", async () => {
	const w = await world(s, types.dir);
	const item = await publishLegal(w, "refund-policy", ["1.0.0"]);
	const memo = await w.task("compliance.memo", w.biz.biz_b, "compliance");
	okOf(await w.lib.record({ role: w.role("gm@biz_b"), business: w.biz.biz_b, item, version: "1.0.0", variables: { business_name: "B" }, task: memo, at: AT }));
	await publishLegal(w, "refund-policy", ["1.1.0"]);
	const first = (await w.lib.updates(AT)).opened[0]!.task;
	await publishLegal(w, "refund-policy", ["1.2.0"]);
	const second = (await w.lib.updates(AT)).opened;
	assert.deepEqual(second.map((u) => [u.to, u.blocks_checkout]), [["1.2.0", false]]);
	const open = (state: string) => s.admin.query("select t.id, t.input ->> 'to' as to from task t join task_type tt on tt.id = t.task_type where tt.name = 'gm.library_update' and t.business = $1 and t.state = $2 order by t.input ->> 'to'", [w.biz.biz_b, state]);
	assert.deepEqual((await open("open")).rows, [{ id: second[0]!.task, to: "1.2.0" }]);
	assert.deepEqual((await open("cancelled")).rows, [{ id: first, to: "1.1.0" }]);
	assert.equal((await s.admin.query("select superseded_by from library_update where task = $1", [first])).rows[0].superseded_by, second[0]!.task);
	const cancelled = (await s.admin.query("select payload from event where entity = $1 and type = 'task.cancelled'", [w.entity])).rows.map((r) => r.payload);
	assert.deepEqual(cancelled, [{ task: first, task_type: "gm.library_update", reason: "superseded", by: second[0]!.task }]);
	assert.deepEqual((await w.lib.updates(AT)).opened, [], "a third run opens nothing");
	// A withdrawal of the version in use opens the urgent task beside the routine one.
	okOf(await w.lib.withdraw({ role: w.role("compliance"), item, version: "1.0.0", reason: "a law changed", at: AT }));
	const urgent = (await w.lib.updates(AT)).opened;
	assert.deepEqual(urgent.map((u) => [u.to, u.blocks_checkout, u.due_days]), [["1.2.0", true, 0]]);
	assert.equal((await open("open")).rows.length, 2);
});

const codeOf1 = (w: World, slug: string) => (v: string) => ({ role: w.role("developer@biz_a"), kind: "code", slug, business: null, version: v, title: `Starter ${v}`, description: "A starter.", owner_role: w.role("platform-lead"), license: "MIT", ...tagged(slug, v), provenance: { task: w.made, from: [] as string[] }, dependencies: [], at: AT });
// A code item at its first approved version, which biz_b takes, and the steps on it: approve and take a version, and
// biz_b's update tasks as [state, priority, from, to, deadline, blocks_checkout], ordered.
async function codeTaken(w: World, slug: string) {
	const code = codeOf1(w, slug);
	const item = okOf(await w.lib.submit(code("1.0.0"))).item;
	const memo = await w.task("compliance.memo", w.biz.biz_b, "compliance");
	const approve = async (v: string) => {
		if (v !== "1.0.0") okOf(await w.lib.submit(code(v)));
		okOf(await w.lib.approve({ role: w.role("platform-lead"), item, version: v, at: AT }));
		await w.published();
	};
	const take = async (v: string) => okOf(await w.lib.record({ role: w.role("gm@biz_b"), business: w.biz.biz_b, item, version: v, variables: {}, task: memo, at: AT }));
	await approve("1.0.0");
	await take("1.0.0");
	const tasks = async () =>
		(
			await s.admin.query(
				"select t.state, t.priority, t.input ->> 'from' as from, t.input ->> 'to' as to, t.deadline, t.input -> 'blocks_checkout' as blocks from task t join task_type tt on tt.id = t.task_type where tt.name = 'gm.library_update' and t.business = $1 order by t.priority, t.input ->> 'from', t.state",
				[w.biz.biz_b],
			)
		).rows.map((r) => [r.state, r.priority, r.from, r.to, Math.round((r.deadline.getTime() - Date.parse(AT)) / DAY), r.blocks]);
	return { item, approve, take, tasks };
}

test("G-83: a withdrawn version of a code item opens its P1 task due at once beside the open routine one, and it holds no checkout (G83-URGENT)", async () => {
	const w = await world(s, types.dir);
	const c = await codeTaken(w, "widget");
	await c.approve("1.1.0");
	assert.deepEqual((await w.lib.updates(AT)).opened.map((u) => [u.to, u.due_days, u.blocks_checkout]), [["1.1.0", 30, false]]);
	okOf(await w.lib.withdraw({ role: w.role("platform-lead"), item: c.item, version: "1.0.0", reason: "a dependency's license fails", at: AT }));
	assert.deepEqual((await w.lib.updates(AT)).opened.map((u) => [u.to, u.due_days, u.blocks_checkout]), [["1.1.0", 0, false]]);
	assert.deepEqual(await c.tasks(), [
		["open", "P1", "1.0.0", "1.1.0", 0, false],
		["open", "P2", "1.0.0", "1.1.0", 30, false],
	]);
	assert.deepEqual((await w.lib.updates(AT)).opened, [], "a second run opens nothing");
	assert.deepEqual(await withdrawnOf(w.biz.biz_b), [], "a code item holds no checkout");
});

test("G-83: the next routine task supersedes an open routine one opened from an older instance (STALE-ROUTINE)", async () => {
	const w = await world(s, types.dir);
	const c = await codeTaken(w, "gadget");
	await c.approve("1.1.0");
	const first = (await w.lib.updates(AT)).opened[0]!.task;
	// The venture moves to 1.1.0 and leaves its task open; 1.2.0 then opens the next routine task from 1.1.0.
	await c.take("1.1.0");
	await c.approve("1.2.0");
	const next = (await w.lib.updates(AT)).opened;
	assert.deepEqual(next.map((u) => [u.from, u.to]), [["1.1.0", "1.2.0"]]);
	assert.deepEqual(await c.tasks(), [
		["cancelled", "P2", "1.0.0", "1.1.0", 30, false],
		["open", "P2", "1.1.0", "1.2.0", 30, false],
	]);
	assert.equal((await s.admin.query("select superseded_by from library_update where task = $1", [first])).rows[0].superseded_by, next[0]!.task);
});

test("G-83: an urgent task that ended no longer counts, so the next run opens another while the withdrawn version is in use (URGENT-ENDED)", async () => {
	const w = await world(s, types.dir);
	const c = await codeTaken(w, "ended");
	okOf(await w.lib.withdraw({ role: w.role("platform-lead"), item: c.item, version: "1.0.0", reason: "a dependency's license fails", at: AT }));
	const first = (await w.lib.updates(AT)).opened.map((u) => u.task);
	assert.equal(first.length, 1);
	await s.control.query("update task set state = 'cancelled' where id = $1", [first[0]]);
	const second = (await w.lib.updates(AT)).opened;
	assert.deepEqual(second.map((u) => [u.from, u.to, u.due_days]), [["1.0.0", null, 0]]);
	assert.deepEqual(await c.tasks(), [
		["cancelled", "P1", "1.0.0", null, 0, false],
		["open", "P1", "1.0.0", null, 0, false],
	]);
	assert.deepEqual((await w.lib.updates(AT)).opened, [], "the open task counts, so a third run opens nothing");
	// A task its GM claimed, and one that then waits, still count (v4-01).
	for (const state of ["claimed", "waiting"]) {
		await s.control.query("update task set state = $2 where id = $1", [second[0]!.task, state]);
		assert.deepEqual((await w.lib.updates(AT)).opened, [], `a ${state} task counts`);
	}
});

test("G-83: a withdrawn target retargets the urgent task: the next run opens it to no successor and supersedes the one to the withdrawn version (URGENT-RETARGET)", async () => {
	const w = await world(s, types.dir);
	const c = await codeTaken(w, "retarget");
	const lead = w.role("platform-lead");
	okOf(await w.lib.withdraw({ role: lead, item: c.item, version: "1.0.0", reason: "a dependency's license fails", at: AT }));
	const none = (await w.lib.updates(AT)).opened[0]!.task;
	await c.approve("1.1.0");
	const to110 = (await w.lib.updates(AT)).opened[0]!.task;
	okOf(await w.lib.withdraw({ role: lead, item: c.item, version: "1.1.0", reason: "it misstates a fact", at: AT }));
	const again = (await w.lib.updates(AT)).opened;
	assert.deepEqual(again.map((u) => [u.from, u.to, u.due_days]), [["1.0.0", null, 0]]);
	assert.deepEqual((await c.tasks()).map((t) => t.join()).sort(), ["cancelled,P1,1.0.0,,0,false", "cancelled,P1,1.0.0,1.1.0,0,false", "open,P1,1.0.0,,0,false"]);
	const superseded = (await s.admin.query("select task, superseded_by from library_update where task = any($1) order by task = $2", [[none, to110], none])).rows.map((r) => [r.task, r.superseded_by]);
	assert.deepEqual(superseded, [[to110, again[0]!.task], [none, to110]]);
});

test("G-83: two update jobs at once for one instance open exactly one task of each urgency, under the instance's lock (URGENT-RACE)", async () => {
	const w = await world(s, types.dir);
	const c = await codeTaken(w, "race-update");
	const url = (s.control as unknown as { options: { connectionString: string } }).options.connectionString;
	const timed = new pg.Pool({ connectionString: url, max: 4, options: "-c lock_timeout=10000" });
	const hold = new pg.Client({ connectionString: s.url, options: "-c lock_timeout=10000" });
	try {
		const lib = library({ pool: timed, entity: w.entity, allowed: operating.provisioning.open_source_allowed, policy: operating.library, open: w.tc.open });
		await hold.connect();
		const waiting = async (n: number) => {
			for (let i = 0; i < 200; i++) {
				if ((await s.admin.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n >= n) return;
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.fail(`fewer than ${n} sessions waited on a lock`);
		};
		// The event chain held, the first job stops inside its transaction, on the instance's lock; the second waits on that lock.
		const race = async () => {
			await hold.query("begin");
			await hold.query("select from chain_head for update");
			const one = lib.updates(AT);
			await waiting(1);
			const two = lib.updates(AT);
			await waiting(2);
			await hold.query("commit");
			return [...(await one).opened, ...(await two).opened].map((u) => u.due_days);
		};
		await c.approve("1.1.0");
		assert.deepEqual(await race(), [30]);
		okOf(await w.lib.withdraw({ role: w.role("platform-lead"), item: c.item, version: "1.0.0", reason: "a dependency's license fails", at: AT }));
		assert.deepEqual(await race(), [0]);
		assert.deepEqual(await c.tasks(), [
			["open", "P1", "1.0.0", "1.1.0", 0, false],
			["open", "P2", "1.0.0", "1.1.0", 30, false],
		]);
	} finally {
		await hold.end();
		await timed.end();
	}
});

test("G-82: a draft older than the item's newest approved version is never approved, in control or the database (PROBE-1)", async () => {
	const w = await world(s, types.dir);
	const code = codeOf1(w, "starter");
	const item = okOf(await w.lib.submit(code("1.0.0"))).item;
	okOf(await w.lib.submit(code("1.1.0")));
	okOf(await w.lib.approve({ role: w.role("platform-lead"), item, version: "1.1.0", at: AT }));
	assert.deepEqual(await w.lib.approve({ role: w.role("platform-lead"), item, version: "1.0.0", at: AT }), { ok: false, reason: "older_than_approved" });
	await assert.rejects(s.control.query("update library_version set status = 'approved', reviewer = $2, approved_at = now() where item = $1 and version = '1.0.0'", [item, w.role("platform-lead")]), /older_than_approved/);
	const hits = okOf(await w.lib.search({ role: w.role("developer@biz_b"), kind: "code", query: "starter" })).hits;
	assert.deepEqual(hits.map((h) => `${h.version}:${h.status}`), ["1.1.0:approved"]);
});

test("G-82: two approvals of one item at once take turns, so the older draft is refused and one version ends approved (APPROVE-RACE)", async () => {
	const w = await world(s, types.dir);
	const url = (s.control as unknown as { options: { connectionString: string } }).options.connectionString;
	const timed = new pg.Pool({ connectionString: url, max: 4, options: "-c lock_timeout=10000" });
	const hold = new pg.Client({ connectionString: s.url, options: "-c lock_timeout=10000" });
	try {
		const lib = library({ pool: timed, entity: w.entity, allowed: operating.provisioning.open_source_allowed, policy: operating.library, publish: w.auth.filePublish });
		const code = codeOf1(w, "race");
		const item = okOf(await lib.submit(code("1.0.0"))).item;
		const approve = (v: string) => lib.approve({ role: w.role("platform-lead"), item, version: v, at: AT });
		okOf(await approve("1.0.0"));
		okOf(await lib.submit(code("1.1.0")));
		okOf(await lib.submit(code("1.2.0")));
		// The event chain held, the newer approval stops at its event; the older one starts while it waits.
		await hold.connect();
		await hold.query("begin");
		await hold.query("select from chain_head for update");
		const waiting = async (n: number) => {
			for (let i = 0; i < 200; i++) {
				if ((await s.admin.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n >= n) return;
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.fail(`fewer than ${n} sessions waited on a lock`);
		};
		const newer = approve("1.2.0");
		await waiting(1);
		const older = approve("1.1.0");
		await waiting(2);
		await hold.query("commit");
		assert.deepEqual([reason(await newer), reason(await older)], ["ok", "older_than_approved"]);
		assert.deepEqual((await s.admin.query("select version, status from library_version where item = $1 order by version", [item])).rows.map((r) => `${r.version}:${r.status}`), ["1.0.0:deprecated", "1.1.0:draft", "1.2.0:approved"]);
	} finally {
		await hold.end();
		await timed.end();
	}
});

test("G-82: a code item lists its dependencies, each under an allowed licence or a terms case decided to allow that dependency and licence (S8)", async () => {
	const w = await world(s, types.dir);
	const code = (slug: string, dependencies: unknown) => ({ ...codeOf1(w, slug)("1.0.0"), dependencies }) as never;
	// The company's cases, since the items are the company's.
	const terms = (subject: { dependency: string; license: string }, outcomes: string[], state = outcomes.length ? "decided" : "open") => termsCase(w, subject, outcomes, state, null);
	assert.deepEqual(await w.lib.submit(code("a", undefined)), { ok: false, reason: "invalid_item", errors: ["a code item lists its dependencies, each with its name, version and licence"] });
	assert.deepEqual(await w.lib.submit({ ...legalOf(w, "deps")("1.0.0"), dependencies: [] } as never), { ok: false, reason: "invalid_item", errors: ["only a code item lists dependencies"] });
	const closed = { name: "closed-lib", version: "2.1.0", license: "LicenseRef-closed" };
	const refused = { ok: false, reason: "dependency_license_not_allowed", errors: ["closed-lib@2.1.0: LicenseRef-closed"] };
	const subject = { dependency: "closed-lib", license: "LicenseRef-closed" };
	assert.deepEqual(await w.lib.submit(code("b", [{ name: "left-pad", version: "1.3.0", license: "MIT" }, closed])), refused);
	// An open case, a decided refusal, a case decided to allow something else, and an allowing case reopened and then
	// refused allow nothing.
	assert.deepEqual(await w.lib.submit(code("c", [{ ...closed, terms_case: await terms(subject, []) }])), refused);
	assert.deepEqual(await w.lib.submit(code("c", [{ ...closed, terms_case: await terms(subject, ["block"]) }])), refused);
	assert.deepEqual(await w.lib.submit(code("c", [{ ...closed, terms_case: await terms({ dependency: "other-lib", license: "LicenseRef-closed" }, ["allow"]) }])), refused);
	assert.deepEqual(await w.lib.submit(code("c", [{ ...closed, terms_case: await terms({ dependency: "closed-lib", license: "LicenseRef-other" }, ["allow"]) }])), refused);
	assert.deepEqual(await w.lib.submit(code("c", [{ ...closed, terms_case: await terms(subject, ["allow", "block"]) }])), refused);
	// An allowing case reopened allows nothing either (p41).
	assert.deepEqual(await w.lib.submit(code("c", [{ ...closed, terms_case: await terms(subject, ["allow"], "open") }])), refused);
	okOf(await w.lib.submit(code("d", [{ ...closed, terms_case: await terms(subject, ["allow_with_conditions"]) }])));
	okOf(await w.lib.submit(code("e", [])));
	await assert.rejects(s.control.query("insert into library_version (item, version, status, title, description, owner_role, author, license, files, provenance, submitted_at) select item, '2.0.0', 'draft', title, description, owner_role, author, license, files, provenance, now() from library_version where item = (select id from library_item where entity = $1 and name = 'e')", [w.entity]), /lists its dependencies/);
});

test("L48: an infra item holds its JSON template, pinned by its one file's SHA-256, with the template's parameters as its variables", async () => {
	const w = await world(s, types.dir);
	const template = { $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#", parameters: { appName: { type: "string" }, business: { type: "string" } }, resources: [] };
	const of = (slug: string, over: Record<string, unknown> = {}) =>
		({ role: w.role("platform-lead"), kind: "infra", slug, business: null, version: "1.0.0", title: "Venture app", description: "A venture's app on Container Apps, scaled to zero.", owner_role: w.role("platform-lead"), license: "company-owned", files: [{ path: "template.json", sha256: templateSha(template) }], variables: ["business", "appName"], template, provenance: { task: null, from: [] }, at: AT, ...over }) as never;
	const refused = ["an infra item holds one JSON template with its parameters, and its one file is pinned to the template's SHA-256"];
	assert.deepEqual(await w.lib.submit(of("a", { template: undefined })), { ok: false, reason: "invalid_item", errors: refused });
	assert.deepEqual(await w.lib.submit(of("a", { files: [{ path: "template.json", sha256: sha256("other") }] })), { ok: false, reason: "invalid_item", errors: refused });
	assert.deepEqual(await w.lib.submit(of("a", { template: { ...template, parameters: undefined } })), { ok: false, reason: "invalid_item", errors: refused });
	assert.deepEqual(await w.lib.submit(of("a", { template: { ...template, cpu: 0.25 } })), { ok: false, reason: "invalid_item", errors: refused });
	assert.deepEqual(await w.lib.submit(of("a", { variables: ["appName"] })), { ok: false, reason: "wrong_variables", errors: ["the template takes appName, business"] });
	assert.deepEqual(await w.lib.submit({ ...legalOf(w, "t")("1.0.0"), template } as never), { ok: false, reason: "invalid_item", errors: ["only an infra item holds a template"] });
	const item = okOf(await w.lib.submit(of("venture-app"))).item;
	assert.equal(reason(await w.lib.approve({ role: w.role("platform-lead"), item, version: "1.0.0", at: AT })), "self_approved");
	assert.equal(reason(await w.lib.approve({ role: w.role("ceo"), item, version: "1.0.0", at: AT })), "not_reviewer");
	okOf(await w.lib.approve({ role: w.role("controller"), item, version: "1.0.0", at: AT }));
	const v = await infraVersion(s.control, w.entity, item, "1.0.0");
	assert.deepEqual(v && [v.status, v.business, v.sha256, [...v.variables].sort(), templateSha(v.template)], ["approved", null, templateSha(template), ["appName", "business"], templateSha(template)]);
	assert.equal(await infraVersion(s.control, w.entity, okOf(await w.lib.submit(codeOf1(w, "not-infra")("1.0.0") as never)).item, "1.0.0"), undefined);
	await assert.rejects(s.control.query("update library_version set template = '{}' where item = $1", [item]), /permission denied/);
});

test("PR-13a: control's submit refuses an infra item whose Container Apps app lacks the office-business tag set to the template's business parameter, app_untagged, and approves a tagged one", async () => {
	const w = await world(s, types.dir);
	const app = (tags?: Record<string, string>) => ({ type: "Microsoft.App/containerApps", apiVersion: "2024-03-01", name: "[parameters('appName')]", location: "[resourceGroup().location]", ...(tags ? { tags } : {}) });
	const templateOf = (resources: unknown[]) => ({ $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#", parameters: { appName: { type: "string" }, business: { type: "string" } }, resources });
	const of = (slug: string, template: Record<string, unknown>) =>
		({ role: w.role("platform-lead"), kind: "infra", slug, business: null, version: "1.0.0", title: "Venture app", description: "A venture's app on Container Apps, scaled to zero.", owner_role: w.role("platform-lead"), license: "company-owned", files: [{ path: "template.json", sha256: templateSha(template) }], variables: ["business", "appName"], template, provenance: { task: null, from: [] }, at: AT }) as never;
	const untagged = { ok: false, reason: "app_untagged", errors: ["[parameters('appName')]"] };
	assert.deepEqual(await w.lib.submit(of("untagged", templateOf([app()]))), untagged);
	assert.deepEqual(await w.lib.submit(of("fixed-tag", templateOf([app({ "office-business": "venture-a" })]))), untagged);
	const item = okOf(await w.lib.submit(of("tagged", templateOf([app({ "office-business": "[parameters('business')]" })])))).item;
	okOf(await w.lib.approve({ role: w.role("controller"), item, version: "1.0.0", at: AT }));
});

test("G-82: at submit, control stores the three nearest other items of its kind on the version, and the card shows them to the reviewer", async () => {
	const w = await world(s, types.dir);
	const written = new Map<string, string>();
	const lib = library({ pool: s.control, entity: w.entity, allowed: operating.provisioning.open_source_allowed, policy: operating.library, publish: w.auth.filePublish, brain: { card: async (c) => (written.set(c.path, c.text), { ok: true }) } });
	const approved = async (slug: string, title: string, description: string) => {
		const item = okOf(await lib.submit({ ...codeOf1(w, slug)("1.0.0"), title, description })).item;
		okOf(await lib.approve({ role: w.role("platform-lead"), item, version: "1.0.0", at: AT }));
		return item;
	};
	const shop = await approved("shop-starter", "Shop starter", "A checkout page with a hosted payment form and a cart.");
	const pay = await approved("pay-form", "Payment form", "A hosted payment form for a checkout.");
	const cart = await approved("cart", "Cart", "A cart for a checkout page.");
	const blog = await approved("blog", "Blog starter", "Posts, tags and a feed.");
	const store = okOf(await lib.submit({ ...codeOf1(w, "store")("1.0.0"), title: "Store starter", description: "A checkout page with a cart and a hosted payment form." }));
	assert.deepEqual(new Set(store.nearest), new Set([shop, pay, cart]));
	assert.deepEqual((await s.admin.query("select nearest from library_version where item = $1", [store.item])).rows[0].nearest, store.nearest);
	assert.deepEqual(frontmatter(written.get("library/code/store/ITEM.md") ?? "").find(([k]) => k === "nearest"), ["nearest", store.nearest]);
	// A new version of an item names three other items, never its own.
	const next = okOf(await lib.submit({ ...codeOf1(w, "shop-starter")("1.1.0"), title: "Shop starter", description: "A checkout page with a hosted payment form and a cart." }));
	assert.deepEqual(new Set(next.nearest), new Set([pay, cart, blog]));
});

test("G-82: an item's nearest list ranks only what its own readers may read: a company item names no venture's private item, and a venture's item its own venture's but no other's (NEAREST-SCOPE, p23)", async () => {
	const w = await world(s, types.dir);
	const brand = (by: string, slug: string, business: BusinessId | null, owner: string) => ({ role: w.role(by), kind: "brand", slug, business, version: "1.0.0", title: `${slug} kit`, description: "Logo, colors and voice for a quiet audio shop.", owner_role: w.role(owner), license: "company-owned", files: [{ path: `${slug}.svg`, sha256: sha256(slug) }], provenance: { task: null, from: [] }, at: AT });
	const approved = async (by: string, slug: string, business: BusinessId | null, owner: string) => {
		const item = okOf(await w.lib.submit(brand(by, slug, business, owner))).item;
		okOf(await w.lib.approve({ role: w.role(owner), item, version: "1.0.0", at: AT }));
		return item;
	};
	const kitA = await approved("designer@biz_a", "quiet-a", w.biz.biz_a, "gm@biz_a");
	await approved("designer@biz_b", "quiet-b", w.biz.biz_b, "gm@biz_b");
	const company = await approved("designer@company", "quiet-company", null, "ceo");
	// A company item, by a venture's designer too, is read by every venture: it names the company's items only.
	assert.deepEqual(okOf(await w.lib.submit(brand("designer@biz_a", "quiet-shared", null, "ceo"))).nearest, [company]);
	// biz_a's item is read by biz_a and the company's roles: its own venture's kit and the company's, not biz_b's.
	assert.deepEqual(new Set(okOf(await w.lib.submit(brand("designer@biz_a", "quiet-a-two", w.biz.biz_a, "gm@biz_a"))).nearest), new Set([kitA, company]));
});

test("search: a caller reads a venture's private items only where the brain lets it read the venture's scope, so of the roles over no business only the CEO does (COMPANY-READER)", async () => {
	const w = await world(s, types.dir);
	const kit = okOf(await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug: "quiet-hours-kit", business: w.biz.biz_a, version: "1.0.0", title: "Quiet Hours kit", description: "A's kit.", owner_role: w.role("gm@biz_a"), license: "company-owned", files: [{ path: "kit.svg", sha256: sha256("kit") }], provenance: { task: null, from: [] }, at: AT })).item;
	okOf(await w.lib.approve({ role: w.role("gm@biz_a"), item: kit, version: "1.0.0", at: AT }));
	const readers = ["ceo", "developer@biz_a", "designer@company", "compliance", "controller", "platform-lead", "independent-reviewer", "developer@biz_b"];
	const sees: string[] = [];
	for (const r of readers) if (okOf(await w.lib.search({ role: w.role(r), kind: "brand", query: "quiet hours kit" })).hits.some((h) => h.item === kit)) sees.push(r);
	assert.deepEqual(sees, ["ceo", "developer@biz_a"]);
});

test("G-82: a support item is approved by its venture's GM, with Compliance first when it states a policy, and a design item by an active designer (PROBE-8)", async () => {
	const w = await world(s, types.dir);
	const sup = (slug: string, states_policy: boolean) => ({ role: w.role("designer@biz_a"), kind: "support", slug, business: w.biz.biz_a, version: "1.0.0", title: "Refund answer", description: "We refund within 30 days.", owner_role: w.role("gm@biz_a"), license: "company-owned", files: [{ path: "a.md", sha256: sha256(slug) }], provenance: { task: null, from: [] }, at: AT, states_policy });
	const approve = (by: string, item: string) => w.lib.approve({ role: w.role(by), item, version: "1.0.0", at: AT });
	assert.deepEqual(await w.lib.submit({ ...sup("answer-x", false), states_policy: undefined } as never), { ok: false, reason: "invalid_item", errors: ["a support item says whether it states a policy"] });
	const a = okOf(await w.lib.submit(sup("answer-a", false))).item;
	assert.deepEqual(await approve("compliance", a), { ok: false, reason: "not_reviewer" });
	okOf(await approve("gm@biz_a", a));
	const b = okOf(await w.lib.submit(sup("answer-b", true))).item;
	assert.deepEqual(await approve("gm@biz_a", b), { ok: false, reason: "policy_unreviewed" });
	await assert.rejects(s.control.query("update library_version set status = 'approved', reviewer = $2, approved_at = now() where item = $1", [b, w.role("gm@biz_a")]), /policy_unreviewed/);
	assert.deepEqual(okOf(await approve("compliance", b)), { item: b, version: "1.0.0", deprecated: [], pending: "gm" });
	assert.equal((await s.admin.query("select status from library_version where item = $1", [b])).rows[0].status, "draft");
	okOf(await approve("gm@biz_a", b));
	assert.deepEqual((await s.admin.query("select status, reviewer, policy_reviewer from library_version where item = $1", [b])).rows[0], { status: "approved", reviewer: w.role("gm@biz_a"), policy_reviewer: w.role("compliance") });
	// A design item: a worker whose skill is designer, while active.
	// The worker rows go in with foreign keys off: their plan account and staffing request are not this test's subject.
	const route = "route_x";
	const hire = (role: string, skill: string, state: string) =>
		`insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at, retired_at, retired_reason) values ('${w.role(role)}', '${w.entity}', '${w.biz.biz_a}', '${skill}', '{x.y}', 'fast', '${route}', 1, '${state}', '${w.role("gm@biz_a")}', 'stf_x', now(), ${state === "retired" ? "now(), 'idle'" : "null, null"});`;
	await s.admin.query(`set session_replication_role = replica; ${hire("designer@biz_a", "designer", "active")} ${hire("developer@biz_a", "developer", "active")} ${hire("designer@biz_b", "designer", "retired")} set session_replication_role = origin;`);
	const design = okOf(await w.lib.submit({ role: w.role("designer@company"), kind: "design", slug: "system", business: null, version: "1.0.0", title: "Design system", description: "Tokens and components.", owner_role: w.role("designer@company"), license: "company-owned", ...tagged("system", "1.0.0"), provenance: { task: w.made, from: [] }, at: AT })).item;
	assert.deepEqual(await approve("developer@biz_a", design), { ok: false, reason: "not_reviewer" });
	assert.deepEqual(await approve("designer@biz_b", design), { ok: false, reason: "not_reviewer" });
	// A designer decides the version's publish under an infra delegation of its own, so one without it approves nothing.
	assert.deepEqual(await approve("designer@biz_a", design), { ok: false, reason: "no_delegation" });
	await w.delegated("designer@biz_a");
	okOf(await approve("designer@biz_a", design));
});

test("G-82: a legal approval takes counsel's confirmation from the template registry for that version's file, never from the reviewer", async () => {
	const w = await world(s, types.dir);
	const v1 = legalOf(w, "privacy")("1.0.0");
	const sha = v1.files[0]!.sha256;
	const item = okOf(await w.lib.submit(v1)).item;
	const byReviewer = { role: w.role("independent-reviewer"), item, version: "1.0.0", at: AT, counsel: { confirmed_by: "Anyone At All", confirmed_on: "2026-12-01", sha256: sha } };
	assert.deepEqual(await w.lib.approve(byReviewer as never), { ok: false, reason: "legal_unconfirmed" });
	// Another template's confirmation, and a confirmation of text that has since changed, confirm nothing here.
	w.confirm(sha256("another template"), "privacy.md");
	w.templates.push({ id: "stale", file: "privacy.md", sha256: sha, counsel: { confirmed_by: "Fixture Counsel", confirmed_on: "2026-11-01", sha256: sha256("the text before") } });
	assert.deepEqual(await w.lib.approve(byReviewer as never), { ok: false, reason: "legal_unconfirmed" });
	w.confirm(sha, "privacy.md");
	okOf(await w.lib.approve(byReviewer as never));
	assert.deepEqual((await s.admin.query("select counsel from library_version where item = $1", [item])).rows[0].counsel, { confirmed_by: "Fixture Counsel", confirmed_on: "2026-12-01", sha256: sha });
	// playbooks/templates.json records no confirmation today, so control with the repository's registry approves no
	// legal item, as the launch gate already holds.
	const repo = library({ pool: s.control, entity: w.entity, allowed: operating.provisioning.open_source_allowed, policy: operating.library });
	const t = loadLibrary().templates.get("terms-of-service")!;
	const real = okOf(await repo.submit({ ...legalOf(w, "terms-of-service")("1.0.0"), files: [{ path: `playbooks/${t.file}`, sha256: sha256(t.text) }] })).item;
	assert.deepEqual(await repo.approve({ role: w.role("independent-reviewer"), item: real, version: "1.0.0", at: AT }), { ok: false, reason: "legal_unconfirmed" });
});

test("G-82: counsel's confirmation counts only for a legal version's file at its template's path in playbooks/, in control and the database (TEMPLATE-OPT-IN)", async () => {
	const w = await world(s, types.dir);
	// Counsel confirmed the text at playbooks/terms-of-service.md once; this version pins that text under another path.
	const old = sha256("the terms before the law changed");
	w.confirm(old, "terms-of-service.md");
	const item = okOf(await w.lib.submit({ ...legalOf(w, "terms-of-service")("1.0.0"), files: [{ path: "terms-of-service.md", sha256: old }] })).item;
	assert.deepEqual(await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.0.0", at: AT }), { ok: false, reason: "legal_unconfirmed" });
	// A direct approval naming that confirmation is refused too, so no instance can stand on such a version for the
	// launch gate to pass over: the gate compares the files at playbooks/<file>.
	await assert.rejects(s.control.query("update library_version set status = 'approved', reviewer = $2, counsel = $3, approved_at = now() where item = $1", [item, w.role("independent-reviewer"), counsel(old)]), /legal_unconfirmed/);
	okOf(await w.lib.submit({ ...legalOf(w, "terms-of-service")("1.1.0"), files: [{ path: "playbooks/terms-of-service.md", sha256: old }] }));
	okOf(await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.1.0", at: AT }));
});

test("G-81: a search record cites control's log of its run's search, and is refused when it departs from it (PROBE-5)", async () => {
	const w = await world(s, types.dir);
	const terms = await publishLegal(w, "terms-of-service", ["1.0.0"]);
	const kit = okOf(await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug: "kit-a", business: w.biz.biz_a, version: "1.0.0", title: "Quiet Hours kit", description: "A's kit.", owner_role: w.role("gm@biz_a"), license: "company-owned", files: [{ path: "logo.svg", sha256: sha256("logo") }], provenance: { task: null, from: [] }, at: AT })).item;
	okOf(await w.lib.approve({ role: w.role("gm@biz_a"), item: kit, version: "1.0.0", at: AT }));
	const verdict = async (run: string) => {
		const v = await w.tc.judgeRun(run);
		return v.ok ? (v.verdict.via === "library" ? v.verdict.reason : `${v.verdict.via}:${"accepted" in v.verdict && v.verdict.accepted}`) : `refused:${v.reason}`;
	};
	const legal = async (query: string, record: (x: { search: string; hits: { item: string }[] }) => object) => {
		const t = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
		const x = await w.searched(t, "compliance", "legal", query);
		const run = await w.ran(t, "compliance", { query, ...record(x) }, x.run);
		// The database's own check, called as office_control, answers the same: its code, or null for an accepted record.
		const db = (await s.control.query("select library_search_problem($1, $2) as p", [run, t])).rows[0].p;
		const v = await verdict(run);
		assert.equal(db ?? "reviewer:true", v, `the database answers ${db}`);
		return v;
	};
	// The log holds the caller, its business, its run, the query and the hits in order.
	const t0 = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
	const x0 = await w.searched(t0, "compliance", "legal", "terms of service");
	assert.deepEqual((await s.admin.query("select role, business, run, kind, query, hits from library_search where id = $1", [x0.search])).rows[0], { role: w.role("compliance"), business: null, run: x0.run, kind: "legal", query: "terms of service", hits: [{ item: terms, version: "1.0.0", status: "approved" }] });
	// A "new" decision beside an approved hit it never considered.
	assert.equal(await legal("terms of service", (x) => ({ search: x.search, considered: [], decision: { kind: "new", reason: "I prefer my own" } })), "hits_not_considered");
	// A considered list, and a reuse, that the search never returned.
	assert.equal(await legal("zzzz qqqq", (x) => ({ search: x.search, considered: [terms], decision: { kind: "reuse", item: terms, version: "1.0.0" } })), "not_in_search");
	// Another venture's private kit, which biz_b's search cannot return.
	const tb = await w.task("designer.brand_kit", w.biz.biz_b, "designer@biz_b");
	const xb = await w.searched(tb, "designer@biz_b", "brand", "quiet hours kit");
	assert.deepEqual(xb.hits, []);
	assert.equal(await verdict(await w.ran(tb, "designer@biz_b", { query: "quiet hours kit", search: xb.search, considered: [kit], decision: { kind: "reuse", item: kit, version: "1.0.0" } }, xb.run)), "not_in_search");
	// A query that is not the logged one, a search of another run, and no search at all.
	assert.equal(await legal("terms of service", (x) => ({ query: "terms", search: x.search, considered: [terms], decision: { kind: "reuse", item: terms, version: "1.0.0" } })), "query_mismatch");
	assert.equal(await legal("terms of service", () => ({ search: x0.search, considered: [terms], decision: { kind: "reuse", item: terms, version: "1.0.0" } })), "search_other_run");
	assert.equal(await legal("terms of service", () => ({ considered: [terms], decision: { kind: "reuse", item: terms, version: "1.0.0" } })), "search_not_logged");
	// A record that matches its search is accepted, a reuse of the hit or a "new" that considered it.
	assert.equal(await legal("terms of service", (x) => ({ search: x.search, considered: x.hits.map((h) => h.item), decision: { kind: "reuse", item: terms, version: "1.0.0" } })), "reviewer:true");
	assert.equal(await legal("terms of service", (x) => ({ search: x.search, considered: [terms], decision: { kind: "new", reason: "these terms do not cover a physical good" } })), "reviewer:true");
	// A query that differs from the logged one only in case or spaces is another query (p18), and a query of letters in
	// any script is a search on either cluster locale (p21).
	assert.equal(await legal("terms of service", (x) => ({ query: "Terms  of service", search: x.search, considered: [terms], decision: { kind: "reuse", item: terms, version: "1.0.0" } })), "query_mismatch");
	assert.equal(await legal("中文", (x) => ({ search: x.search, considered: x.hits.map((h) => h.item), decision: { kind: "new", reason: "no template is written in Chinese" } })), "reviewer:true");
	// A search names only its caller's run.
	assert.equal((await w.lib.search({ role: w.role("designer@biz_b"), kind: "legal", query: "terms", run: x0.run })).ok, false);
});

test("G-81: a record cites only a search its run logged before it recorded its result, in control and the database alike (SEARCH-AFTER-RESULT)", async () => {
	const w = await world(s, types.dir);
	const t = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
	const run = await w.started(t, "compliance");
	// The result first, then the search, then the record citing it, each in its own transaction.
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'fixture.result', $3, $4)", [run, t, JSON.stringify({ summary: "ok" }), sha256(JSON.stringify({ summary: "ok" }))]);
	const x = okOf(await w.lib.search({ role: w.role("compliance"), kind: "legal", query: "terms", run }));
	const body = { query: "terms", search: x.search, considered: [], decision: { kind: "new", reason: "made it first" } };
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 2, $2, 'library.search', $3, $4)", [run, t, JSON.stringify(body), sha256(JSON.stringify(body))]);
	await s.admin.query("update agent_run set finished_at = now() where id = $1", [run]);
	assert.equal((await s.control.query("select library_search_problem($1, $2) as p", [run, t])).rows[0].p, "search_after_result");
	const v = await w.tc.judgeRun(run);
	assert.ok(v.ok && v.verdict.via === "library" && v.verdict.reason === "search_after_result", JSON.stringify(v));
	// The log's time is the database's: a caller's `at` before the result changes nothing (SEARCH-AT).
	const t2 = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
	const run2 = await w.started(t2, "compliance");
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'fixture.result', $3, $4)", [run2, t2, JSON.stringify({ summary: "ok" }), sha256(JSON.stringify({ summary: "ok" }))]);
	const x2 = okOf(await w.lib.search({ role: w.role("compliance"), kind: "legal", query: "terms", run: run2, at: "2026-01-01T00:00:00.000Z" } as Parameters<typeof w.lib.search>[0]));
	const body2 = { ...body, search: x2.search };
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 2, $2, 'library.search', $3, $4)", [run2, t2, JSON.stringify(body2), sha256(JSON.stringify(body2))]);
	assert.equal((await s.control.query("select library_search_problem($1, $2) as p", [run2, t2])).rows[0].p, "search_after_result");
});

test("G-81: a result is a report of the task type's output kind, so a progress note before the search is none, for a run and a person's acceptance alike (PROGRESS-FIRST)", async () => {
	const w = await world(s, types.dir);
	const report = (run: string, t: string, n: number, kind: string, body: object) =>
		s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, $2, $3, $4, $5, $6)", [run, n, t, kind, JSON.stringify(body), sha256(JSON.stringify(body))]);
	const record = (x: { search: string; hits: { item: string }[] }) => ({ query: "terms of service", search: x.search, considered: x.hits.map((h) => h.item), decision: { kind: "new", reason: "nothing fits" } });
	// A run notes its progress, then searches, records its citation and reports its result.
	const t = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
	const run = await w.started(t, "compliance");
	await report(run, t, 1, "progress.note", { note: "reading the brief" });
	const x = okOf(await w.lib.search({ role: w.role("compliance"), kind: "legal", query: "terms of service", run }));
	await report(run, t, 2, "library.search", record(x));
	await report(run, t, 3, OUTPUT, { summary: "ok" });
	await s.admin.query("update agent_run set finished_at = now() where id = $1", [run]);
	assert.equal((await s.control.query("select library_search_problem($1, $2) as p", [run, t])).rows[0].p, null);
	assert.equal(await reuseProblem(s.control, w.entity, { run, task: t, result: OUTPUT }), null);
	const v = await w.tc.judgeRun(run);
	assert.ok(v.ok && v.verdict.via !== "person" && v.verdict.accepted, JSON.stringify(v));
	// A person's acceptance: run A searches, records and reports its result; a redo B only notes its progress. A's
	// result is still the task's newest, so A is judged on its own record.
	const p = await w.task("compliance.counsel_terms", w.biz.biz_b, "compliance");
	const a = await w.searched(p, "compliance", "legal", "terms of service");
	await w.ran(p, "compliance", record(a), a.run);
	const b = await w.started(p, "compliance");
	await report(b, p, 1, "progress.note", { note: "checking the terms again" });
	await s.admin.query("update agent_run set finished_at = now() where id = $1", [b]);
	assert.equal(await reuseProblem(s.control, w.entity, { run: null, task: p, result: OUTPUT }), null);
	assert.equal((await s.control.query("select library_search_problem(null, $1) as p", [p])).rows[0].p, null);
	assert.equal(reason(await w.tc.acceptByPerson({ task: p, by: w.role("counsel"), accepted: true, reason: null })), "ok");
	// The database reads the output kind the loaded registry wrote beside each type's library kind.
	assert.deepEqual((await s.admin.query("select reusable_kind, result_kind from task_type where name = 'compliance.legal_documents'")).rows, [{ reusable_kind: "legal", result_kind: OUTPUT }]);
});

test("G-81 in the database: a search row takes the database's clock, so a direct write backdated before the result is judged search_after_result (DB-SEARCH-CLOCK)", async () => {
	const w = await world(s, types.dir);
	const t = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
	const run = await w.started(t, "compliance");
	const result = { summary: "ok" };
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'fixture.result', $3, $4)", [run, t, JSON.stringify(result), sha256(JSON.stringify(result))]);
	const row = (
		await s.control.query("insert into library_search (entity, role, business, run, kind, query, adapt, hits, searched_at) values ($1, $2, null, $3, 'legal', 'terms', false, '[]', now() - interval '1 day') returning id, searched_at = now() as now", [w.entity, w.role("compliance"), run])
	).rows[0];
	assert.equal(row.now, true, "the backdated time is the database's now()");
	const body = { query: "terms", search: String(row.id), considered: [], decision: { kind: "new", reason: "made it first" } };
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 2, $2, 'library.search', $3, $4)", [run, t, JSON.stringify(body), sha256(JSON.stringify(body))]);
	assert.equal((await s.control.query("select library_search_problem($1, $2) as p", [run, t])).rows[0].p, "search_after_result");
	assert.equal(await reuseProblem(s.control, w.entity, { run, task: t, result: OUTPUT }), "search_after_result");
});

test("G-81 in the database: a result report takes the database's clock, so a direct write forward-dated past its search is judged search_after_result (DB-REPORT-CLOCK)", async () => {
	const w = await world(s, types.dir);
	const t = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
	const run = await w.started(t, "compliance");
	const result = { summary: "ok" };
	const row = (
		await s.control.query("insert into task_report (run, n, task, kind, body, body_sha256, recorded_at) values ($1, 1, $2, 'fixture.result', $3, $4, now() + interval '1 day') returning recorded_at = now() as now", [run, t, JSON.stringify(result), sha256(JSON.stringify(result))])
	).rows[0];
	assert.equal(row.now, true, "the forward-dated time is the database's now()");
	const x = okOf(await w.lib.search({ role: w.role("compliance"), kind: "legal", query: "terms", run }));
	const body = { query: "terms", search: x.search, considered: [], decision: { kind: "new", reason: "made it first" } };
	await s.control.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 2, $2, 'library.search', $3, $4)", [run, t, JSON.stringify(body), sha256(JSON.stringify(body))]);
	await s.admin.query("update agent_run set finished_at = now() where id = $1", [run]);
	assert.equal((await s.control.query("select library_search_problem($1, $2) as p", [run, t])).rows[0].p, "search_after_result");
	assert.equal(await reuseProblem(s.control, w.entity, { run, task: t, result: OUTPUT }), "search_after_result");
	const v = await w.tc.judgeRun(run);
	assert.ok(v.ok && v.verdict.via === "library" && v.verdict.reason === "search_after_result", JSON.stringify(v));
});

test("G-81: a person's acceptance judges the run that recorded the task's newest result, on that run's own record, in control, the database and acceptByPerson alike (SEARCH-AFTER-RESULT-PERSON, PERSON-REDO, OVERLAP)", async () => {
	const w = await world(s, types.dir);
	const task = () => w.task("compliance.counsel_terms", w.biz.biz_b, "compliance");
	const finish = (run: string) => s.admin.query("update agent_run set finished_at = now() where id = $1", [run]);
	const record = (x: { search: string; hits: { item: string }[] }) => ({ query: "terms of service", search: x.search, considered: x.hits.map((h) => h.item), decision: { kind: "new", reason: "nothing fits" } });
	// A run that searched and reports only the record citing its search, with no result.
	const citationOnly = (t: string, x: { run: string; search: string; hits: { item: string }[] }) =>
		s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'library.search', $3, $4)", [x.run, t, JSON.stringify(record(x)), sha256(JSON.stringify(record(x)))]);
	// The answer of each path: control's reuseProblem, 0042's library_search_problem, and acceptByPerson.
	const answers = async (t: string) => [
		(await reuseProblem(s.control, w.entity, { run: null, task: t, result: OUTPUT })) ?? "ok",
		(await s.control.query("select library_search_problem(null, $1) as p", [t])).rows[0].p ?? "ok",
		reason(await w.tc.acceptByPerson({ task: t, by: w.role("counsel"), accepted: true, reason: null })),
	];
	const all = (code: string) => [code, code, code];
	// A redo: run A searches and reports, then run B searches and reports. B's record citing B's search is accepted, and
	// one citing A's older search is stale.
	for (const [cite, code] of [["b", "ok"], ["a", "stale_search"]] as const) {
		const t = await task();
		const a = await w.searched(t, "compliance", "legal", "terms of service");
		await w.ran(t, "compliance", record(a), a.run);
		const b = await w.searched(t, "compliance", "legal", "terms of service");
		await w.ran(t, "compliance", record(cite === "b" ? b : a), b.run);
		assert.deepEqual(await answers(t), all(code), `B cites ${cite}'s search`);
	}
	// A redo that recorded a result with no search and no record: A's record is the newest, and its search is stale.
	{
		const t = await task();
		const a = await w.searched(t, "compliance", "legal", "terms of service");
		await w.ran(t, "compliance", record(a), a.run);
		await w.ran(t, "compliance");
		assert.deepEqual(await answers(t), all("stale_search"));
	}
	// Runs that overlap: A starts first; B searches, reports its result and records; then A reports the task's newest
	// result with no search of its own. A's result is judged, and B's search is stale for it.
	{
		const t = await task();
		const a = await w.started(t, "compliance");
		const b = await w.searched(t, "compliance", "legal", "terms of service");
		await w.ran(t, "compliance", record(b), b.run);
		await w.ran(t, "compliance", undefined, a);
		assert.deepEqual(await answers(t), all("stale_search"), "the newest result is A's, made with no search");
	}
	// A good run A (search, result, record), then a run B that only searches and records: A's result is judged on A's
	// own record, not on the task's newest.
	{
		const t = await task();
		const a = await w.searched(t, "compliance", "legal", "terms of service");
		await w.ran(t, "compliance", record(a), a.run);
		const b = await w.searched(t, "compliance", "legal", "terms of service");
		await citationOnly(t, b);
		await finish(b.run);
		assert.deepEqual(await answers(t), all("ok"));
	}
	// Two runs that started at one instant, in both id orders: the answer follows the order their results were
	// recorded, never the runs' ids. A good run searches, reports and records; a bare run only reports.
	for (const last of ["good", "bare"] as const)
		for (const low of ["good", "bare"] as const) {
			const t = await task();
			const ids = [newId("agent_run"), newId("agent_run")].sort();
			const [good, bare] = low === "good" ? [ids[0]!, ids[1]!] : [ids[1]!, ids[0]!];
			await s.admin.query("insert into agent_run (id, task, role, entity, started_at) select unnest($1::text[]), $2, $3, $4, now() - interval '1 hour'", [[good, bare], t, w.role("compliance"), w.entity]);
			if (last === "good") await w.ran(t, "compliance", undefined, bare);
			const x = okOf(await w.lib.search({ role: w.role("compliance"), kind: "legal", query: "terms of service", run: good }));
			await w.ran(t, "compliance", record(x), good);
			if (last === "bare") await w.ran(t, "compliance", undefined, bare);
			assert.deepEqual(await answers(t), all(last === "good" ? "ok" : "stale_search"), `${last}'s result is the newest, ${low} has the lower id`);
		}
	// The same two runs with every report written in one transaction, at one instant: the runs' ids break the tie, and
	// every path breaks it alike, in both id orders.
	for (const low of ["good", "bare"] as const) {
		const t = await task();
		const ids = [newId("agent_run"), newId("agent_run")].sort();
		const [good, bare] = low === "good" ? [ids[0]!, ids[1]!] : [ids[1]!, ids[0]!];
		await s.admin.query("insert into agent_run (id, task, role, entity, started_at) select unnest($1::text[]), $2, $3, $4, now() - interval '1 hour'", [[good, bare], t, w.role("compliance"), w.entity]);
		const x = okOf(await w.lib.search({ role: w.role("compliance"), kind: "legal", query: "terms of service", run: good }));
		await s.admin.query("update agent_run set finished_at = now() where id = any($1)", [[good, bare]]);
		const c = await s.admin.connect();
		try {
			await c.query("begin");
			for (const [run, n, kind, body] of [[good, 1, OUTPUT, { summary: "ok" }], [good, 2, "library.search", record(x)], [bare, 1, OUTPUT, { summary: "ok" }]] as const)
				await c.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, $2, $3, $4, $5, $6)", [run, n, t, kind, JSON.stringify(body), sha256(JSON.stringify(body))]);
			await c.query("commit");
		} finally {
			c.release();
		}
		const [control, db, person] = await answers(t);
		assert.ok(control === db && db === person && ["ok", "stale_search"].includes(control!), `${low} has the lower id: ${control} ${db} ${person}`);
	}
	// A task whose only run searched and recorded, with no result: the search's own run is judged, and nothing it made
	// came before its search.
	{
		const t = await task();
		const a = await w.searched(t, "compliance", "legal", "terms of service");
		await citationOnly(t, a);
		await finish(a.run);
		assert.deepEqual(await answers(t), all("ok"));
	}
	// Run A records the result; run B, which records no result, then searches and records the citation. A's result is
	// judged on the task's newest record, B's, and B's search came after it (the third verifier's attack).
	{
		const t = await task();
		const a = await w.started(t, "compliance");
		await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'fixture.result', $3, $4)", [a, t, JSON.stringify({ summary: "ok" }), sha256(JSON.stringify({ summary: "ok" }))]);
		const b = await w.searched(t, "compliance", "legal", "terms of service");
		await citationOnly(t, b);
		assert.deepEqual(await answers(t), all("search_after_result"));
	}
	// A task with no run has no record.
	assert.deepEqual(await answers(await task()), all("missing_search"));
});

test("G-81: a record citing its search id with a leading zero is refused as search_not_logged by control and the database alike (SEARCH-ID-ZERO)", async () => {
	const w = await world(s, types.dir);
	const t = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
	const x = await w.searched(t, "compliance", "legal", "terms of service");
	const run = await w.ran(t, "compliance", { query: "terms of service", search: `0${x.search}`, considered: [], decision: { kind: "new", reason: "nothing fits" } }, x.run);
	assert.equal((await s.control.query("select library_search_problem($1, $2) as p", [run, t])).rows[0].p, "search_not_logged");
	const v = await w.tc.judgeRun(run);
	assert.ok(v.ok && v.verdict.via === "library" && v.verdict.reason === "search_not_logged", JSON.stringify(v));
});

test("item cards: a title with a C1 control character, U+0085, is invalid_item in control, as Postgres's [[:cntrl:]] refuses it (CNTRL-NEL)", async () => {
	const w = await world(s, types.dir);
	assert.deepEqual(await w.lib.submit({ ...codeOf1(w, "nel")("1.0.0"), title: "Starter\u0085status: approved" }), { ok: false, reason: "invalid_item", errors: ["the title and the license hold no control character"] });
	assert.equal((await s.control.query("select $1::text ~ '[[:cntrl:]]' as c", ["\u0085"])).rows[0].c, true, "the database's class holds U+0085 on this cluster");
});

test("G-81: a person accepts a reusable result only with a valid search record of its task, and rejects one without", async () => {
	const w = await world(s, types.dir);
	const terms = await publishLegal(w, "terms-of-service", ["1.0.0"]);
	const reuse = { kind: "reuse", item: terms, version: "1.0.0" };
	const answer = async (task: string, accepted = true) => reason(await w.tc.acceptByPerson({ task, by: w.role("counsel"), accepted, reason: accepted ? null : "no search" }));
	const searchedTask = async () => {
		const t = await w.task("compliance.counsel_terms", w.biz.biz_b, "compliance");
		return { t, ...(await w.searched(t, "compliance", "legal", "terms of service")) };
	};
	// No search record, then a record that cites another task's search: both refused, and nothing is recorded.
	const bare = await w.task("compliance.counsel_terms", w.biz.biz_b, "compliance");
	await w.ran(bare, "compliance");
	assert.equal(await answer(bare), "missing_search");
	const a = await searchedTask();
	const b = await searchedTask();
	await w.ran(b.t, "compliance", { query: "terms of service", search: a.search, considered: [terms], decision: reuse }, b.run);
	assert.equal(await answer(b.t), "search_other_run");
	assert.equal((await s.admin.query("select count(*)::int as n from task_acceptance where task = any($1)", [[bare, b.t]])).rows[0].n, 0);
	// A record of the task's own search that reuses its hit is accepted, and a rejection needs no record.
	await w.ran(a.t, "compliance", { query: "terms of service", search: a.search, considered: [terms], decision: reuse }, a.run);
	assert.equal(await answer(a.t), "ok");
	assert.equal(await answer(bare, false), "ok");
	assert.deepEqual((await s.admin.query("select task, via, accepted from task_acceptance where task = any($1) order by accepted", [[bare, a.t]])).rows, [
		{ task: bare, via: "person", accepted: false },
		{ task: a.t, via: "person", accepted: true },
	]);
});

test("search reads any letter and the slug, a query with no letter or digit is no search in control and the database alike, and the database refuses another venture's private item (N2, N3, N8)", async () => {
	const w = await world(s, types.dir);
	const privacy = okOf(await w.lib.submit({ ...legalOf(w, "lfpdppp-notice")("1.0.0"), title: "Aviso de privacidad", description: "Nuestra política de privacidad." })).item;
	w.confirm(sha256("lfpdppp-notice@1.0.0"), "lfpdppp-notice.md");
	okOf(await w.lib.approve({ role: w.role("independent-reviewer"), item: privacy, version: "1.0.0", at: AT }));
	for (const query of ["política", "lfpdppp"]) {
		const r = await w.lib.search({ role: w.role("compliance"), kind: "legal", query });
		assert.deepEqual(r.ok && r.value.hits.map((h) => h.item), [privacy], query);
	}
	// A record whose query holds no letter or digit, a no-break space or an em space, is no search record anywhere.
	for (const query of [" ", " ", " - "]) {
		const t = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
		const x = await w.searched(t, "compliance", "legal", query);
		const run = await w.ran(t, "compliance", { query, search: x.search, considered: [], decision: { kind: "new", reason: "nothing" } }, x.run);
		const v = await w.tc.judgeRun(run);
		assert.equal(v.ok && v.verdict.via === "library" ? v.verdict.reason : JSON.stringify(v), "missing_search", JSON.stringify(query));
		assert.equal((await s.control.query("select library_search_problem($1, $2) as p", [run, t])).rows[0].p, "missing_search", JSON.stringify(query));
	}
	// A direct write of biz_b's instance of biz_a's own brand kit.
	const kit = okOf(await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug: "kit-a", business: w.biz.biz_a, version: "1.0.0", title: "Kit", description: "A's kit.", owner_role: w.role("gm@biz_a"), license: "company-owned", files: [{ path: "logo.svg", sha256: sha256("logo") }], provenance: { task: null, from: [] }, at: AT })).item;
	okOf(await w.lib.approve({ role: w.role("gm@biz_a"), item: kit, version: "1.0.0", at: AT }));
	const tb = await w.task("compliance.memo", w.biz.biz_b, "compliance");
	await assert.rejects(s.control.query("insert into library_instance (business, item, version, task, recorded_at) values ($1, $2, '1.0.0', $3, now())", [w.biz.biz_b, kit, tb]), /another business's item/);
});

test("L139: a brand, vendor or support version keeps each file's text, held to its SHA-256 by the library and the database, and nothing changes it", async () => {
	const w = await world(s, types.dir);
	const kit = (slug: string, texts: Record<string, string> | undefined, files = [{ path: "BRAND.md", sha256: sha256("# Quiet\n") }]) => ({ role: w.role("designer@biz_a"), kind: "brand", slug, business: w.biz.biz_a, version: "1.0.0", title: "Kit", description: "A's kit.", owner_role: w.role("gm@biz_a"), license: "company-owned", files, ...(texts ? { texts } : {}), provenance: { task: w.made, from: [] }, at: AT });
	const item = okOf(await w.lib.submit(kit("kept", { "BRAND.md": "# Quiet\n" }))).item;
	assert.deepEqual((await s.admin.query("select texts from library_version where item = $1", [item])).rows[0].texts, { "BRAND.md": "# Quiet\n" });
	for (const texts of [{ "BRAND.md": "# Loud\n" }, { "other.md": "# Quiet\n" }, { "BRAND.md": "# Quiet\n", "extra.md": "x" }, {}] as Record<string, string>[]) assert.equal(reason(await w.lib.submit(kit("wrong", texts))), "invalid_item", JSON.stringify(texts));
	assert.equal(reason(await w.lib.submit({ ...codeOf1(w, "starter-t")("1.0.0"), texts: { x: "y" } })), "invalid_item", "a code item's text is at its commit");
	assert.equal(reason(await w.lib.submit(kit("leak", { "BRAND.md": "jane.doe@example.com" }, [{ path: "BRAND.md", sha256: sha256("jane.doe@example.com") }]))), "scan");
	// The database holds a direct write to the same pins, and control may not change what a version keeps.
	const write = (texts: unknown) => s.control.query("insert into library_version (item, version, status, title, description, owner_role, author, license, files, provenance, submitted_at, texts) select item, '2.0.0', 'draft', title, description, owner_role, author, license, files, provenance, submitted_at, $2 from library_version where item = $1", [item, JSON.stringify(texts)]);
	for (const texts of [{ "BRAND.md": "# Loud\n" }, { "other.md": "# Quiet\n" }, { "BRAND.md": "# Quiet\n", "extra.md": "x" }, { "BRAND.md": null }, ["# Quiet\n"]]) await assert.rejects(write(texts), /library_version_check|library_texts_pinned|violates check constraint/, JSON.stringify(texts));
	await assert.rejects(s.control.query("update library_version set texts = null where item = $1", [item]), /permission denied/);
});

// A card's frontmatter as its keys, each value parsed as JSON, which YAML reads too: no value adds a key.
const frontmatter = (text: string) => text.split("\n---\n")[0]!.split("\n").slice(1).map((l) => {
	const i = l.indexOf(": ");
	return [l.slice(0, i), JSON.parse(l.slice(i + 2))] as const;
});

test("item cards: a title or license with a control character is refused, every value is JSON, and the scan covers provenance (PROBE-2, PROBE-3)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "library-brain-"));
	try {
		const w = await world(s, types.dir, { brainDir: dir });
		const code = codeOf1(w, "starter");
		const rows = async () => (await s.admin.query("select count(*)::int as n from library_version v join library_item i on i.id = v.item where i.entity = $1", [w.entity])).rows[0].n;
		assert.deepEqual(await w.lib.submit({ ...code("1.0.0"), title: "Starter\nstatus: approved\nreviewer: platform-lead" }), { ok: false, reason: "invalid_item", errors: ["the title and the license hold no control character"] });
		assert.deepEqual(await w.lib.submit({ ...code("1.0.0"), license: "MIT\rstatus: approved" }), { ok: false, reason: "invalid_item", errors: ["the title and the license hold no control character"] });
		const leak = await w.lib.submit({ ...code("1.0.0"), provenance: { task: w.made, from: ["jane.doe@example.com"] } });
		assert.equal(leak.ok ? "" : leak.reason, "scan");
		assert.equal(await rows(), 0);
		assert.equal(await w.brain!.cardText("library/code/starter/ITEM.md"), null);
		// A title that reads like a key stays one value.
		const title = 'Starter status: approved # "quoted" reviewer: me';
		okOf(await w.lib.submit({ ...code("1.0.0"), title }));
		const head = frontmatter((await w.brain!.cardText("library/code/starter/ITEM.md")) ?? "");
		assert.deepEqual(head.filter(([k]) => k === "status"), [["status", "draft"]]);
		assert.deepEqual(head.find(([k]) => k === "title"), ["title", title]);
		assert.deepEqual(new Set(head.map(([k]) => k)).size, head.length);
		// The database refuses a control character on a direct write.
		await assert.rejects(s.control.query("insert into library_version (item, version, status, title, description, owner_role, author, license, files, provenance, submitted_at, dependencies, commit_sha) select item, '2.0.0', 'draft', E'A\\nstatus: approved', description, owner_role, author, license, $2, provenance, now(), dependencies, $3 from library_version where item = (select id from library_item where entity = $1)", [w.entity, JSON.stringify(tagged("starter", "2.0.0").files), tagged("starter", "2.0.0").commit]), /library_version_title_check/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("item cards: a card the brain refuses comes back to the caller as card_refused, and `cards` writes it once the brain takes it", async () => {
	const w = await world(s, types.dir);
	let refusing = true;
	const written = new Map<string, string>();
	const brainStub = { card: async (c: { path: string; text: string }) => (refusing ? { ok: false as const, reason: "locked", errors: ["the brain's lock is held"] } : (written.set(c.path, c.text), { ok: true as const })) };
	const lib = library({ pool: s.control, entity: w.entity, allowed: operating.provisioning.open_source_allowed, policy: operating.library, brain: brainStub });
	const r = await lib.submit(codeOf1(w, "held")("1.0.0"));
	assert.deepEqual(r, { ok: false, reason: "card_refused", errors: ["locked", "the brain's lock is held"] });
	assert.equal((await s.admin.query("select count(*)::int as n from library_version v join library_item i on i.id = v.item where i.entity = $1", [w.entity])).rows[0].n, 1, "the row stands");
	assert.deepEqual(await lib.cards(AT), { refused: [{ item: (await s.admin.query("select id from library_item where entity = $1", [w.entity])).rows[0].id, reason: "locked" }] });
	refusing = false;
	assert.deepEqual(await lib.cards(AT), { refused: [] });
	assert.match(written.get("library/code/held/ITEM.md") ?? "", /\nstatus: "draft"\n/);
});

test("item cards: each item's ITEM.md in the brain's library/ directory follows its rows, the replay passes over them, and the scan refuses before anything is stored", async () => {
	const dir = mkdtempSync(join(tmpdir(), "library-brain-"));
	try {
		const w = await world(s, types.dir, { brainDir: dir });
		const brand = { role: w.role("designer@biz_a"), kind: "brand", slug: "quiet-hours", business: w.biz.biz_a, version: "1.0.0", title: "Quiet Hours brand kit", description: "Name, logo, colors and voice.", owner_role: w.role("gm@biz_a"), license: "company-owned", files: [{ path: "logo.svg", sha256: sha256("logo") }], provenance: { task: null, from: [] }, at: AT };
		const r = await w.lib.submit(brand);
		assert.ok(r.ok);
		const path = `ventures/${w.biz.biz_a}/library/brand/quiet-hours/ITEM.md`;
		assert.match((await w.brain!.cardText(path)) ?? "", /^---\nid: "lib_\w+"\nkind: "brand"\ntitle: "Quiet Hours brand kit"\nversion: "1\.0\.0"\nstatus: "draft"\n/);
		assert.deepEqual(await w.lib.approve({ role: w.role("gm@biz_b"), item: r.value.item, version: "1.0.0", at: AT }), { ok: false, reason: "not_reviewer" });
		assert.ok((await w.lib.approve({ role: w.role("gm@biz_a"), item: r.value.item, version: "1.0.0", at: AT })).ok);
		assert.match((await w.brain!.cardText(path)) ?? "", /\nstatus: "approved"\n[\s\S]*\| 1\.0\.0 \| approved \|/);
		assert.deepEqual(await w.brain!.replay(AT), { events: [], malformed: [] });
		assert.ok(await w.brain!.cardText(path));
		const before = (await s.admin.query("select count(*)::int as n from library_version")).rows[0].n;
		const leak = await w.lib.submit({ ...brand, slug: "leaky", description: "Ask jane.doe@example.com for the files." });
		assert.equal(leak.ok ? "" : leak.reason, "scan");
		assert.equal((await s.admin.query("select count(*)::int as n from library_version")).rows[0].n, before);
		assert.equal(await w.brain!.cardText(`ventures/${w.biz.biz_a}/library/brand/leaky/ITEM.md`), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Perf: a library search returns within 500 milliseconds for 1,000 items, and returns every approved item that matches", async () => {
	const w = await world(s, types.dir);
	const author = w.role("developer@biz_a");
	const reviewer = w.role("platform-lead");
	// 1,000 code items: every tenth mentions a checkout, every hundredth is a draft, and five more are withdrawn.
	await s.admin.query(
		`insert into library_item (id, name, entity, kind) select 'lib_' || lpad(upper(to_hex(n)), 26, '0'), 'module-' || n, $1, 'code' from generate_series(1, 1000) n`,
		[w.entity],
	);
	await s.admin.query(
		`insert into library_version (item, version, status, title, description, owner_role, author, license, files, provenance, submitted_at, dependencies, commit_sha)
		select 'lib_' || lpad(upper(to_hex(n)), 26, '0'), '1.0.0', 'draft', 'Module ' || n, case when n % 10 = 0 then 'A checkout page with a hosted payment form.' else 'A component for pages and forms number ' || n || '.' end,
			$2, $1, 'MIT', jsonb_build_array(jsonb_build_object('path', 'gitlab:library/module-' || n || '@v1.0.0', 'sha256', encode(sha256(convert_to(lpad(to_hex(n), 40, '0'), 'UTF8')), 'hex'))), '{}', now(), '[]', lpad(to_hex(n), 40, '0')
		from generate_series(1, 1000) n`,
		[author, reviewer],
	);
	const numbered = "from library_item i where i.id = v.item and i.entity = $1 and";
	await s.admin.query(`update library_version v set status = 'approved', reviewer = $2, approved_at = now() ${numbered} substr(i.name, 8)::int % 100 <> 0`, [w.entity, reviewer]);
	await s.admin.query(`update library_version v set status = 'withdrawn', withdrawn_reason = 'a license failed' ${numbered} substr(i.name, 8)::int in (10, 20, 30, 40, 50)`, [w.entity]);
	await s.admin.query("analyze library_version");
	const want = (await s.admin.query("select v.item from library_version v join library_item i on i.id = v.item where i.entity = $1 and v.status = 'approved' and v.description like 'A checkout%' order by v.item", [w.entity])).rows.map((r) => r.item);
	assert.equal(want.length, 85);
	const times: number[] = [];
	for (let i = 0; i < 25; i++) {
		const t0 = performance.now();
		const r = await w.lib.search({ role: w.role("developer@biz_b"), kind: "code", query: i % 2 ? "hosted checkout" : `pages forms ${i}`, limit: 100 });
		times.push(performance.now() - t0);
		assert.ok(r.ok);
		if (i % 2) assert.deepEqual(r.value.hits.map((h) => h.item).sort(), want, "every approved item that matches, and no draft or withdrawn one");
	}
	times.sort((a, b) => a - b);
	console.log(`library search over 1,000 items: p50 ${times[12]!.toFixed(1)} ms, max ${times[24]!.toFixed(1)} ms, load average ${loadavg().map((x) => x.toFixed(2)).join(" ")}`);
	assert.ok(times[24]! < 500, `slowest search ${times[24]} ms`);
});

test("G-49 and G-83: the launch digest covers each legal instance's item, version and file, and a version whose file is not the template rendered fails as library_template_mismatch (N9)", async () => {
	const w = await world(s, types.dir);
	const B = w.biz.biz_b;
	const t = loadLibrary().templates.get("terms-of-service")!;
	const path = `playbooks/${t.file}`;
	const publish = async (version: string, sha: string) => {
		const item = okOf(await w.lib.submit({ ...legalOf(w, "terms-of-service")(version), variables: [], files: [{ path, sha256: sha }] })).item;
		w.confirm(sha, t.file);
		okOf(await w.lib.approve({ role: w.role("independent-reviewer"), item, version, at: AT }));
		return item;
	};
	const item = await publish("1.0.0", sha256(t.text));
	const venture = mergePatch(loadPlaybooks().bases.digital, { offer: { business: B } }) as Venture;
	const ctx = { entity: w.entity, policyVersion: (await s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id, role: w.role("compliance"), tz: "UTC" };
	const gate = (name: string) => runLaunchGate(s.control, ctx, { environment: "development" } as Receiver, venture, name, AT);
	const record = async (version: string) => okOf(await w.lib.record({ role: w.role("gm@biz_b"), business: B, item, version, variables: {}, task: await w.task("compliance.memo", B, "compliance"), at: AT }));
	const none = await gate("rehearsal_0");
	assert.deepEqual([none.passed, none.failures], [true, []]);
	await record("1.0.0");
	const on = await gate("rehearsal_1");
	assert.deepEqual([on.passed, on.failures], [true, []]);
	assert.notEqual(on.digest, none.digest, "the digest covers the instance");
	assert.deepEqual(await launchBlockers(s.control, venture.offer, "development"), []);
	await publish("1.1.0", sha256("a text that is not the template's"));
	await record("1.1.0");
	const off = await gate("rehearsal_2");
	assert.notEqual(off.digest, on.digest);
	assert.deepEqual([off.passed, off.failures.map((f) => f.reason.split(":")[0])], [false, ["library_template_mismatch"]]);
});

// Result (build plan PR-13a): venture A's tasks find nothing to reuse and publish PR-14's legal templates with counsel's
// confirmation, the company brand, and a site starter tagged in the fake GitLab's library group. Venture B's reusable
// tasks each search, reuse an approved item, are accepted, and record an instance; B's offer is built from its legal
// instances and passes the launch gate, and its developer's clone of the starter's tag is the commit the card pins.
test("Result: a second venture launches with the first one's legal templates, brand and site starter, and its tasks record each reuse", async () => {
	const w = await world(s, types.dir);
	const { biz_a: A, biz_b: B } = w.biz;
	const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(JSON.stringify(r)));
	const gl = new FakeGitLab({ automationToken: "glpat-automation-a", libraryToken: "glpat-library-a" });
	const gitlabAdapter = gitlab();
	const tags = libraryTags(librarySend(gitlabAdapter, gl, { vault: async (ref) => ({ ref, secret: "glpat-library-a" }), stopped: () => false }));
	const accepted = async (task: string, by: string, record: unknown, run: string) => {
		const v = await w.tc.judgeRun(await w.ran(task, by, record, run));
		assert.ok(v.ok && v.verdict.via === "reviewer" && v.verdict.accepted, JSON.stringify(v));
	};
	// A's tasks search first, find nothing of their kind, and make it new.
	const none = async (task: string, by: string, kind: string, query: string) => {
		const x = await w.searched(task, by, kind, query);
		assert.deepEqual(x.hits, []);
		await accepted(task, by, { query, search: x.search, considered: [], decision: { kind: "new", reason: "the library holds no item of this kind yet" } }, x.run);
	};

	// Venture A: PR-14's templates, each confirmed by counsel once, the company brand the CEO approves, and the starter.
	const aLegal = await w.task("compliance.legal_documents", A, "compliance");
	await none(aLegal, "compliance", "legal", "terms of service, privacy notice, refund policy");
	for (const t of loadLibrary().templates.values()) {
		const file = { path: `playbooks/${t.file}`, sha256: sha256(t.text) };
		const item = ok(await w.lib.submit({ role: w.role("compliance"), kind: "legal", slug: t.id, business: null, version: "1.0.0", title: t.id.replace(/-/g, " "), description: `PR-14's ${t.id} template, which the ${t.check} launch-gate check reads.`, owner_role: w.role("compliance"), license: "company-owned", files: [file], variables: [...t.variables], provenance: { task: aLegal, from: [] }, at: AT })).item;
		w.confirm(file.sha256, t.file);
		ok(await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.0.0", at: AT }));
	}
	const aBrand = await w.task("designer.brand_kit", A, "designer@biz_a");
	await none(aBrand, "designer@biz_a", "brand", "brand kit");
	const brand = ok(await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug: "agentic-first", business: null, version: "1.0.0", title: "Agentic First brand kit", description: "The company brand kit: logo, colors, type and voice, with the venture's name as its variable.", owner_role: w.role("ceo"), license: "company-owned", files: [{ path: "logo.svg", sha256: sha256("<svg/>") }, { path: "BRAND.md", sha256: sha256("# Brand\n") }], variables: ["business_name"], provenance: { task: aBrand, from: [] }, at: AT }));
	ok(await w.lib.approve({ role: w.role("ceo"), item: brand.item, version: "1.0.0", at: AT }));
	const aSite = await w.task("developer.site", A, "developer@biz_a");
	await none(aSite, "developer@biz_a", "code", "site starter");
	const starter = gl.libraryProject("site-starter", { "index.html": "<h1>{{business_name}}</h1>\n", ".gitlab-ci.yml": "pages: true\n" });
	const site = ok(await w.lib.submit({ role: w.role("developer@biz_a"), kind: "code", slug: "site-starter", business: null, version: "1.0.0", title: "Site starter", description: "A static site starter with its GitLab CI pipeline.", owner_role: w.role("platform-lead"), license: "company-owned", commit: starter.commit, files: [tagFile("site-starter", "1.0.0", starter.commit)], variables: ["business_name"], provenance: { task: aSite, from: [] }, dependencies: [], at: AT }));
	ok(await w.lib.approve({ role: w.role("platform-lead"), item: site.item, version: "1.0.0", at: AT }));
	// The executor makes the tag the approved version names, which its card already pins.
	const tag = ok(await tags.publish({ slug: "site-starter", version: "1.0.0", commit: starter.commit }));
	assert.deepEqual(tag.file, tagFile("site-starter", "1.0.0", starter.commit));
	await w.published();

	// Venture B: each reusable task searches, reuses the hit it names, is accepted, and records its instance.
	const reuse = async (o: { type: string; owner: string; recorder: string; kind: "legal" | "brand" | "code"; query: string; slug: string; variables: Record<string, string> }) => {
		const task = await w.task(o.type, B, o.owner);
		const found = await w.searched(task, o.owner, o.kind, o.query);
		const hit = found.hits.find((h) => h.slug === o.slug);
		assert.ok(hit, `${o.query} finds ${o.slug}`);
		await accepted(task, o.owner, { query: o.query, search: found.search, considered: found.hits.map((h) => h.item), decision: { kind: "reuse", item: hit.item, version: hit.version } }, found.run);
		ok(await w.lib.record({ role: w.role(o.recorder), business: B, item: hit.item, version: hit.version, variables: o.variables, task, at: AT }));
		return { task, item: hit.item as string, version: hit.version as string };
	};
	const base = mergePatch(loadPlaybooks().bases.digital, { offer: { business: B } }) as Venture;
	const documents: Record<string, { template: string; vars: Record<string, string> }> = {};
	const tasks: string[] = [];
	// B fills each template with its offer's own values, the fixture's, which its messages and pages repeat.
	for (const [role, d] of Object.entries(base.offer.documents)) {
		const r = await reuse({ type: "compliance.legal_documents", owner: "compliance", recorder: "gm@biz_b", kind: "legal", query: d!.template.replace(/-/g, " "), slug: d!.template, variables: { ...d!.vars } });
		tasks.push(r.task);
		// The offer's document is the instance's template and variables, read back from the database.
		const n = (await s.admin.query("select i.name, n.variables from library_instance n join library_item i on i.id = n.item where n.task = $1", [r.task])).rows[0];
		documents[role] = { template: n.name, vars: n.variables };
	}
	tasks.push((await reuse({ type: "designer.brand_kit", owner: "designer@biz_b", recorder: "designer@biz_b", kind: "brand", query: "brand kit logo voice", slug: "agentic-first", variables: { business_name: "Ledger Lane" } })).task);
	const used = await reuse({ type: "developer.site", owner: "developer@biz_b", recorder: "developer@biz_b", kind: "code", query: "site starter", slug: "site-starter", variables: { business_name: "Ledger Lane" } });
	tasks.push(used.task);

	// B's developer sandbox reuses the starter (join f): the executor reads it at the commit the approved
	// version names with the library's own token, and the sandbox gets the files, never a library token. B's instance
	// names the sandbox task and keeps the item's id, so a fix to the item reaches B as an update task.
	const commit = (await s.admin.query("select commit_sha from library_version where item = $1 and version = $2", [used.item, used.version])).rows[0].commit_sha;
	assert.equal(commit, starter.commit);
	assert.deepEqual(await tags.read({ slug: "site-starter", commit, path: "*" }), { ok: true, files: { "index.html": "<h1>{{business_name}}</h1>\n", ".gitlab-ci.yml": "pages: true\n" } });
	const instance = "select n.item, tt.name from library_instance n join task t on t.id = n.task join task_type tt on tt.id = t.task_type where n.business = $1 and n.item = $2";
	assert.deepEqual((await s.admin.query(instance, [B, used.item])).rows, [{ item: used.item, name: "developer.site" }]);

	// B's offer, with its documents from the library, passes the launch gate in rehearsal, and nothing blocks checkout.
	const venture = mergePatch(base, { offer: { documents: null } }) as Venture;
	venture.offer.documents = documents as Venture["offer"]["documents"];
	const ctx = { entity: w.entity, policyVersion: (await s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id, role: w.role("compliance"), tz: "UTC" };
	const run = await runLaunchGate(s.control, ctx, { environment: "development" } as Receiver, venture, "rehearsal_b", AT);
	assert.deepEqual([run.passed, run.failures], [true, []]);
	assert.deepEqual(await launchBlockers(s.control, venture.offer, "development"), []);

	// Every B task records its reuse: a search report whose decision reuses an approved item, and the instance it made.
	const rows = (
		await s.admin.query(
			`select t.id, r.body -> 'decision' ->> 'kind' as decision, a.accepted, count(n.seq)::int as instances
			from task t join task_report r on r.task = t.id and r.kind = 'library.search' join task_acceptance a on a.task = t.id left join library_instance n on n.task = t.id
			where t.business = $1 group by t.id, r.body, a.accepted order by t.id`,
			[B],
		)
	).rows;
	assert.deepEqual(rows, [...tasks].sort().map((id) => ({ id, decision: "reuse", accepted: true, instances: 1 })));
	assert.equal(Object.keys(documents).length, 5);
});

// The verifier's surviving plants, each as a test: control answers a wrong call with a refusal, never a database
// exception, and the database refuses a move control would never ask for.
// The code a direct write as office_control is refused with, or "taken".
const direct = (sql: string, args: unknown[]) => s.control.query(sql, args).then(() => "taken", codeOf);
// A venture's brand kit, approved by its GM.
async function brandOf(w: World, slug: string) {
	const r = await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug, business: w.biz.biz_a, version: "1.0.0", title: "Quiet Hours kit", description: "Name, logo, colors and voice.", owner_role: w.role("gm@biz_a"), license: "company-owned", files: [{ path: "logo.svg", sha256: sha256(slug) }], provenance: { task: null, from: [] }, at: AT });
	const item = okOf(r).item;
	okOf(await w.lib.approve({ role: w.role("gm@biz_a"), item, version: "1.0.0", at: AT }));
	return item;
}

test("19's lifecycle in the database: a deprecated version is never approved again (v02)", async () => {
	const w = await world(s, types.dir);
	const item = await publishLegal(w, "privacy-notice", ["1.0.0", "1.1.0"]);
	assert.equal((await s.admin.query("select status from library_version where item = $1 and version = '1.0.0'", [item])).rows[0].status, "deprecated");
	assert.equal(await direct("update library_version set status = 'approved' where item = $1 and version = '1.0.0'", [item]), "wrong_state");
});

test("19's lifecycle in the database: a draft is never deprecated, even beside a newer approved version (v03)", async () => {
	const w = await world(s, types.dir);
	const item = okOf(await w.lib.submit(legalOf(w, "cookie-notice")("1.0.0"))).item;
	await publishLegal(w, "cookie-notice", ["1.1.0"]);
	assert.equal(await direct("update library_version set status = 'deprecated', reviewer = $2, approved_at = now() where item = $1 and version = '1.0.0'", [item, w.role("independent-reviewer")]), "wrong_state");
});

test("L131: a draft's reviewer turns it down with a reason, never its author, and its author submits a new version (v04)", async () => {
	const w = await world(s, types.dir);
	const item = okOf(await w.lib.submit(legalOf(w, "returns-policy")("1.0.0"))).item;
	const down = (role: string) => w.lib.withdraw({ role: w.role(role), item, version: "1.0.0", reason: "section 3 names no return address", at: AT });
	// Compliance wrote it, and the Controller reviews no legal item.
	for (const by of ["compliance", "controller"]) assert.equal(reason(await down(by)), "not_reviewer");
	okOf(await down("independent-reviewer"));
	const row = async () => (await s.admin.query("select status, reviewer, approved_at, withdrawn_reason from library_version where item = $1 and version = '1.0.0'", [item])).rows[0];
	assert.deepEqual(await row(), { status: "withdrawn", reviewer: w.role("independent-reviewer"), approved_at: null, withdrawn_reason: "section 3 names no return address" });
	assert.equal(reason(await down("independent-reviewer")), "wrong_state");
	assert.equal(reason(await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.0.0", at: AT })), "wrong_state");
	okOf(await w.lib.submit(legalOf(w, "returns-policy")("1.1.0")));
	// The database holds the row to it: a draft turned down carries no approval.
	await assert.rejects(s.admin.query("update library_version set status = 'withdrawn', withdrawn_reason = 'x', reviewer = $2, approved_at = now() where item = $1 and version = '1.1.0'", [item, w.role("independent-reviewer")]), /never approved/);
	// Compliance turns down a support answer whose policy it has not approved, and no answer that states none.
	const support = async (slug: string, states_policy: boolean) =>
		okOf(await w.lib.submit({ role: w.role("designer@biz_a"), kind: "support", slug, business: w.biz.biz_a, version: "1.0.0", title: "Refund answer", description: "We refund within 30 days.", owner_role: w.role("gm@biz_a"), license: "company-owned", files: [{ path: "a.md", sha256: sha256(slug) }], provenance: { task: w.made, first_used_by: w.biz.biz_a }, states_policy, at: AT } as never)).item;
	const [policy, plain] = [await support("answer-p", true), await support("answer-q", false)];
	const compliance = (x: string) => w.lib.withdraw({ role: w.role("compliance"), item: x, version: "1.0.0", reason: "the policy says 14 days", at: AT });
	assert.equal(reason(await compliance(plain)), "not_reviewer");
	okOf(await compliance(policy));
});

test("G-81: a run is judged on its own search record, never on an earlier run's of the same task (v05, v06)", async () => {
	const w = await world(s, types.dir);
	const terms = await publishLegal(w, "terms-of-service", ["1.0.0"]);
	const t = await w.task("compliance.legal_documents", w.biz.biz_b, "compliance");
	const first = await w.searched(t, "compliance", "legal", "terms of service");
	await w.ran(t, "compliance", { query: "terms of service", search: first.search, considered: [terms], decision: { kind: "reuse", item: terms, version: "1.0.0" } }, first.run);
	const second = await w.ran(t, "compliance");
	const v = await w.tc.judgeRun(second);
	assert.ok(v.ok && v.verdict.via === "library" && v.verdict.reason === "missing_search", JSON.stringify(v));
	assert.equal((await s.control.query("select library_search_problem($1, $2) as p", [second, t])).rows[0].p, "missing_search");
});

test("G-83: a legal document on a withdrawn version holds the venture's checkout until it moves (v09)", async () => {
	const w = await world(s, types.dir);
	const B = w.biz.biz_b;
	const item = await publishLegal(w, "terms-of-service", ["1.0.0"]);
	okOf(await w.lib.record({ role: w.role("gm@biz_b"), business: B, item, version: "1.0.0", variables: { business_name: "Ledger Lane" }, task: await w.task("compliance.memo", B, "compliance"), at: AT }));
	const offer = (mergePatch(loadPlaybooks().bases.digital, { offer: { business: B } }) as Venture).offer;
	const held = async () => (await launchBlockers(s.control, offer, "development")).filter((b) => b.startsWith("library_withdrawn:"));
	assert.deepEqual(await held(), []);
	okOf(await w.lib.withdraw({ role: w.role("compliance"), item, version: "1.0.0", reason: "it misstates the retention period", at: AT }));
	assert.deepEqual(await held(), [`library_withdrawn:${item}@1.0.0`]);
	await publishLegal(w, "terms-of-service", ["1.1.0"]);
	okOf(await w.lib.record({ role: w.role("gm@biz_b"), business: B, item, version: "1.1.0", variables: { business_name: "Ledger Lane" }, task: await w.task("compliance.memo", B, "compliance"), at: AT }));
	assert.deepEqual(await held(), []);
});

test("G-83: control refuses an instance of a version that is not approved as not_reusable (v10)", async () => {
	const w = await world(s, types.dir);
	const B = w.biz.biz_b;
	const item = okOf(await w.lib.submit(legalOf(w, "shipping-policy")("1.0.0"))).item;
	const take = async () => reason(await w.lib.record({ role: w.role("gm@biz_b"), business: B, item, version: "1.0.0", variables: { business_name: "Ledger Lane" }, task: await w.task("compliance.memo", B, "compliance"), at: AT }));
	assert.equal(await take(), "not_reusable");
	w.confirm(sha256("shipping-policy@1.0.0"), "shipping-policy.md");
	okOf(await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.0.0", at: AT }));
	okOf(await w.lib.withdraw({ role: w.role("compliance"), item, version: "1.0.0", reason: "a carrier changed its terms", at: AT }));
	assert.equal(await take(), "not_reusable");
});

test("G-83: control refuses a venture's instance of another venture's item as unknown_item (v11)", async () => {
	const w = await world(s, types.dir);
	const kit = await brandOf(w, "kit-a");
	const B = w.biz.biz_b;
	const r = await w.lib.record({ role: w.role("gm@biz_b"), business: B, item: kit, version: "1.0.0", variables: {}, task: await w.task("compliance.memo", B, "compliance"), at: AT });
	assert.equal(reason(r), "unknown_item");
});

test("item cards: a withdrawal rewrites the item's card in the brain (v12)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "library-brain-"));
	try {
		const w = await world(s, types.dir, { brainDir: dir });
		const kit = await brandOf(w, "kit-w");
		const path = `ventures/${w.biz.biz_a}/library/brand/kit-w/ITEM.md`;
		assert.match((await w.brain!.cardText(path)) ?? "", /\nstatus: "approved"\n/);
		okOf(await w.lib.withdraw({ role: w.role("gm@biz_a"), item: kit, version: "1.0.0", reason: "the logo is another company's mark", at: AT }));
		assert.match((await w.brain!.cardText(path)) ?? "", /\nstatus: "withdrawn"\n[\s\S]*\| 1\.0\.0 \| withdrawn \|/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("G-82: a license outside the list stands only on a decided terms case, never an open one (v14)", async () => {
	const w = await world(s, types.dir);
	const open = newId("compliance_case");
	await s.admin.query("insert into compliance_case (id, business, state) values ($1, $2, 'open')", [open, w.biz.biz_a]);
	const r = await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug: "stock-photos", business: w.biz.biz_a, version: "1.0.0", title: "Stock photos", description: "Licensed photos.", owner_role: w.role("gm@biz_a"), license: "Vendor Photo License", terms_case: open, files: [{ path: "hero.jpg", sha256: sha256("hero") }], provenance: { task: null, from: [] }, at: AT });
	assert.equal(reason(r), "license_not_allowed");
});

test("G-82: an item's own license outside the list stands only on a terms case of its entity whose newest decision allows it, as a dependency's does (ITEM-LICENSE)", async () => {
	const w = await world(s, types.dir);
	const other = await world(s, types.dir);
	const font = (slug: string, terms_case: string) => ({ role: w.role("designer@biz_a"), kind: "brand", slug, business: w.biz.biz_a, version: "1.0.0", title: "Display font", description: "A licensed display face.", owner_role: w.role("gm@biz_a"), license: "commercial font license", terms_case, files: [{ path: "display.woff2", sha256: sha256(slug) }], provenance: { task: null, from: [] }, at: AT });
	const facts = { reason: "library_license", license: "commercial font license" };
	const refused = { ok: false, reason: "license_not_allowed", errors: ["no terms case of the entity is decided to allow it"] };
	// A refusal, another entity's allowing case, an allowing case reopened, and an allowing case later refused.
	assert.deepEqual(await w.lib.submit(font("blocked", await termsCase(w, facts, ["block"]))), refused);
	// Another entity's case is the company's there, so only its entity refuses it (p26).
	assert.deepEqual(await w.lib.submit(font("foreign", await termsCase(other, facts, ["allow"], "decided", null))), refused);
	assert.deepEqual(await w.lib.submit(font("reopened", await termsCase(w, facts, ["allow"], "open"))), refused);
	assert.deepEqual(await w.lib.submit(font("overturned", await termsCase(w, facts, ["allow", "block"]))), refused);
	okOf(await w.lib.submit(font("allowed", await termsCase(w, facts, ["allow_with_conditions"]))));
});

test("G-82: an item's own license stands only on a case about that license, not a dependency's, of the company or the item's own business (ITEM-LICENSE-SUBJECT)", async () => {
	const w = await world(s, types.dir);
	const kit = (slug: string, terms_case: string) => ({ role: w.role("designer@biz_a"), kind: "brand", slug, business: w.biz.biz_a, version: "1.0.0", title: "Server-side kit", description: "A kit under SSPL.", owner_role: w.role("gm@biz_a"), license: "SSPL-1.0", terms_case, files: [{ path: `${slug}.svg`, sha256: sha256(slug) }], provenance: { task: null, from: [] }, at: AT });
	const allowing = (facts: object, business: BusinessId | null = w.biz.biz_a) => termsCase(w, { reason: "library_license", ...facts }, ["allow"], "decided", business);
	const refused = { ok: false, reason: "license_not_allowed", errors: ["no terms case of the entity is decided to allow it"] };
	// A case about another license, about a dependency under this license, and another business's case about it.
	assert.deepEqual(await w.lib.submit(kit("other-license", await allowing({ license: "AGPL-3.0" }))), refused);
	assert.deepEqual(await w.lib.submit(kit("dependency", await allowing({ dependency: "left-pad", license: "SSPL-1.0" }))), refused);
	assert.deepEqual(await w.lib.submit(kit("other-business", await allowing({ license: "SSPL-1.0" }, w.biz.biz_b))), refused);
	// Its own business's case about its license, and the company's.
	okOf(await w.lib.submit(kit("own", await allowing({ license: "SSPL-1.0" }))));
	okOf(await w.lib.submit(kit("company", await allowing({ license: "SSPL-1.0" }, null))));
});

test("G-82: a dependency's license stands only on a case of the company or the item's own business, as the item's own license does (DEP-CASE-BUSINESS)", async () => {
	const w = await world(s, types.dir);
	const closed = { name: "closed-lib", version: "2.1.0", license: "LicenseRef-closed" };
	const code = (slug: string, business: BusinessId | null, terms_case: string) =>
		({ ...codeOf1(w, slug)("1.0.0"), business, ...(business ? { owner_role: w.role("gm@biz_a") } : {}), dependencies: [{ ...closed, terms_case }] }) as never;
	const allowing = (business: BusinessId | null) => termsCase(w, { dependency: "closed-lib", license: "LicenseRef-closed" }, ["allow"], "decided", business);
	const refused = { ok: false, reason: "dependency_license_not_allowed", errors: ["closed-lib@2.1.0: LicenseRef-closed"] };
	// Another business's case, for a venture's item and for a company item, and a venture's case for a company item.
	assert.deepEqual(await w.lib.submit(code("b-for-a", w.biz.biz_a, await allowing(w.biz.biz_b))), refused);
	assert.deepEqual(await w.lib.submit(code("b-for-company", null, await allowing(w.biz.biz_b))), refused);
	assert.deepEqual(await w.lib.submit(code("a-for-company", null, await allowing(w.biz.biz_a))), refused);
	// The company's case for either, and the item's own business's case.
	okOf(await w.lib.submit(code("company-case-for-a", w.biz.biz_a, await allowing(null))));
	okOf(await w.lib.submit(code("company-for-company", null, await allowing(null))));
	okOf(await w.lib.submit(code("a-for-a", w.biz.biz_a, await allowing(w.biz.biz_a))));
});

test("G-82: a license is an SPDX expression under venture CI's rule, and a case names the whole expression (LICENSE-EXPR)", async () => {
	const w = await world(s, types.dir);
	const code = (slug: string, dependency: object) => ({ ...codeOf1(w, slug)("1.0.0"), dependencies: [dependency] }) as never;
	const allowing = (license: string) => termsCase(w, { dependency: "dual-lib", license }, ["allow"], "decided", null);
	const refused = (license: string) => ({ ok: false, reason: "dependency_license_not_allowed", errors: [`dual-lib@1.0.0: ${license}`] });
	// An OR needs one allowed side, so it needs no case.
	okOf(await w.lib.submit(code("or-one-allowed", { name: "dual-lib", version: "1.0.0", license: "MIT OR GPL-3.0-only" })));
	// An AND needs every side: one outside the list is refused without a case, and with a case about that side alone.
	const and = { name: "dual-lib", version: "1.0.0", license: "MIT AND GPL-3.0-only" };
	assert.deepEqual(await w.lib.submit(code("and-no-case", and)), refused(and.license));
	assert.deepEqual(await w.lib.submit(code("and-side-case", { ...and, terms_case: await allowing("GPL-3.0-only") })), refused(and.license));
	okOf(await w.lib.submit(code("and-case", { ...and, terms_case: await allowing(and.license) })));
	// No exception is on the list yet, so a WITH needs a case.
	assert.deepEqual(await w.lib.submit(code("with", { name: "dual-lib", version: "1.0.0", license: "Apache-2.0 WITH LLVM-exception" })), refused("Apache-2.0 WITH LLVM-exception"));
	// The item's own license reads the same way.
	okOf(await w.lib.submit({ ...codeOf1(w, "own-or")("1.0.0"), license: "MIT OR GPL-3.0-only" }));
	assert.equal(reason(await w.lib.submit({ ...codeOf1(w, "own-and")("1.0.0"), license: "MIT AND GPL-3.0-only" })), "license_not_allowed");
});

test("search: an adapting search returns deprecated versions too, and a reusing one only approved versions (v16)", async () => {
	const w = await world(s, types.dir);
	const item = await publishLegal(w, "terms-of-service", ["1.0.0", "1.1.0"]);
	const hits = async (adapt: boolean) => okOf(await w.lib.search({ role: w.role("compliance"), kind: "legal", query: "terms of service", adapt })).hits.map((h) => `${h.item === item}:${h.version}:${h.status}`);
	assert.deepEqual(await hits(false), ["true:1.1.0:approved"]);
	assert.deepEqual(await hits(true), ["true:1.1.0:approved", "true:1.0.0:deprecated"]);
});

test("control refuses a withdrawal by a role that neither owns the item nor reviews its kind (v18)", async () => {
	const w = await world(s, types.dir);
	const item = await publishLegal(w, "terms-of-service", ["1.0.0"]);
	for (const by of ["gm@biz_b", "designer@biz_a", "platform-lead"]) assert.equal(reason(await w.lib.withdraw({ role: w.role(by), item, version: "1.0.0", reason: "I do not like it", at: AT })), "not_reviewer", by);
	assert.equal((await s.admin.query("select status from library_version where item = $1", [item])).rows[0].status, "approved");
});

test("control refuses to approve a version that is not a draft as wrong_state (v19)", async () => {
	const w = await world(s, types.dir);
	const item = await publishLegal(w, "terms-of-service", ["1.0.0"]);
	assert.equal(reason(await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.0.0", at: AT })), "wrong_state");
	okOf(await w.lib.withdraw({ role: w.role("compliance"), item, version: "1.0.0", reason: "a law changed", at: AT }));
	assert.equal(reason(await w.lib.approve({ role: w.role("independent-reviewer"), item, version: "1.0.0", at: AT })), "wrong_state");
});

test("G-83: the urgent task for a withdrawn version with no approved successor is never met, as the database's own check says (p09)", async () => {
	const w = await world(s, types.dir);
	const item = await publishLegal(w, "cookie-notice", ["1.0.0"]);
	okOf(await w.lib.record({ role: w.role("gm@biz_b"), business: w.biz.biz_b, item, version: "1.0.0", variables: { business_name: "B" }, task: await w.task("compliance.memo", w.biz.biz_b, "compliance"), at: AT }));
	okOf(await w.lib.withdraw({ role: w.role("compliance"), item, version: "1.0.0", reason: "a law changed", at: AT }));
	const opened = (await w.lib.updates(AT)).opened;
	assert.deepEqual(opened.map((u) => [u.to, u.due_days]), [[null, 0]]);
	assert.equal((await s.control.query("select library_update_problem($1) as p", [opened[0]!.task])).rows[0].p, "no_successor");
	// judgeRun gives the database's answer, before the task type's own check.
	assert.deepEqual(await verdictOf(w, await updateRun(w, opened[0]!.task, { item, version: "1.0.0" })), { via: "library", accepted: false, reason: "no_successor" });
});

test("item cards: the scan covers a code version's dependencies, which runners and the console read from its row (p36)", async () => {
	const w = await world(s, types.dir);
	const r = await w.lib.submit({ ...codeOf1(w, "leaky-deps")("1.0.0"), dependencies: [{ name: "ask-jane.doe@example.com", version: "1.0.0", license: "MIT" }] });
	assert.equal(reason(r), "scan");
	assert.equal((await s.admin.query("select count(*)::int as n from library_version v join library_item i on i.id = v.item where i.entity = $1", [w.entity])).rows[0].n, 0);
});

test("G-82 in the database: counsel's confirmation counts only for a Markdown file in playbooks/, never one a path climbs out to (DB-COUNSEL-PATH)", async () => {
	const w = await world(s, types.dir);
	const item = newId("library_item");
	const sha = sha256("some confirmed text");
	await s.control.query("insert into library_item (id, name, entity, kind, business) values ($1, 'climbing-terms', $2, 'legal', null)", [item, w.entity]);
	const draft = (version: string, path: string) =>
		s.control.query("insert into library_version (item, version, status, title, description, owner_role, author, license, files, provenance, submitted_at) values ($1, $2, 'draft', 'Terms', 'Terms of service.', $3, $3, 'company-owned', $4, '{}', now())", [item, version, w.role("compliance"), JSON.stringify([{ path, sha256: sha }])]);
	const approve = (version: string) => direct("update library_version set status = 'approved', reviewer = $2, counsel = $3, approved_at = now() where item = $1 and version = $4", [item, w.role("independent-reviewer"), counsel(sha), version]);
	await draft("1.0.0", "playbooks/../elsewhere/not-a-template.md");
	assert.equal(await approve("1.0.0"), "legal_unconfirmed");
	await draft("1.1.0", "playbooks/templates/../../elsewhere/terms.md");
	assert.equal(await approve("1.1.0"), "legal_unconfirmed");
	// The whole path matches, from its start to its end, in lower case (v4-13, v4-15, v4-16).
	for (const [version, path] of [["1.1.1", "playbooks/templates/terms.md/../../x.md"], ["1.1.2", "x/playbooks/terms.md"], ["1.1.3", "playbooks/Templates/terms.md"]] as const) {
		await draft(version, path);
		assert.equal(await approve(version), "legal_unconfirmed", path);
	}
	// The registry's templates sit in playbooks/templates/.
	await draft("1.2.0", "playbooks/templates/climbing-terms.md");
	assert.equal(await approve("1.2.0"), "taken");
});

test("G-83 in the database: an update task is urgent exactly when it is due the moment it opens, both ways, on a direct write (v3-01)", async () => {
	const w = await world(s, types.dir);
	const c = await codeTaken(w, "urgency-check");
	const task = await w.task("compliance.memo", w.biz.biz_b, "compliance");
	const write = (urgent: boolean, dueDays: number) =>
		s.control.query("insert into library_update (business, item, from_version, to_version, task, due_at, urgent, blocks_checkout, opened_at) values ($1, $2, '1.0.0', null, $3, $4::timestamptz + make_interval(days => $5::int), $6, false, $4)", [w.biz.biz_b, c.item, task, AT, dueDays, urgent]).then(
			() => "taken",
			(e: { code?: string; constraint?: string }) => `${e.code} ${e.constraint}`,
		);
	assert.match(await write(true, 30), /^23514 library_update_check\d*$/);
	assert.match(await write(false, 0), /^23514 library_update_check\d*$/);
	assert.equal(await write(false, 30), "taken");
});

test("G-82: two first submissions of one item at once take turns on its lock, so one creates it and the other is answered version_not_newer (v3-05)", async () => {
	const w = await world(s, types.dir);
	const url = (s.control as unknown as { options: { connectionString: string } }).options.connectionString;
	const timed = new pg.Pool({ connectionString: url, max: 4, options: "-c lock_timeout=10000" });
	const hold = new pg.Client({ connectionString: s.url, options: "-c lock_timeout=10000" });
	try {
		const lib = library({ pool: timed, entity: w.entity, allowed: operating.provisioning.open_source_allowed, policy: operating.library });
		const waiting = async (n: number) => {
			for (let i = 0; i < 200; i++) {
				if ((await s.admin.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n >= n) return;
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.fail(`fewer than ${n} sessions waited on a lock`);
		};
		// The event chain held, the first submission stops at its event with the item's row written; the second starts.
		await hold.connect();
		await hold.query("begin");
		await hold.query("select from chain_head for update");
		const first = lib.submit(codeOf1(w, "twice-new")("1.0.0"));
		await waiting(1);
		const second = lib.submit(codeOf1(w, "twice-new")("1.0.0"));
		await waiting(2);
		await hold.query("commit");
		assert.deepEqual([reason(await first), reason(await second)], ["ok", "version_not_newer"]);
		assert.equal((await s.admin.query("select count(*)::int as n from library_item where entity = $1 and name = 'twice-new'", [w.entity])).rows[0].n, 1);
	} finally {
		await hold.end();
		await timed.end();
	}
});
