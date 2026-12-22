// Plant one library defect at a time (build plan PR-13a, gates G-81 to G-83) in a copy of the packages, and check that a
// suite fails: this package's database tests, core's library unit tests, which run every case of
// spec/library/check.ts against the port, the executor's tests of the library group's tags in GitLab, or, for the
// approval's publish, publish.db.test.ts alone. Each gate rule and Unit item has at least one plant, in core, in
// control, in the GitLab connector and the executor's tags, or in migration 0039's and 0067's constraints and triggers
// that a direct write meets.
// Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/library/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
// The suites a plant can run instead of this package's database tests: a package folder and its test files.
const SUITES = { core: ["packages/core", ["library/library.test.ts"]], tags: ["packages/executor", ["library/tags.unit.test.ts"]], compliance: ["packages/control/compliance", ["playbook.unit.test.ts"]], publish: ["packages/control/library", ["publish.db.test.ts"]] } as const;
type Mutation = { name: string; file: string; from: string; to: string; suite?: keyof typeof SUITES };

const CORE = "core/library/library.ts";
const CONTROL = "control/library/library.ts";
const TASKS = "control/tasks/tasks.ts";
const DB = "db/migrations/0039_library.sql";
const DOWN = "db/migrations/0073_turned_down.sql";
// 0042 replaces 0039's library_search_problem, so a plant on that function changes 0042's copy.
const DB42 = "db/migrations/0042_task_result_kind.sql";
const DB67 = "db/migrations/0067_library_tag.sql";
const AUTHORITY = "control/authority/authority.ts";
const RELEASE = "control/delivery/release.ts";
const GITLAB = "connectors/gitlab/gitlab.ts";
const TAGS = "executor/library/tags.ts";
const MANIFEST = "connectors/gitlab/manifest.json";
const GATE = "control/compliance/gate.ts";
const COMPLIANCE = "control/compliance/library.ts";
const all: Mutation[] = [
	// G-82: the author never approves its own item.
	{ name: "core-self-approval", file: CORE, from: `else if (item.reviewer === item.author) out.push({ code: "self_approved" });`, to: "", suite: "core" },
	{ name: "db-self-approval", file: DB, from: "constraint library_version_not_self check (reviewer is distinct from author and policy_reviewer is distinct from author),", to: "constraint library_version_not_self check (true)," },
	{ name: "control-any-reviewer", file: CONTROL, from: `if (!REVIEWERS[v.kind as Kind](reviewer, author, v.business)) refuse("not_reviewer");`, to: "" },
	// L131: a draft's reviewer turns it down, and never its author.
	{ name: "control-author-turns-down-its-own", file: CONTROL, from: "by.id === v.author || !(reviews ||", to: "!(true ||" },
	{ name: "control-anyone-turns-down", file: CONTROL, from: "by.id === v.author || !(reviews ||", to: "by.id === v.author || !(true ||" },
	{ name: "control-policy-turned-down-by-nobody", file: CONTROL, from: "(v.states_policy && !v.policy_reviewer && by.title === \"compliance\")", to: "false" },
	{ name: "control-turned-down-names-no-reviewer", file: CONTROL, from: "withdrawn_reason = $3, reviewer = coalesce(reviewer, $4) where item", to: "withdrawn_reason = $3, reviewer = coalesce(reviewer, nullif($4, $4)) where item" },
	{ name: "db-draft-never-turned-down", file: DOWN, from: "('draft', 'withdrawn'), ('approved', 'deprecated')", to: "('approved', 'deprecated')" },
	{ name: "db-turned-down-with-counsel", file: DOWN, from: "if old.status = 'draft' and new.status = 'withdrawn' and (new.approved_at", to: "if false and (new.approved_at" },
	// G-82: a legal item is approved only with counsel's confirmation of one of its files.
	{ name: "control-legal-without-counsel", file: CONTROL, from: "counsel_confirmed: counsel !== null }", to: "counsel_confirmed: true }" },
	{ name: "db-legal-without-counsel", file: DOWN, from: "if new.status = 'approved' and new.reviewer is not null and k = 'legal' and not exists", to: "if false and not exists" },
	{ name: "db-counsel-path-climbs-out", file: DOWN, from: "f ->> 'path' ~ '^playbooks/([a-z0-9-]+/)*[a-z0-9-]+\\.md$'", to: "starts_with(f ->> 'path', 'playbooks/')" },
	// G-82: versions are semver.
	{ name: "core-any-version", file: CORE, from: "export const SEMVER = /^(0|[1-9]\\d{0,8})\\.(0|[1-9]\\d{0,8})\\.(0|[1-9]\\d{0,8})$/;", to: "export const SEMVER = /^.+$/;", suite: "core" },
	// G-81: a reusable result is accepted only with its search record, in control and in the database.
	{ name: "control-no-search-record", file: TASKS, from: "const reuse = t.reusable_kind && output", to: "const reuse = false && output" },
	{ name: "control-person-no-search-record", file: TASKS, from: "const reuse = x.accepted && t?.reusable_kind ?", to: "const reuse = false && t?.reusable_kind ?" },
	{ name: "db-no-search-record", file: DB, from: "\tif k is null then return new; end if;\n\tp := library_search_problem", to: "\treturn new;\n\tp := library_search_problem" },
	// G-83: a new version opens an update task for every older instance.
	{ name: "control-no-update-task", file: CONTROL, from: "for (const u of await due()) {", to: "for (const u of (await due()).filter(() => false)) {" },
	// Reuse before create: the search returns every approved item that matches.
	{ name: "control-search-skips-approved", file: CONTROL, from: `x.adapt ? ["approved", "deprecated"] : ["approved"]`, to: `x.adapt ? ["approved", "deprecated"] : ["deprecated"]` },
	// Result: a venture's roles find the company's items.
	{ name: "control-search-hides-company-items", file: CONTROL, from: "(i.business is null or i.business = any($4))", to: "(i.business = any($4))" },
	// Unit and G-82: moving or deleting a published tag is refused, and a tag is v<semver> in the library group only.
	{ name: "tags-move-published", file: TAGS, from: `if (commit !== x.commit) return { ok: false, reason: "tag_exists", commit: String(commit) };`, to: "", suite: "tags" },
	{ name: "tags-left-unprotected", file: TAGS, from: "if (protection === null) await send(libraryCalls.protectTag(x.slug, tag));", to: "if (protection === null) void 0;", suite: "tags" },
	{ name: "tags-weak-protection-accepted", file: TAGS, from: `else if (!noOne(protection.create_access_levels)) return`, to: "else if (false) return", suite: "tags" },
	{ name: "tags-405-not-tag-exists", file: TAGS, from: "if (errorStatus(e) !== 400 && errorStatus(e) !== 405) throw e;", to: "if (errorStatus(e) !== 400) throw e;", suite: "tags" },
	{ name: "tags-race-not-reread", file: TAGS, from: "\t\t\t\tcommit = await at();\n\t\t\t\tif (commit === undefined) throw e;", to: "\t\t\t\tthrow e;", suite: "tags" },
	{ name: "check-allows-delete", file: GITLAB, from: `if (r.method !== "GET" && r.method !== "POST") throw new Disallowed(`, to: `if (false) throw new Disallowed(`, suite: "tags" },
	{ name: "manifest-lists-delete", file: MANIFEST, from: `"library.tags.get": {`, to: `"library.tags.delete": { "effect": "write", "method": "DELETE", "host": "gitlab.office.internal", "path": "/api/v4/projects/{project}/repository/tags/{tag}" },\n\t\t"library.tags.get": {`, suite: "tags" },
	{ name: "check-any-tag-name", file: GITLAB, from: `t.startsWith("v") && SEMVER.test(t.slice(1));`, to: `t.startsWith("v");`, suite: "tags" },
	{ name: "check-any-project", file: GITLAB, from: "if (!isLibraryProject(project)) throw", to: "if (project === null) throw", suite: "tags" },
	{ name: "check-tag-from-branch", file: GITLAB, from: "if (typeof b.ref !== \"string\" || !COMMIT.test(b.ref)) throw", to: "if (typeof b.ref !== \"string\") throw", suite: "tags" },
	// N2, N3, N8: search reads any letter and the slug, a blank query is refused alike, and no venture takes another's item.
	{ name: "control-ascii-words", file: CONTROL, from: "match(/[\\p{L}\\p{N}]+/gu)", to: "match(/[a-z0-9]+/g)" },
	{ name: "db-search-skips-slug", file: DB, from: "replace(coalesce((select name from library_item where id = new.item), ''), '-', ' ') || ' ' || new.title", to: "new.title" },
	{ name: "core-blank-query-trimmed", file: CORE, from: "!/[\\p{L}\\p{Nd}]/u.test(record.query)", to: "!record.query.trim()", suite: "core" },
	{ name: "db-blank-query-spaces", file: DB42, from: `or not ((r ->> 'query') collate "und-x-icu" ~ '[[:alnum:]]')`, to: `or r ->> 'query' ~ '^\\s*$'` },
	{ name: "db-instance-any-business", file: DB, from: "if coalesce((select business from library_item where id = new.item), new.business) <> new.business then", to: "if false then" },
	// G-49 and G-83: the launch digest covers the legal instances, and a version is the template it renders.
	{ name: "gate-digest-skips-library", file: GATE, from: "legal.length ? ({ ...o, library } as Offer) : o", to: "o" },
	{ name: "gate-no-template-mismatch", file: GATE, from: "f.sha256 !== templateSha(t.text)) failures.push", to: "f.sha256 !== templateSha(t.text) && false) failures.push" },
	{ name: "check-any-secret", file: GITLAB, from: "never deleted or changed`);\n\tif (ref !== LIBRARY_SECRET) throw", to: "never deleted or changed`);\n\tif (false) throw", suite: "tags" },
	{ name: "check-any-protection", file: GITLAB, from: "if (b.create_access_level !== 0) throw", to: "if (false) throw", suite: "tags" },
	// G-83: one open update task per instance, target and urgency, under the instance's lock; an ended task no longer counts.
	{ name: "control-update-no-instance-lock", file: CONTROL, from: "await c.query(\"select pg_advisory_xact_lock(hashtext($1))\", [`library-update:${u.business}:${u.item}`]);", to: "" },
	{ name: "control-update-counts-ended-tasks", file: CONTROL, from: " and u.urgent = $5 and t.state in ('open', 'claimed', 'waiting')", to: " and u.urgent = $5" },
	{ name: "control-update-null-target-never-same", file: CONTROL, from: "coalesce(u.to_version, '') = coalesce($4, '')", to: "u.to_version = $4" },
	// Search: a venture's private items only for the roles the brain lets read the venture's scope.
	{ name: "control-search-company-roles-read-every-venture", file: CONTROL, from: ".filter((business) => mayRead(", to: ".filter((business) => reader.business === null || mayRead(" },
	{ name: "control-search-own-business-only", file: CONTROL, from: ".filter((business) => mayRead(", to: ".filter((business) => business === reader.business && mayRead(" },
	// G-82: an item's own license stands on a case about that license, not a dependency's, of the company or its business.
	{ name: "control-item-case-any-license", file: CONTROL, from: "and o.payload ->> 'license' = $3 and", to: "and ($4::text is null or o.payload ->> 'license' = $3) and" },
	{ name: "control-item-case-about-dependency", file: CONTROL, from: "o.payload ->> 'dependency' is not distinct from $4", to: "($4::text is null or o.payload ->> 'dependency' = $4)" },
	{ name: "control-item-case-any-business", file: CONTROL, from: "k.business is null or k.business = $5)", to: "k.business is null or k.business = $5 or true)" },
	// G-82: a license is an SPDX expression under the one rule venture CI reads it with (core/provisioning/license.ts).
	{ name: "control-dependency-license-exact", file: CONTROL, from: "!allowedLicense(d.license, cfg.allowed)", to: "!cfg.allowed.includes(d.license)" },
	{ name: "control-item-license-exact", file: CONTROL, from: "!allowedLicense(s.license, cfg.allowed)", to: "!cfg.allowed.includes(s.license)" },
	{ name: "core-item-license-exact", file: CORE, from: "!allowedLicense(item.license, allowedLicenses)", to: "!allowedLicenses.includes(item.license)" },
	// G-81: for a person's acceptance, the search is of the run that recorded the task's newest result, before its results.
	{ name: "control-person-judges-search-run", file: CONTROL, from: "coalesce($3::text, s.run) as run) j", to: "coalesce(s.run, $3::text) as run) j" },
	{ name: "control-person-stale-search-accepted", file: CONTROL, from: `if (s.run !== s.judged) return "stale_search";`, to: "" },
	// The rules only the database or a race shows: the urgency check, submit's item lock, and a dependency's case decided.
	{ name: "db-update-urgency-unchecked", file: DB, from: "\tcheck (urgent = (due_at = opened_at))", to: "\tcheck (true)" },
	{ name: "control-submit-no-item-lock", file: CONTROL, from: "\t\t\tawait lockItem(c, s);\n", to: "" },
	{ name: "control-dependency-case-not-decided", file: CONTROL, from: "where k.id = $1 and k.state = 'decided' and", to: "where k.id = $1 and (k.state = 'decided' or $4::text is not null) and" },
	{ name: "db-person-judges-search-run", file: DB42, from: "j := coalesce(j, s.run);", to: "j := coalesce(s.run, j);" },
	{ name: "db-person-stale-search-accepted", file: DB42, from: "if s.run <> j then return 'stale_search'; end if;", to: "" },
	// G-82: a dependency's case, like the item's own, is the company's or the item's own business's.
	{ name: "control-dependency-case-any-business", file: CONTROL, from: "and (k.business is null or k.business = $5)", to: "and ($4::text is not null or k.business is null or k.business = $5)" },
	// G-81 in the database: a search row's time is the database's clock, whatever a direct write names.
	{ name: "db-search-clock-from-caller", file: DB, from: "\tnew.searched_at := now();\n", to: "" },
	// G-83: a claimed task and one that waits still count; G-82: 0039's counsel path matches whole, in lower case.
	{ name: "control-update-waiting-not-counted", file: CONTROL, from: "t.state in ('open', 'claimed', 'waiting')", to: "t.state in ('open', 'claimed')" },
	{ name: "db-counsel-path-no-end-anchor", file: DOWN, from: "[a-z0-9-]+\\.md$'", to: "[a-z0-9-]+\\.md'" },
	{ name: "db-counsel-path-no-start-anchor", file: DOWN, from: "~ '^playbooks/", to: "~ 'playbooks/" },
	{ name: "db-counsel-path-any-case", file: DOWN, from: "f ->> 'path' ~ '^playbooks/", to: "f ->> 'path' ~* '^playbooks/" },
	// G-82: the template registry refuses a file 0039 would never take, by 0039's own path rule.
	{ name: "compliance-template-any-file", file: COMPLIANCE, from: "for (const t of templates) if (!counselPath.test(", to: "for (const t of templates) if (false && !counselPath.test(", suite: "compliance" },
	{ name: "compliance-counsel-path-drifts", file: COMPLIANCE, from: `"^playbooks/([a-z0-9-]+/)*[a-z0-9-]+\\\\.md$"`, to: `"^playbooks/([a-z0-9_-]+/)*[a-z0-9_-]+\\\\.md$"`, suite: "compliance" },
	// f9: a person's acceptance reads the judged run's own record; with no result, the search's own run is judged; a
	// tie between results is broken by run id alike in control and 0039; a report's time is the database's clock; and
	// the loader's path rule is case-sensitive, as 0039's.
	{ name: "f9-control-record-of-task", file: CONTROL, from: "order by r.run = j.run desc, ", to: "order by " },
	{ name: "f9-db-record-of-task", file: DB42, from: "order by run = j desc, recorded_at desc", to: "order by recorded_at desc" },
	{ name: "f9-control-no-result-refused", file: CONTROL, from: "coalesce($3::text, s.run) as run) j", to: "coalesce($3::text, null) as run) j" },
	{ name: "f9-db-no-result-refused", file: DB42, from: "j := coalesce(j, s.run);", to: "j := coalesce(j, '');" },
	{ name: "f9-control-result-tie-id-asc", file: CONTROL, from: "order by recorded_at desc, run desc, n desc limit 1", to: "order by recorded_at desc, run asc, n desc limit 1" },
	{ name: "f9-db-result-tie-id-asc", file: DB42, from: "order by recorded_at desc, run desc, n desc limit 1", to: "order by recorded_at desc, run asc, n desc limit 1" },
	{ name: "f9-db-report-clock-from-caller", file: DB, from: "\tnew.recorded_at := now();\n", to: "" },
	{ name: "f9-compliance-path-any-case", file: COMPLIANCE, from: "new RegExp(COUNSEL_PATH)", to: `new RegExp(COUNSEL_PATH, "i")`, suite: "compliance" },
	// The combine's join d (PROGRESS-FIRST): a result is a report of the task type's output kind. The first is the v3
	// verifier's v3-13, re-anchored on the kind control now passes.
	{ name: "join d: control's late check counts any report kind (v3-13)", file: CONTROL, from: "where r.run = j.run and r.kind = $4 and r.recorded_at < s.searched_at", to: "where r.run = j.run and (r.kind <> 'library.search' or r.kind = $4) and r.recorded_at < s.searched_at" },
	{ name: "join d: control's person path judges the run of any report", file: CONTROL, from: "where task = $2 and kind = $3 order by", to: "where task = $2 and (kind <> 'library.search' or kind = $3) order by" },
	{ name: "join d: the database's late check counts any report kind", file: DB42, from: "where run = j and kind <> 'library.search' and kind = coalesce(k, kind) and recorded_at", to: "where run = j and kind <> 'library.search' and recorded_at" },
	{ name: "join d: the database's person path judges the run of any report", file: DB42, from: "where task = p_task and kind <> 'library.search' and kind = coalesce(k, kind) order by", to: "where task = p_task and kind <> 'library.search' order by" },
	{ name: "join d: the registry's load writes no result kind", file: TASKS, from: "const results = names.map((n) => registry.types.get(n)?.output.kind ?? null);", to: "const results = names.map(() => null);" },
	// Join e: judgeRun asks the database's update check before the task type's.
	{ name: "join e: judgeRun skips the update check", file: TASKS, from: "const held = reuse ?? update;", to: "const held = reuse;" },
	{ name: "join e: the update check answers for no task type", file: CONTROL, from: "return type === UPDATE_TASK ?", to: "return false ?" },
	// PR-13a: an infra template's Container Apps app carries the office-business tag set to its business parameter, in
	// core's item check and in control's submit, which hands the check the template.
	{ name: "PR-13a: an app template without the tag passes the item check", file: CORE, from: `if (item.kind === "infra") for (const app of untaggedApps(item.template)) out.push({ code: "app_untagged", detail: app });`, to: "", suite: "core" },
	{ name: "PR-13a: the control library drops the template before the item check", file: CONTROL, from: "files: s.files, ...(s.template ? { template: s.template } : {}) };", to: "files: s.files };" },
	// L48: an infra item holds its JSON template, pinned by its one file.
	{ name: "L48: an infra item's file is not pinned to its template", file: CONTROL, from: "s.files.length !== 1 || s.files[0]!.sha256 !== sha", to: "s.files.length !== 1" },
	{ name: "L48: an infra item takes other variables than its template's parameters", file: CONTROL, from: 'if ((s.variables ?? []).slice().sort().join() !== names!.join()) refuse("wrong_variables"', to: 'if (false) refuse("wrong_variables"' },
	{ name: "L48: an infra item's template is not stored", file: CONTROL, from: "nearest, s.template ? JSON.stringify(s.template) : null, s.commit ?? null,", to: "nearest, null, s.commit ?? null," },
	// L139: a version keeps its own text, and a tagged version's files are read at its commit.
	{ name: "L139: a kept text is not the one its file pins", file: CONTROL, from: "s.texts![f.path] === undefined || textSha(s.texts![f.path]!) !== f.sha256", to: "s.texts![f.path] === undefined" },
	{ name: "L139: the database keeps a text its file does not pin", file: "db/migrations/0075_library_text.sql", from: "\n\t\tand not exists (select from jsonb_array_elements(files) f where encode(sha256(convert_to(texts ->> (f ->> 'path'), 'UTF8')), 'hex') is distinct from f ->> 'sha256')", to: "" },
	{ name: "L139: a kept text is not scanned", file: CONTROL, from: ", ...Object.values(s.texts ?? {})].join(\"\\n\")", to: "].join(\"\\n\")" },
	{ name: "L139: a kept text is dropped", file: CONTROL, from: "s.texts ? JSON.stringify(s.texts) : null", to: "null" },
	{ name: "L139: read takes one page of a project's tree for the whole", file: TAGS, from: "full = entries.length === TREE_PAGE;", to: "full = false;", suite: "tags" },
	{ name: "L139: a file that is no text is handed over as one", file: TAGS, from: "(String(body).includes(\"\\ufffd\") ? null : String(body))", to: "String(body)", suite: "tags" },
	{ name: "L139: a missing file is GitLab's failure", file: TAGS, from: "if (errorStatus(e) === 404) return { ok: false, reason: \"not_in_library\" };", to: "", suite: "tags" },
	// L106: a design or code version's approval files the publish of its tag, decided by its reviewer, in one transaction.
	{ name: "L106: an approval files no publish", file: CONTROL, from: "deprecated: older.map((o) => o.version as string), ...(await publish()) };", to: "deprecated: older.map((o) => o.version as string) };", suite: "publish" },
	{ name: "L106: a refused publish leaves the version approved", file: CONTROL, from: "return r.ok ? { publish: r.value } : refuse(r.reason);", to: "return r.ok ? { publish: r.value } : {};", suite: "publish" },
	{ name: "L106: a brand item's approval files a publish", file: CONTROL, from: "if (!TAGGED.includes(v.kind)) return {};", to: "", suite: "publish" },
	{ name: "L106: a draft's publish is filed", file: AUTHORITY, from: "and v.status = 'approved' and v.commit_sha is not null", to: "and v.commit_sha is not null", suite: "publish" },
	{ name: "L106: another entity's version is published", file: AUTHORITY, from: "where v.item = $1 and v.version = $2 and i.entity = $3 and v.status", to: "where v.item = $1 and v.version = $2 and $3::text is not null and v.status", suite: "publish" },
	{ name: "L106: an agent requests a publish itself", file: AUTHORITY, from: "// Only the approval of the version files one (filePublish), decided by the version's reviewer.\n\t\t\t\treturn refuse(\"not_filed\");", to: 'return { ...d, slug: "any", commit: "0".repeat(40) };', suite: "publish" },
	{ name: "L106: a publish outlives a week", file: AUTHORITY, from: "const PUBLISH_HOURS = 7 * 24;", to: "const PUBLISH_HOURS = 70 * 24;", suite: "publish" },
	{ name: "L106: control's dispatch sends a publish to /execute", file: RELEASE, from: '(q.kind === "library.publish" ? cfg.publish : cfg.execute)', to: "cfg.execute", suite: "publish" },
	{ name: "L106: control's dispatch sends no publish", file: RELEASE, from: "'gitlab.create_project', 'library.publish')", to: "'gitlab.create_project')", suite: "publish" },
	{ name: "L106: a venture is sent to a version with no tag", file: CONTROL, from: "await state(pool, PUBLISHED)", to: "await state(pool)", suite: "publish" },
	{ name: "L106: a tagged version's file pins another commit", file: CONTROL, from: "s.files[0]!.path !== tag.path || s.files[0]!.sha256 !== tag.sha256", to: "s.files[0]!.path !== tag.path", suite: "publish" },
	{ name: "L106: a tagged version names another tag", file: CONTROL, from: "s.files[0]!.path !== tag.path || s.files[0]!.sha256 !== tag.sha256", to: "s.files[0]!.sha256 !== tag.sha256", suite: "publish" },
	{ name: "L106: a tagged version names no task", file: CONTROL, from: "if (!made.rowCount) refuse(", to: "if (false) refuse(", suite: "publish" },
	{ name: "L106: a tagged version names another entity's task", file: CONTROL, from: "(b.id is null or b.entity = $2) and", to: "$2::text is not null and", suite: "publish" },
	{ name: "L106: two items share one project", file: CONTROL, from: '.rowCount) refuse("slug_taken");', to: '.rowCount === -1) refuse("slug_taken");', suite: "publish" },
	{ name: "L106: a brand item names a commit", file: CONTROL, from: "else if (s.commit !== undefined) refuse(", to: "else if (false) refuse(", suite: "publish" },
	{ name: "L106: the database takes a version that is not its tag", file: DB67, from: "\t\t\tor new.files is distinct from jsonb_build_array(", to: "\t\t\tor false and new.files is distinct from jsonb_build_array(", suite: "publish" },
	{ name: "L106: the database takes a branch as the commit", file: DB67, from: "if coalesce(new.commit_sha, '') !~ '^[0-9a-f]{40}$'", to: "if new.commit_sha is null", suite: "publish" },
	{ name: "L106: the database lets a version's commit change", file: DB67, from: "if new.commit_sha is distinct from old.commit_sha then", to: "if false then", suite: "publish" },
	{ name: "L106: the database takes another kind's commit", file: DB67, from: "elsif new.commit_sha is not null then", to: "elsif false then", suite: "publish" },
	{ name: "L106: the database takes two items on one project", file: DB67, from: "create unique index library_item_project", to: "create index library_item_project", suite: "publish" },
	// L49: a version whose publish ended with no tag is approved again, and only that one.
	{ name: "L49: a version whose publish failed is never approved again", file: CONTROL, from: 'const again = v.status === "approved" && TAGGED.includes(v.kind);', to: "const again = false;", suite: "publish" },
	{ name: "L49: a version is approved again while its publish is live", file: CONTROL, from: "and q.state not in ('failed', 'expired')", to: "and false", suite: "publish" },
	{ name: "L49: an expired publish blocks a new approval", file: CONTROL, from: "and q.state not in ('failed', 'expired')", to: "and q.state <> 'failed'", suite: "publish" },
	{ name: "L49: a new approval rewrites the version", file: CONTROL, from: "if (again) return {", to: "if (again && false) return {", suite: "publish" },
];

// Every package with each package's node_modules linked to the original, and the files the tests read.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "control-library-mutant-"));
	cpSync(join(repo, "packages"), join(dir, "packages"), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
	for (const p of ["", "control", "connectors"].flatMap((p) => readdirSync(join(repo, "packages", p)).map((d) => join(p, d)))) {
		const modules = join(repo, "packages", p, "node_modules");
		if (existsSync(modules) && existsSync(join(dir, "packages", p))) symlinkSync(modules, join(dir, "packages", p, "node_modules"));
	}
	if (existsSync(join(repo, "node_modules"))) symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
	for (const d of ["spec", "docs/spec", "task-types", "roles", "playbooks"]) cpSync(join(repo, d), join(dir, d), { recursive: true });
	return dir;
}

async function suite(dir: string, m: Mutation): Promise<Failure | null> {
	const [folder, tests] = m.suite ? SUITES[m.suite] : ["packages/control/library", null];
	const cwd = join(dir, folder);
	const files = tests ?? readdirSync(cwd).filter((f) => f.endsWith(".db.test.ts"));
	try {
		// The search plant is caught by the Perf test's completeness check, so the Perf test runs here too.
		await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...files], { cwd, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

async function mutant(m: Mutation): Promise<string> {
	const source = readFileSync(join(repo, "packages", m.file), "utf8");
	const count = source.split(m.from).length - 1;
	if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
	const dir = copy();
	try {
		writeFileSync(join(dir, "packages", m.file), source.replace(m.from, () => m.to));
		const failed = await judged(() => suite(dir, m));
		return failed ? caught(m.name, failed) : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(join(repo, "packages"), all);
if (!process.env.DATABASE_URL) {
	console.error("DATABASE_URL is not set");
	process.exit(2);
}
const only = process.argv.slice(2);
const chosen = only.length ? all.filter((m) => only.some((o) => m.name.includes(o))) : all;
let failed = 0;
for (const m of chosen) {
	const line = await mutant(m);
	console.log(line);
	if (failsSuite(line)) failed++;
}
console.log(failed ? `${failed} of ${chosen.length} mutations survived or broke the copy` : `ok: ${chosen.length} mutations caught`);
process.exit(failed ? 1 : 0);
