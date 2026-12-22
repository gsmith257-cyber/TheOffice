// The company library in control (docs/spec/19-company-library.md, build plan PR-13a, gates G-81 to G-83), as
// office_control. The rules are core's port of the reference model (packages/core/library); this file runs them on
// Postgres, where migration 0039's constraints and triggers hold the same rules again. Each change commits with its
// event in one transaction, then the item's card is rendered from its rows and written to the brain's library/
// directory. A card write that fails is repaired by `cards`, which writes every card again and commits only changes.
import type pg from "pg";
import { isTitle, mayRead, scan } from "../brain/claim.ts";
import { loadLibrary, readPlaybookFile, sha256 as templateSha } from "../compliance/library.ts";
import type { Authority } from "../authority/authority.ts";
import { type BusinessId, type LegalEntityId, type LibraryItemId, newId, type RoleId } from "../../core/ids.ts";
import { templateSha as infraSha } from "../../core/infra/plan.ts";
import { allowedLicense } from "../../core/provisioning/license.ts";
import {
	acceptResult,
	card,
	type CardVersion,
	cardPath,
	checkItem,
	COMMIT,
	compareVersions,
	type Item,
	type Kind,
	KINDS,
	type LibraryPolicy,
	parseRecord,
	REVIEWERS,
	SLUG,
	TAGGED,
	tagFile,
	type Update,
	updatesFor,
	type Who,
} from "../../core/library/library.ts";
import type { Instant } from "../../core/treasury/keys.ts";

export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string; errors?: string[] };
type Q = pg.Pool | pg.ClientBase;
export type Counsel = { confirmed_by: string; confirmed_on: string; sha256: string };
export type Submission = {
	role: RoleId;
	kind: string;
	slug: string;
	// The business the item belongs to, or null for a company item.
	business: BusinessId | null;
	version: string;
	title: string;
	description: string;
	owner_role: RoleId | "";
	license: string;
	terms_case?: string | null;
	files: { path: string; sha256: string }[];
	// A brand, vendor or support item's own text, one for each file, which the version keeps for its readers.
	texts?: Readonly<Record<string, string>>;
	variables?: string[];
	fits?: Record<string, string[]>;
	// The task that made the version, which a design or code version names, and the items it came from.
	provenance: { task: string | null; from: string[] };
	// Required for a design or code item, and only there: the 40-digit id of the commit in the item's own project in the
	// library group that the version's tag is made from. Its one file is that tag, pinned to this commit.
	commit?: string;
	// Required for a support item: whether it states a policy, which Compliance then approves too.
	states_policy?: boolean;
	// Required for a code item, and may be empty: each dependency with its licence, and the decided terms case that
	// allows a licence outside `provisioning.open_source_allowed`.
	dependencies?: { name: string; version: string; license: string; terms_case?: string }[];
	// Required for an infra item, and only there: its JSON template (L48). Its one file is the template, pinned by the
	// SHA-256 of the template's canonical JSON, and its variables are the template's parameters.
	template?: Readonly<Record<string, unknown>>;
	at: Instant;
};
// The update task's port: control/tasks' `open`, which joins the caller's transaction.
export type OpenTask = (o: { type: string; entity: string; business: string | null; owner: string; creator: string | null; input: unknown; deadline: string; priority?: "P0" | "P1" | "P2" | "P3" }, within?: pg.ClientBase) => Promise<{ ok: true; task: string } | { ok: false; reason: string; message: string }>;
export type CardWriter = { card(c: { path: string; text: string; at: Instant }): Promise<{ ok: true } | { ok: false; reason: string; errors?: string[] }> };

class Refused extends Error {
	readonly reason: string;
	readonly errors: string[] | undefined;
	constructor(reason: string, errors?: string[]) {
		super(reason);
		this.reason = reason;
		this.errors = errors;
	}
}
const refuse = (reason: string, errors?: string[]): never => {
	throw new Refused(reason, errors);
};
async function run<T>(f: () => Promise<T>): Promise<Outcome<T>> {
	try {
		return { ok: true, value: await f() };
	} catch (e) {
		if (e instanceof Refused) return { ok: false, reason: e.reason, ...(e.errors ? { errors: e.errors } : {}) };
		throw e;
	}
}
async function tx<T>(pool: pg.Pool, body: (c: pg.PoolClient) => Promise<T>): Promise<T> {
	const c = await pool.connect();
	try {
		await c.query("begin");
		const v = await body(c);
		await c.query("commit");
		return v;
	} catch (e) {
		await c.query("rollback").catch(() => {});
		throw e;
	} finally {
		c.release();
	}
}

// The kinds whose text a version keeps itself.
export const TEXTS: readonly Kind[] = ["brand", "vendor", "support"];
export const textSha = templateSha;
// A design or code version's files at a commit of its project in the library group, read by the executor
// (packages/executor/library/tags.ts `read`): the paths alone, one file, or every file with "*".
export type LibraryFiles = { ok: true; files: Readonly<Record<string, string | null>> } | { ok: false; reason: "not_in_library" };
export type FilesPort = (x: { slug: string; commit: string; path?: string }) => Promise<LibraryFiles>;
export const PLAYBOOKS = "playbooks/";
// A version's files with their text, by path. A design or code version's come from `tagged`, the executor's read. A
// legal file whose text is no longer the one the version pins has null, as a file with no text does.
export function filesOf(v: { kind: string; files: { path: string; sha256: string }[]; texts: Record<string, string> | null; template: unknown }, tagged: LibraryFiles | null): Record<string, string | null> {
	if (TAGGED.includes(v.kind as Kind)) return tagged?.ok ? { ...tagged.files } : {};
	const text = (path: string, sha: string): string | null => {
		if (v.kind === "infra") return JSON.stringify(v.template, null, 2);
		if (v.kind !== "legal") return v.texts?.[path] ?? null;
		if (!path.startsWith(PLAYBOOKS)) return null;
		const now = readPlaybookFile(path.slice(PLAYBOOKS.length));
		return textSha(now) === sha ? now : null;
	};
	return Object.fromEntries(v.files.map((f) => [f.path, text(f.path, f.sha256)]));
}

const DAY_MS = 86_400_000;
const UPDATE_TASK = "gm.library_update";
// Postgres's [[:cntrl:]], as migration 0039 checks the title and the license: C0, DEL and C1, on either cluster locale.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const asItem = (r: Record<string, any>): Item => ({
	id: r.item,
	version: r.version,
	kind: r.kind,
	status: r.status,
	owner_role: r.owner_role,
	author: r.author,
	...(r.reviewer ? { reviewer: r.reviewer } : {}),
	counsel_confirmed: r.counsel !== null,
	license: r.license,
	...(r.terms_case ? { terms_case: r.terms_case } : {}),
	files: r.files,
	...(r.template ? { template: r.template } : {}),
});
// A version with its item: every column but `search`, the text only `ranked` reads.
const VERSION = `select v.item, v.version, v.status, v.title, v.description, v.owner_role, v.author, v.reviewer, v.counsel, v.license, v.terms_case, v.files, v.variables,
	v.fits, v.provenance, v.submitted_at, v.approved_at, v.withdrawn_reason, v.states_policy, v.policy_reviewer, v.dependencies, v.nearest, v.template,
	i.kind, i.business, i.name as slug, i.entity from library_version v join library_item i on i.id = v.item`;

// G-83 for one update task's result: migration 0039's library_update_problem, which the acceptance's trigger runs too,
// so judgeRun records the refusal instead of failing on the trigger. Null for a task of another type.
export async function updateProblem(q: Q, type: string, task: string): Promise<string | null> {
	return type === UPDATE_TASK ? ((await q.query("select library_update_problem($1) as p", [task])).rows[0]?.p ?? null) : null;
}

// G-81 for one accepted result: acceptResult on the record of the run judged, with the versions of the item its
// decision names, then the logged search the record cites, as migration 0042's library_search_problem checks it. A
// result is a report of the task type's output kind, `result`, so a progress note is none. The run judged is the run
// named, or for a person's acceptance, which names none, the run that recorded the task's newest result, else the
// search's own. The record is that run's newest `library.search` report, or for a person's acceptance the task's newest
// when that run recorded none. The code it refuses with, or null.
export async function reuseProblem(q: Q, entity: string, at: { run: string | null; task: string; result: string }): Promise<string | null> {
	const { judged, body } = (
		await q.query(
			`select j.run as judged, (select r.body from task_report r where r.kind = 'library.search' and ${at.run === null ? "r.task = $2" : "r.run = $1"} order by r.run = j.run desc, r.recorded_at desc, r.n desc limit 1) as body
			from (select coalesce($1::text, (select run from task_report where task = $2 and kind = $3 order by recorded_at desc, run desc, n desc limit 1)) as run) j`,
			[at.run, at.task, at.result],
		)
	).rows[0];
	const record = parseRecord(body);
	const d = record?.decision;
	const items = d && d.kind !== "new" ? (await q.query(`${VERSION} where v.item = $1 and i.entity = $2`, [d.item, entity])).rows.map(asItem) : [];
	const problem = acceptResult(true, record, items)[0]?.code;
	if (problem || !record || !d) return problem ?? null;
	// The log's id as 0039 reads it, its text: no leading zero.
	// The search comes before the work: `late` when one of the judged run's results came before the search; a search of
	// another run of the task is stale.
	const s = record.search && /^[1-9]\d{0,17}$/.test(record.search)
		? (
				await q.query(
					`select s.*, a.task, j.run as judged, exists (select from task_report r where r.run = j.run and r.kind = $4 and r.recorded_at < s.searched_at) as late
					from library_search s left join agent_run a on a.id = s.run
					cross join lateral (select coalesce($3::text, s.run) as run) j
					where s.id = $1 and s.entity = $2`,
					[record.search, entity, judged, at.result],
				)
			).rows[0]
		: undefined;
	if (!s) return "search_not_logged";
	if (s.run === null || (at.run !== null ? s.run !== at.run : s.task !== at.task)) return "search_other_run";
	if (s.late) return "search_after_result";
	if (s.run !== s.judged) return "stale_search";
	if (s.kind !== (await q.query("select tt.reusable_kind from task t join task_type tt on tt.id = t.task_type where t.id = $1", [at.task])).rows[0]?.reusable_kind) return "search_other_kind";
	if (s.query !== record.query) return "query_mismatch";
	const hits = new Set((s.hits as { item: string }[]).map((h) => h.item));
	if (!record.considered.every((c) => hits.has(c)) || (d.kind !== "new" && !hits.has(d.item))) return "not_in_search";
	if (d.kind === "new" && (s.hits as { item: string; status: string }[]).some((h) => h.status === "approved" && !record.considered.includes(h.item))) return "hits_not_considered";
	return null;
}

// A template in the registry the launch gate reads (playbooks/templates.json, PR-14's loader): its file under
// playbooks/, the SHA-256 of its text and counsel's confirmation, which stands only while it names that SHA-256.
export type TemplateRecord = { id: string; file: string; sha256: string; counsel: Counsel | null };
const repositoryTemplates = (): TemplateRecord[] => [...loadLibrary().templates.values()].map((t) => ({ id: t.id, file: t.file, sha256: templateSha(t.text), counsel: t.counsel }));

// A design or code version ventures may move to: its tag is in GitLab, since the publish its approval filed succeeded.
const PUBLISHED = `(v.status <> 'approved' or v.commit_sha is null or exists (select from action_request q where q.action ->> 'kind' = 'library.publish' and q.action ->> 'item' = v.item and q.action ->> 'version' = v.version and q.state = 'succeeded'))`;

// `publish` is authority's filePublish. Without it no design or code version is approved.
export function library(cfg: { pool: pg.Pool; entity: LegalEntityId; allowed: readonly string[]; policy: LibraryPolicy; brain?: CardWriter; open?: OpenTask; publish?: Authority["filePublish"]; templates?: readonly TemplateRecord[] }) {
	const { pool, entity } = cfg;
	const templates = cfg.templates ?? repositoryTemplates();

	async function roleOf(q: Q, id: string | null | undefined): Promise<Who & { id: string }> {
		const r = id ? (await q.query("select r.name, r.business, w.skill from role r left join worker w on w.role = r.id and w.state = 'active' where r.id = $1", [id])).rows[0] : undefined;
		return r && isTitle(r.name) ? { id: id!, title: r.name, business: r.business, skill: r.skill } : refuse("unknown_role");
	}
	async function event(c: Q, type: string, business: string | null, payload: object, actor: string | null) {
		await c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6)", [newId("event"), type, entity, business, payload, actor]);
	}
	// One item's submissions and approvals take turns, on a lock named by the item's kind, business and slug, which
	// exist before its row does.
	async function lockItem(c: Q, i: { kind: string; business: string | null; slug: string }) {
		await c.query("select pg_advisory_xact_lock(hashtext($1))", [`library:${entity}:${i.kind}:${i.business ?? ""}:${i.slug}`]);
	}
	async function versionOf(q: Q, item: string, version: string, lock = false) {
		return (await q.query(`${VERSION} where v.item = $1 and v.version = $2 and i.entity = $3${lock ? " for update of v" : ""}`, [item, version, entity])).rows[0] ?? refuse("unknown_item");
	}
	// A licence outside the list, the item's own or a dependency's, stands on a terms case of the entity that is decided
	// with an allowing newest outcome (19, what the library holds), whose facts (its case.opened payload) name that
	// licence, and which is the company's or the item's own business's. A dependency's case also names that dependency
	// (19, design and code); the item's own case names none.
	async function allows(terms_case: string | null | undefined, subject: { license: string; dependency: string | null; business: string | null }): Promise<boolean> {
		const r = await pool.query(
			`select from compliance_case k join event o on o.type = 'case.opened' and o.payload ->> 'case' = k.id and o.entity = $2
			where k.id = $1 and k.state = 'decided' and o.payload ->> 'license' = $3 and o.payload ->> 'dependency' is not distinct from $4
				and (k.business is null or k.business = $5)
				and (select d.payload ->> 'outcome' from event d where d.type = 'case.decided' and d.payload ->> 'case' = k.id order by d.seq desc limit 1) in ('allow', 'allow_with_conditions')`,
			[terms_case ?? null, entity, subject.license, subject.dependency, subject.business],
		);
		return r.rowCount === 1;
	}
	// The library search's ranking: the entity's versions of a kind in the given states, the company's and those of the
	// `businesses` named, ranked by the query's words, OR'd, against each version's `search` text (its slug, title,
	// description and fit, which migration 0039 keeps under a GIN index). A query with no word lists the kind's items by
	// title.
	async function ranked(q: Q, x: { businesses: readonly string[]; kind: Kind; query: string; statuses: readonly string[]; limit: number }) {
		const words = [...new Set(x.query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 32);
		return (
			await q.query(
				`select i.id as item, i.name as slug, i.business, v.version, v.status, v.title, v.description, v.fits,
					case when $5 = '' then 0 else ts_rank(v.search, to_tsquery('english', $5)) end as score
				from library_item i join library_version v on v.item = i.id
				where i.entity = $1 and i.kind = $2 and v.status = any($3) and (i.business is null or i.business = any($4))
					and ($5 = '' or numnode(to_tsquery('english', $5)) = 0 or v.search @@ to_tsquery('english', $5))
				order by score desc, v.title, i.id, string_to_array(v.version, '.')::integer[] desc
				limit $6`,
				[entity, x.kind, x.statuses, x.businesses, words.join(" | "), x.limit],
			)
		).rows;
	}

	// The item's card from its rows, written to the brain: null, or the brain's refusal. A refused write leaves the rows
	// as they are, the caller hears of it, and `cards` repairs it.
	async function writeCard(item: string, at: Instant, brain = cfg.brain): Promise<{ reason: string; errors?: string[] } | null> {
		if (!brain) return null;
		const rows = (await pool.query(`${VERSION} where v.item = $1`, [item])).rows;
		const r = rows[0];
		if (!r) return null;
		const w = await brain.card({ path: cardPath(r.kind, r.slug, r.business), text: card({ id: item, kind: r.kind, slug: r.slug, business: r.business, versions: rows as CardVersion[] }), at });
		return w.ok ? null : w;
	}
	// A committed change whose card the brain refused comes back as `card_refused`, with the brain's reason first.
	async function withCard<T>(r: Outcome<T>, item: (v: T) => string, at: Instant): Promise<Outcome<T>> {
		const refused = r.ok ? await writeCard(item(r.value), at) : null;
		return refused ? { ok: false, reason: "card_refused", errors: [refused.reason, ...(refused.errors ?? [])] } : r;
	}

	// A draft version (G-82 at submission): the model's checks on a draft, a scan of everything the card shows, and a
	// version newer than every version of the item. The item is the entity's item of that kind, business and slug, or a
	// new one.
	async function submitIn(s: Submission) {
		const author = await roleOf(pool, s.role);
		if (s.business !== null && author.business !== s.business) refuse("not_author");
		if (!SLUG.test(s.slug) || s.slug.length > 80) refuse("invalid_item", ["slug is lower-case words joined by hyphens, at most 80 characters"]);
		if (s.owner_role) await roleOf(pool, s.owner_role);
		// The card writes every value as JSON; a control character in a one-line field is refused all the same.
		if (CONTROL.test(s.title) || CONTROL.test(s.license)) refuse("invalid_item", ["the title and the license hold no control character"]);
		if ((s.kind === "support") !== (typeof s.states_policy === "boolean")) refuse("invalid_item", ["a support item says whether it states a policy"]);
		if (s.kind !== "code" && s.dependencies !== undefined) refuse("invalid_item", ["only a code item lists dependencies"]);
		if (TAGGED.includes(s.kind as Kind)) {
			const tag = COMMIT.test(s.commit ?? "") ? tagFile(s.slug, s.version, s.commit!) : null;
			if (!tag || s.files.length !== 1 || s.files[0]!.path !== tag.path || s.files[0]!.sha256 !== tag.sha256) refuse("invalid_item", ["a design or code version names its commit, and its one file is its tag in the library group, pinned to that commit"]);
			// The publish its approval files belongs to the task that made the version (authority.ts filePublish): none of
			// another entity's business, and the item's business's when the item is a venture's, as the author is.
			const made = await pool.query("select from task t left join business b on b.id = t.business where t.id = $1 and (b.id is null or b.entity = $2) and ($3::text is null or t.business = $3) and ($4::text is null or t.business is null or t.business = $4)", [s.provenance.task, entity, s.business, author.business]);
			if (!made.rowCount) refuse("unknown_task", ["a design or code version names the task that made it"]);
			// Its project in the library group is library/<slug>, so no other design or code item takes the slug (0067).
			if ((await pool.query("select from library_item where entity = $1 and name = $2 and kind = any($3) and (kind, coalesce(business, '')) is distinct from ($4, coalesce($5, ''))", [entity, s.slug, TAGGED, s.kind, s.business])).rowCount) refuse("slug_taken");
		} else if (s.commit !== undefined) refuse("invalid_item", ["only a design or code version names a commit"]);
		if (s.texts !== undefined) {
			if (!TEXTS.includes(s.kind as Kind)) refuse("invalid_item", ["only a brand, vendor or support item keeps its text here"]);
			if (Object.keys(s.texts).length !== s.files.length || s.files.some((f) => s.texts![f.path] === undefined || textSha(s.texts![f.path]!) !== f.sha256)) refuse("invalid_item", ["each file has its text, pinned by the text's SHA-256"]);
		}
		if (s.kind === "infra") {
			const t = s.template;
			const params = typeof t === "object" && t !== null && !Array.isArray(t) ? t.parameters : undefined;
			const names = typeof params === "object" && params !== null && !Array.isArray(params) ? Object.keys(params).sort() : null;
			let sha: string | null = null;
			try {
				sha = names ? infraSha(t) : null;
			} catch {
				// A number that is not a safe integer has no canonical JSON.
			}
			if (!sha || s.files.length !== 1 || s.files[0]!.sha256 !== sha) refuse("invalid_item", ["an infra item holds one JSON template with its parameters, and its one file is pinned to the template's SHA-256"]);
			if ((s.variables ?? []).slice().sort().join() !== names!.join()) refuse("wrong_variables", [`the template takes ${names!.join(", ")}`]);
		} else if (s.template !== undefined) refuse("invalid_item", ["only an infra item holds a template"]);
		if (s.kind === "code") {
			const field = (x: unknown) => typeof x === "string" && x.length > 0 && x.length <= 200 && !CONTROL.test(x);
			if (!Array.isArray(s.dependencies) || !s.dependencies.every((d) => typeof d === "object" && d !== null && field(d.name) && field(d.version) && field(d.license) && (d.terms_case === undefined || typeof d.terms_case === "string")))
				refuse("invalid_item", ["a code item lists its dependencies, each with its name, version and licence"]);
			const outside: string[] = [];
			for (const d of s.dependencies!) if (!allowedLicense(d.license, cfg.allowed) && !(await allows(d.terms_case, { license: d.license, dependency: d.name, business: s.business }))) outside.push(`${d.name}@${d.version}: ${d.license}`);
			if (outside.length) refuse("dependency_license_not_allowed", outside);
		}
		const draft: Item = { id: "", version: s.version, kind: s.kind as Kind, status: "draft", owner_role: s.owner_role, author: s.role, license: s.license, ...(s.terms_case ? { terms_case: s.terms_case } : {}), files: s.files, ...(s.template ? { template: s.template } : {}) };
		const problems = checkItem(draft, cfg.allowed);
		if (problems.length) refuse(problems[0]!.code, problems.map((p) => p.detail ?? p.code));
		// A license outside the list stands only on a terms case decided to allow it.
		if (s.license !== "company-owned" && !allowedLicense(s.license, cfg.allowed) && !(await allows(s.terms_case, { license: s.license, dependency: null, business: s.business }))) refuse("license_not_allowed", ["no terms case of the entity is decided to allow it"]);
		// Every field the card shows, scanned as the brain will scan the card, and the item's own text (19: no customer data
		// or secret).
		const text = [s.slug, s.title, s.description, s.license, s.terms_case ?? "", ...[s.files, s.variables ?? [], s.fits ?? {}, s.provenance, s.dependencies ?? []].map((x) => JSON.stringify(x)), ...Object.values(s.texts ?? {})].join("\n");
		const found = scan(text);
		if (found.length) refuse("scan", found);
		// The publisher shows the reviewer the three nearest other items (19): the library search with the version's title
		// and description, over what the item's own readers may read, so a company item's card names no venture's item.
		const near = await ranked(pool, { businesses: s.business === null ? [] : [s.business], kind: s.kind as Kind, query: `${s.title} ${s.description}`, statuses: ["approved"], limit: 4 });
		return tx(pool, async (c) => {
			await lockItem(c, s);
			const existing = (await c.query("select id from library_item where entity = $1 and kind = $2 and coalesce(business, '') = coalesce($3, '') and name = $4", [entity, s.kind, s.business, s.slug])).rows[0]?.id as string | undefined;
			const item = existing ?? newId("library_item");
			if (!existing) await c.query("insert into library_item (id, name, entity, kind, business) values ($1, $2, $3, $4, $5)", [item, s.slug, entity, s.kind, s.business]);
			const versions = (await c.query("select version from library_version where item = $1", [item])).rows.map((r) => r.version as string);
			if (versions.some((v) => compareVersions(v, s.version) >= 0)) refuse("version_not_newer");
			const nearest = near.map((h) => h.item as string).filter((i) => i !== item).slice(0, 3);
			await c.query(
				`insert into library_version (item, version, status, title, description, owner_role, author, license, terms_case, files, variables, fits, provenance, submitted_at, states_policy, dependencies, nearest, template, commit_sha, texts)
				values ($1, $2, 'draft', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
				[item, s.version, s.title, s.description, s.owner_role, s.role, s.license, s.terms_case ?? null, JSON.stringify(s.files), s.variables ?? [], s.fits ?? {}, s.provenance, s.at, s.states_policy ?? null, s.dependencies ? JSON.stringify(s.dependencies) : null, nearest, s.template ? JSON.stringify(s.template) : null, s.commit ?? null, s.texts ? JSON.stringify(s.texts) : null],
			);
			await event(c, "library.submitted", s.business, { item, version: s.version, kind: s.kind, slug: s.slug, nearest }, s.role);
			return { item, version: s.version, nearest };
		});
	}

	// G-82 at approval: a reviewer of its kind who is not its author, and for a legal item counsel's confirmation of one
	// of its files, read from the template registry, never from the reviewer. The approval deprecates the item's older
	// approved versions in the same transaction, which also files a design or code version's library.publish with the
	// reviewer's decision, so neither stands without the other. A version whose publish ended with no tag, failed or
	// expired, is approved again: a reviewer's new decision files a new publish, and nothing else changes (L49).
	async function approveIn(a: { role: RoleId; item: string; version: string; at: Instant }) {
		return tx(pool, async (c) => {
			// The item's lock, submit's: two approvals of one item take turns, so the second reads the first's approval.
			const i = (await c.query("select kind, business, name as slug from library_item where id = $1 and entity = $2", [a.item, entity])).rows[0];
			if (i) await lockItem(c, i);
			const v = await versionOf(c, a.item, a.version, true);
			const again = v.status === "approved" && TAGGED.includes(v.kind);
			if (v.status !== "draft" && !again) refuse("wrong_state");
			if (again && (await c.query("select from action_request q where q.action ->> 'kind' = 'library.publish' and q.action ->> 'item' = $1 and q.action ->> 'version' = $2 and q.state not in ('failed', 'expired')", [a.item, a.version])).rowCount) refuse("wrong_state");
			// An approved version is current (19), so a draft older than one is never approved.
			const approved = (await c.query("select version from library_version where item = $1 and status = 'approved'", [a.item])).rows;
			if (approved.some((o) => compareVersions(o.version, a.version) > 0)) refuse("older_than_approved");
			const reviewer = await roleOf(c, a.role);
			const author = await roleOf(c, v.author);
			// The version's file at the template's own path, playbooks/<file>, which the launch gate compares with the text it
			// renders, holds the text counsel confirmed.
			const counsel = v.kind === "legal" ? (templates.find((t) => t.counsel?.sha256 === t.sha256 && v.files.some((f: { path: string; sha256: string }) => f.path === `playbooks/${t.file}` && f.sha256 === t.sha256))?.counsel ?? null) : null;
			const problems = checkItem({ ...asItem(v), status: "approved", reviewer: reviewer.id, counsel_confirmed: counsel !== null }, cfg.allowed);
			if (problems.length) refuse(problems[0]!.code);
			// A support item that states a policy: Compliance approves it first, which leaves it a draft for its GM.
			if (v.states_policy && reviewer.title === "compliance" && reviewer.id !== v.author) {
				if (v.policy_reviewer) refuse("wrong_state");
				await c.query("update library_version set policy_reviewer = $3 where item = $1 and version = $2", [a.item, a.version, reviewer.id]);
				await event(c, "library.approved", v.business, { item: a.item, version: a.version, reviewer: reviewer.id, pending: "gm" }, reviewer.id);
				return { item: a.item, version: a.version, deprecated: [] as string[], pending: "gm" as const };
			}
			if (!REVIEWERS[v.kind as Kind](reviewer, author, v.business)) refuse("not_reviewer");
			if (v.states_policy && !v.policy_reviewer) refuse("policy_unreviewed");
			const publish = async () => {
				if (!TAGGED.includes(v.kind)) return {};
				const r = cfg.publish ? await cfg.publish({ item: a.item as LibraryItemId, version: a.version, reviewer: a.role, at: a.at }, c) : refuse("no_publisher");
				return r.ok ? { publish: r.value } : refuse(r.reason);
			};
			if (again) return { item: a.item, version: a.version, deprecated: [] as string[], ...(await publish()) };
			await c.query("update library_version set status = 'approved', reviewer = $3, counsel = $4, approved_at = $5 where item = $1 and version = $2", [a.item, a.version, reviewer.id, counsel, a.at]);
			await event(c, "library.approved", v.business, { item: a.item, version: a.version, reviewer: reviewer.id }, reviewer.id);
			const older = (await c.query("update library_version set status = 'deprecated' where item = $1 and status = 'approved' and string_to_array(version, '.')::integer[] < string_to_array($2::text, '.')::integer[] returning version", [a.item, a.version])).rows;
			for (const o of older) await event(c, "library.deprecated", v.business, { item: a.item, version: o.version, by: a.version }, reviewer.id);
			return { item: a.item, version: a.version, deprecated: older.map((o) => o.version as string), ...(await publish()) };
		});
	}

	// A version found wrong, by its owner role or a reviewer of its kind (19's lifecycle), or a draft its reviewer turns
	// down, Compliance for one whose policy it has not approved. The author hears of it through the inbox.
	async function withdrawIn(w: { role: RoleId; item: string; version: string; reason: string; at: Instant }) {
		return tx(pool, async (c) => {
			const v = await versionOf(c, w.item, w.version, true);
			const by = await roleOf(c, w.role);
			const reviews = REVIEWERS[v.kind as Kind](by, await roleOf(c, v.author), v.business);
			const draft = v.status === "draft";
			if (draft ? by.id === v.author || !(reviews || (v.states_policy && !v.policy_reviewer && by.title === "compliance")) : by.id !== v.owner_role && !reviews) refuse("not_reviewer");
			if (!draft && v.status !== "approved" && v.status !== "deprecated") refuse("wrong_state");
			if (!w.reason.trim() || w.reason.length > 500) refuse("invalid_item", ["a withdrawal names its reason in at most 500 characters"]);
			await c.query("update library_version set status = 'withdrawn', withdrawn_reason = $3, reviewer = coalesce(reviewer, $4) where item = $1 and version = $2", [w.item, w.version, w.reason, by.id]);
			await event(c, "library.withdrawn", v.business, { item: w.item, version: w.version, reason: w.reason, ...(draft ? { from: "draft" } : {}) }, by.id);
			return { item: w.item, version: w.version };
		});
	}

	// Every version of the entity's items that passes `where`, and every venture's newest instance of each, in the model's
	// shapes.
	async function state(q: Q, where = "true") {
		const items = (await q.query(`${VERSION} where i.entity = $1 and ${where}`, [entity])).rows.map(asItem);
		const instances = (
			await q.query("select distinct on (n.business, n.item) n.business, n.item, n.version from library_instance n join library_item i on i.id = n.item where i.entity = $1 order by n.business, n.item, n.seq desc", [entity])
		).rows.map((r) => ({ business: r.business as string, item: r.item as string, version: r.version as string }));
		return { items, instances };
	}

	// The updates due now: updatesFor on every version and every venture's newest instance. A design or code version whose
	// tag is not published yet is none a venture can take, so it is no update's target.
	const due = async (): Promise<Update[]> => {
		const s = await state(pool, PUBLISHED);
		return updatesFor(s.items, s.instances, cfg.policy);
	};

	return {
		submit: async (s: Submission) => withCard(await run(() => submitIn(s)), (v) => v.item, s.at),
		approve: async (a: { role: RoleId; item: string; version: string; at: Instant }) => withCard(await run(() => approveIn(a)), (v) => v.item, a.at),
		withdraw: async (w: { role: RoleId; item: string; version: string; reason: string; at: Instant }) => withCard(await run(() => withdrawIn(w)), (v) => v.item, w.at),

		// The library search (19, reuse before you create): `ranked` over the approved items of a kind that the caller may
		// read, the company's and those of each business whose scope the brain lets it read (09: the venture's own roles
		// and the CEO), with deprecated versions too when the caller is adapting. Every search is logged with its caller,
		// business, run, query and hits in order (G-81): a search record cites the log's id as `search`. A run named is the
		// caller's own run. The log's time is the database's, which 0039 sets, as the run's reports' are, never the caller's.
		search: (x: { role: RoleId; kind: Kind; query: string; adapt?: boolean; limit?: number; run?: string }) =>
			run(async () => {
				const reader = await roleOf(pool, x.role);
				if (!KINDS.includes(x.kind)) refuse("unknown_kind");
				if (x.run !== undefined && !(await pool.query("select from agent_run where id = $1 and role = $2 and entity = $3", [x.run, reader.id, entity])).rowCount) refuse("not_your_run");
				const limit = x.limit ?? 20;
				if (!Number.isInteger(limit) || limit < 1 || limit > 100) refuse("invalid_limit");
				const businesses = (await pool.query("select id from business where entity = $1", [entity])).rows
					.map((r) => r.id as BusinessId)
					.filter((business) => mayRead({ role: reader.id as RoleId, title: reader.title, business: reader.business as BusinessId | null }, { kind: "venture", business }));
				const hits = await ranked(pool, { businesses, kind: x.kind, query: x.query, statuses: x.adapt ? ["approved", "deprecated"] : ["approved"], limit });
				const logged = hits.map((h) => ({ item: h.item, version: h.version, status: h.status }));
				const search = (
					await pool.query("insert into library_search (entity, role, business, run, kind, query, adapt, hits) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id", [entity, reader.id, reader.business, x.run ?? null, x.kind, x.query, !!x.adapt, JSON.stringify(logged)])
				).rows[0].id as string;
				return { search: String(search), hits: hits.map((h) => ({ ...h, score: Number(h.score) })) };
			}),

		// A venture takes an approved version (G-83): its task belongs to the business, and a legal template's variables are
		// exactly the template's.
		record: (x: { role: RoleId; business: BusinessId; item: string; version: string; variables: Record<string, string>; task: string; at: Instant }) =>
			run(() =>
				tx(pool, async (c) => {
					const by = await roleOf(c, x.role);
					if (by.business !== x.business) refuse("not_author");
					const v = await versionOf(c, x.item, x.version);
					if (v.status !== "approved") refuse("not_reusable", [v.status]);
					if (v.business !== null && v.business !== x.business) refuse("unknown_item");
					const given = Object.keys(x.variables).sort().join();
					if (v.kind === "legal" && given !== [...v.variables].sort().join()) refuse("wrong_variables", [`takes ${v.variables.join(", ")}`]);
					const seq = (await c.query("insert into library_instance (business, item, version, variables, task, recorded_at) values ($1, $2, $3, $4, $5, $6) returning seq", [x.business, x.item, x.version, x.variables, x.task, x.at])).rows[0].seq;
					await event(c, "library.instance_recorded", x.business, { item: x.item, version: x.version, task: x.task }, by.id);
					return { seq: String(seq) };
				}),
			),

		due,
		// control's update job (G-83): an update task for each update due that has none yet, for the venture's GM, due in the
		// update's days from `at`, in one transaction with its library_update row and library.update_opened. An update due
		// at once, a withdrawn version's, is urgent and opens as P1, any other as P2. A venture with no GM is named in
		// `skipped`.
		updates: async (at: Instant) => {
			const opened: (Update & { task: string })[] = [];
			const skipped: { business: string; item: string; reason: string }[] = [];
			for (const u of await due()) {
				const gm = (await pool.query("select id from role where business = $1 and name = 'gm' order by id limit 1", [u.business])).rows[0]?.id as string | undefined;
				if (!gm || !cfg.open) {
					skipped.push({ business: u.business, item: u.item, reason: gm ? "no_task_port" : "no_gm" });
					continue;
				}
				const open = cfg.open;
				const due = new Date(Date.parse(at) + u.due_days * DAY_MS).toISOString();
				const urgent = u.due_days === 0;
				const r = await tx(pool, async (c) => {
					// The instance's lock: one job at a time reads and opens its tasks. A task that ended, cancelled, failed,
					// superseded or accepted, no longer counts, so an update still due opens again.
					await c.query("select pg_advisory_xact_lock(hashtext($1))", [`library-update:${u.business}:${u.item}`]);
					if ((await c.query("select from library_update u join task t on t.id = u.task where u.business = $1 and u.item = $2 and u.from_version = $3 and coalesce(u.to_version, '') = coalesce($4, '') and u.urgent = $5 and t.state in ('open', 'claimed', 'waiting')", [u.business, u.item, u.from, u.to, urgent])).rowCount) return null;
					const input = { business: u.business, item: u.item, from: u.from, ...(u.to ? { to: u.to } : {}), blocks_checkout: u.blocks_checkout };
					const t = await open({ type: UPDATE_TASK, entity, business: u.business, owner: gm, creator: null, input, deadline: due, priority: urgent ? "P1" : "P2" }, c);
					if (!t.ok) return t;
					await c.query("insert into library_update (business, item, from_version, to_version, task, due_at, urgent, blocks_checkout, opened_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [u.business, u.item, u.from, u.to, t.task, due, urgent, u.blocks_checkout, at]);
					await event(c, "library.update_opened", u.business, { ...input, task: t.task, due_at: due }, null);
					// One open task per instance and urgency: the new target supersedes the open task to an older one, from
					// whichever version the venture was on when it opened.
					const older = await c.query(
						`update task set state = 'cancelled' where state in ('open', 'claimed', 'waiting') and id in
						(select task from library_update where business = $1 and item = $2 and urgent = $3 and task <> $4) returning id`,
						[u.business, u.item, urgent, t.task],
					);
					for (const o of older.rows) {
						await c.query("update library_update set superseded_by = $2 where task = $1", [o.id, t.task]);
						await event(c, "task.cancelled", u.business, { task: o.id, task_type: UPDATE_TASK, reason: "superseded", by: t.task }, null);
					}
					return t;
				});
				if (r?.ok) opened.push({ ...u, task: r.task });
				else if (r) skipped.push({ business: u.business, item: u.item, reason: r.reason });
			}
			return { opened, skipped };
		},
		// Writes every item's card again; only a changed one commits. The items whose card the brain refused, with its reason.
		// control's daily library.updates passes the process's publisher, since a tool call's own transaction writes none.
		cards: async (at: Instant, brain = cfg.brain) => {
			const refused: { item: string; reason: string }[] = [];
			for (const r of (await pool.query("select id from library_item where entity = $1 order by id", [entity])).rows) {
				const w = await writeCard(r.id, at, brain);
				if (w) refused.push({ item: r.id, reason: w.reason });
			}
			return { refused };
		},
	};
}
export type Library = ReturnType<typeof library>;

// A business's newest instance of each legal item, with its version's status and files, which the launch gate reads:
// the offer digest covers each one's item, version and files (G-49), and a withdrawn one holds checkout (G-83).
export type LegalInstance = { item: string; version: string; status: string; files: { path: string; sha256: string }[] };
export async function legalInstances(q: Q, business: string): Promise<LegalInstance[]> {
	return (
		await q.query(
			`select n.item, n.version, v.status, v.files from (select distinct on (item) item, version from library_instance where business = $1 order by item, seq desc) n
			join library_version v on v.item = n.item and v.version = n.version join library_item i on i.id = n.item
			where i.kind = 'legal' order by n.item`,
			[business],
		)
	).rows;
}

// An infra version of the entity with its JSON template (L48), which control's change-plan submit and apply read for
// a resource that names it: its status, its item's business, its one file's SHA-256, its parameters and the template.
export type InfraVersion = { status: string; business: string | null; sha256: string; variables: string[]; template: Readonly<Record<string, unknown>> };
export async function infraVersion(q: Q, entity: string, item: string, version: string): Promise<InfraVersion | undefined> {
	return (
		await q.query(
			`select v.status, i.business, v.files -> 0 ->> 'sha256' as sha256, v.variables, v.template from library_version v join library_item i on i.id = v.item
			where v.item = $1 and v.version = $2 and i.entity = $3 and i.kind = 'infra' and v.template is not null`,
			[item, version, entity],
		)
	).rows[0];
}

// Of a business's legal instances, those on a withdrawn version, as `item@version`: each holds the offer's checkout and
// campaigns until the venture moves (G-83), which the launch gate reads as a blocker.
export const withdrawnLegal = (legal: readonly LegalInstance[]): string[] => legal.filter((x) => x.status === "withdrawn").map((x) => `${x.item}@${x.version}`);
