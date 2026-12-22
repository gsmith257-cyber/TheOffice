// The internal GitLab connector (build plan PR-12h, docs/spec/18-venture-infrastructure.md#the-internal-gitlab): the
// executor's calls to the company's own GitLab Community Edition over its REST API v4, with the automation token from
// its platform vault scope. Every request the executor builds passes `check` before its provider.called row, so the
// rules below hold whatever built the call:
//
//   visibility  a project is created private and nothing else. check() refuses a `visibility` key anywhere but a
//               private project's creation, and the manifest's one project edit, projects.update, may set only the
//               pipeline variables setting below (G-77).
//   tokens      the only token minted is a project access token on one venture's project, with the sandbox's scopes,
//               at most the Developer role, and an expiry. GitLab documents that such a token reaches no other project
//               and creates no other token. The manifest lists no group, personal or impersonation token route.
//   runners     a runner is a project runner, locked to its project, so GitLab never assigns it another project's job,
//               and the manifest lists no route that enables a runner on another project.
//   ventures    every project-scoped call names its project by its venture path, never by number, so check() ties it
//               to the action's business when there is one.
//   library     a tag or protected-tag call is held to the library group's rules at the end of this file (PR-13a).
//
// GitLab's documents, from its official source mirror (github.com/gitlabhq/gitlabhq, doc/), read 29 November 2026 as
// docs/spec/18 cites: user/project/settings/project_access_tokens.md (one project, no other tokens) and the REST API
// pages for projects, project access tokens, runners (POST /user/runners with runner_type project_type), jobs and the
// version endpoint. PR-12e's calls from the same mirror, read 12 December 2026: api/merge_requests.md (merge_commit_sha
// is null until merged, squash_commit_sha empty until merged, sha the source branch's head) with
// user/project/merge_requests/methods (a fast-forward merge creates no merge commit), api/repositories.md (compare with
// straight=true is `from..to`, and its commits list is always complete) and api/projects.md (PUT /projects/:id sets
// ci_pipeline_variables_minimum_override_role).
import { readFileSync } from "node:fs";
import type { Action } from "../../core/authority/action.ts";
import { type Manifest, parseManifest } from "../../core/connector/manifest.ts";
import type { BusinessId } from "../../core/ids.ts";
import { isFilePath, SEMVER, SLUG } from "../../core/library/library.ts";
import { type Adapter, type Call, Disallowed, type Effect, type Request } from "../../executor/connector.ts";

// An error answer from GitLab, with its HTTP status: the transport throws it, and the fake answers with it.
// code: GitLab's `error` when it gives one, such as `insufficient_scope` for a token it refuses.
export class GitLabError extends Error {
	readonly status: number;
	readonly code: string | null;
	constructor(status: number, message: string, code: string | null = null) {
		super(`gitlab: ${status} ${message}`);
		this.status = status;
		this.code = code;
	}
}

export const PROVIDER = "gitlab";
export const MANIFEST: Record<string, unknown> = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
export const HOST = "gitlab.office.internal";

// Each venture's project lives in this group, at its business id in lower case: `ventures/biz_01j...`.
export const VENTURES_GROUP = "ventures";
const VENTURE_PATH = /^ventures\/(biz_[0-9a-hjkmnp-tv-z]{26})$/;
export const projectPath = (business: BusinessId): string => `${VENTURES_GROUP}/${business.toLowerCase()}`;
export const businessOf = (path: string): BusinessId | null => {
	const m = VENTURE_PATH.exec(path);
	return m ? (m[1]!.toUpperCase().replace(/^BIZ_/, "biz_") as BusinessId) : null;
};

// A developer, designer or QA sandbox's token: clone, push, and the API within its project. No registry, runner or
// admin scope. GitLab's access levels: 10 Guest, 20 Reporter, 30 Developer, 40 Maintainer, 50 Owner.
export const SANDBOX_SCOPES = ["api", "read_api", "read_repository", "write_repository"] as const;
export const DEVELOPER = 30;
// The longest a sandbox token lives. The spec asks for an expiry and sets no length; a sandbox session is shorter, and
// the executor mints a new token for the next one.
export const SANDBOX_TOKEN_DAYS = 7;

const DAY_MS = 86_400_000;
const keys = (body: Request["body"]) => Object.keys(body ?? {});
const only = (body: Request["body"], allowed: readonly string[], what: string) => {
	const extra = keys(body).filter((k) => !allowed.includes(k));
	if (extra.length) throw new Disallowed(`${PROVIDER}: ${what} sets ${extra.join(", ")}`);
};

// The calls the executor sends. Each names a venture's project by its path.
export const calls = {
	createProject: (business: BusinessId, namespace: number): Call => ({
		operation: "projects.create",
		params: {},
		query: {},
		body: { name: business.toLowerCase(), path: business.toLowerCase(), namespace_id: namespace, visibility: "private", initialize_with_readme: true },
		key: projectPath(business),
	}),
	project: (business: BusinessId): Call => ({ operation: "projects.get", params: { project: projectPath(business) }, query: {}, body: null, key: null }),
	archive: (business: BusinessId): Call => ({ operation: "projects.archive", params: { project: projectPath(business) }, query: {}, body: null, key: projectPath(business) }),
	sandboxToken: (business: BusinessId, name: string, expiresOn: string): Call => ({
		operation: "tokens.create",
		params: { project: projectPath(business) },
		query: {},
		body: { name, scopes: [...SANDBOX_SCOPES], access_level: DEVELOPER, expires_at: expiresOn },
		key: name,
	}),
	tokens: (business: BusinessId): Call => ({ operation: "tokens.list", params: { project: projectPath(business) }, query: {}, body: null, key: null }),
	revokeToken: (business: BusinessId, token: number): Call => ({ operation: "tokens.revoke", params: { project: projectPath(business), token: String(token) }, query: {}, body: null, key: null }),
	projectRunner: (projectId: number, description: string): Call => ({
		operation: "runners.create",
		params: {},
		query: {},
		body: { runner_type: "project_type", project_id: projectId, description, locked: true, run_untagged: true },
		key: description,
	}),
	// The runners a venture's project lists, and the removal of one by its id (L56).
	projectRunners: (business: BusinessId): Call => ({ operation: "runners.list", params: { project: projectPath(business) }, query: {}, body: null, key: null }),
	deleteRunner: (runner: number): Call => ({ operation: "runners.delete", params: { runner: String(runner) }, query: {}, body: null, key: null }),
	jobs: (business: BusinessId, scope: "pending" | "running"): Call => ({ operation: "jobs.list", params: { project: projectPath(business) }, query: { scope }, body: null, key: null }),
	version: (): Call => ({ operation: "version.get", params: {}, query: {}, body: null, key: null }),
	pipelineVariables: (business: BusinessId): Call => ({ operation: "projects.update", params: { project: projectPath(business) }, query: {}, body: { ...NO_PIPELINE_VARIABLES }, key: `${projectPath(business)}:pipeline-variables` }),
};

// The project a request names, decoded from its path, or null for a request that names none.
function projectOf(r: Request): string | null {
	const m = /^\/api\/v4\/projects\/([^/]+)(\/|$)/.exec(r.path);
	return m ? decodeURIComponent(m[1]!) : null;
}

export type CheckConfig = { now: () => number };

// G-77 and the token and runner rules above, on a request as built. It throws Disallowed, and the executor then sends
// nothing and records no provider.called row.
// `ref` is the vault reference of the credential the request carries, when its sender names one.
export function check(r: Request, action: Action | null, cfg: CheckConfig = { now: Date.now }, ref: string | null = null): void {
	const tagRoute = TAG_ROUTE.exec(r.path);
	if (tagRoute) return checkLibrary(r, tagRoute[1]!, tagRoute[2], ref);
	const project = projectOf(r);
	if (project?.startsWith(`${LIBRARY_GROUP}/`) && READ_ROUTE.test(r.path)) return checkLibraryRead(r, ref);
	if (project !== null) {
		const business = businessOf(project);
		if (!business) throw new Disallowed(`${PROVIDER}: ${project} is not a venture's project path`);
		if (action && action.business !== business) throw new Disallowed(`${PROVIDER}: ${project} is not the project of ${action.business}`);
	}
	const b = (r.body ?? {}) as Record<string, unknown>;
	const create = r.method === "POST" && r.path === "/api/v4/projects";
	if (!create && "visibility" in b) throw new Disallowed(`${PROVIDER}: only a project's creation names its visibility, and only as private`);
	if (create) {
		only(r.body, ["name", "path", "namespace_id", "visibility", "initialize_with_readme", "default_branch", "description"], "a new project");
		if (b.visibility !== "private") throw new Disallowed(`${PROVIDER}: a project is created private, not ${JSON.stringify(b.visibility ?? "by the instance's default")}`);
		if (typeof b.path !== "string" || !businessOf(`${VENTURES_GROUP}/${b.path}`)) throw new Disallowed(`${PROVIDER}: a new project's path is its venture's business id`);
		if (action && businessOf(`${VENTURES_GROUP}/${b.path}`) !== action.business) throw new Disallowed(`${PROVIDER}: the new project is not ${action.business}'s`);
	}
	if (r.method === "POST" && /^\/api\/v4\/projects\/[^/]+\/access_tokens$/.test(r.path)) {
		only(r.body, ["name", "scopes", "access_level", "expires_at"], "a project access token");
		const scopes = b.scopes;
		if (!Array.isArray(scopes) || !scopes.length || !scopes.every((s) => (SANDBOX_SCOPES as readonly unknown[]).includes(s))) throw new Disallowed(`${PROVIDER}: a sandbox token's scopes are within ${SANDBOX_SCOPES.join(", ")}`);
		if (!Number.isSafeInteger(b.access_level) || (b.access_level as number) > DEVELOPER || (b.access_level as number) < 10) throw new Disallowed(`${PROVIDER}: a sandbox token's role is at most Developer`);
		const expires = typeof b.expires_at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.expires_at) ? Date.parse(`${b.expires_at}T00:00:00Z`) : Number.NaN;
		if (!(expires > cfg.now() && expires <= cfg.now() + SANDBOX_TOKEN_DAYS * DAY_MS)) throw new Disallowed(`${PROVIDER}: a sandbox token expires within ${SANDBOX_TOKEN_DAYS} days`);
	}
	if (r.method === "POST" && r.path === "/api/v4/user/runners") {
		only(r.body, ["runner_type", "project_id", "description", "locked", "run_untagged", "tag_list"], "a runner");
		if (b.runner_type !== "project_type" || !Number.isSafeInteger(b.project_id) || b.locked !== true) throw new Disallowed(`${PROVIDER}: a runner is a project runner locked to its one project`);
	}
	// L147: checkRetire passes the archive of a closed venture's project, and nothing else sends one.
	if (r.method === "POST" && ARCHIVES.test(r.path)) throw new Disallowed(`${PROVIDER}: a project is archived only as its venture's teardown reaches it`);
	// L56: GitLab names a runner to delete by its id alone, so no path ties it to a business. Only a gitlab.create_project
	// run deletes one: the office's runner from its own business's project's runner list, before it registers the runner
	// the keeper lacks. checkRetire passes a closed venture's.
	if (r.method === "DELETE" && r.path.startsWith("/api/v4/runners/")) {
		if (action?.kind !== "gitlab.create_project" || !RUNNER.test(r.path)) throw new Disallowed(`${PROVIDER}: a runner is deleted only by its business's gitlab.create_project, by its id`);
	}
	// PR-12e: the executor's only commit installs the CI template on the default branch, and its only variables are the
	// license check's inputs, which a Developer token cannot read or change.
	if (r.method === "POST" && /^\/api\/v4\/projects\/[^/]+\/repository\/commits$/.test(r.path)) {
		only(r.body, ["branch", "commit_message", "actions"], "a commit");
		const acts = b.actions as { action?: unknown; file_path?: unknown; content?: unknown }[] | undefined;
		const ok = b.branch === "main" && Array.isArray(acts) && acts.length === 1 && ["create", "update"].includes(String(acts[0]!.action)) && acts[0]!.file_path === CI_FILE && typeof acts[0]!.content === "string";
		if (!ok) throw new Disallowed(`${PROVIDER}: the executor commits only ${CI_FILE} to main`);
	}
	// PR-12e: the one project edit lets no one run a pipeline with variables, which would override the license check's
	// inputs. It sets exactly that, and nothing else of the project.
	if (r.method === "PUT" && /^\/api\/v4\/projects\/[^/]+$/.test(r.path)) {
		only(r.body, Object.keys(NO_PIPELINE_VARIABLES), "a project edit");
		if (Object.entries(NO_PIPELINE_VARIABLES).some(([k, v]) => b[k] !== v)) throw new Disallowed(`${PROVIDER}: a project edit sets only ${JSON.stringify(NO_PIPELINE_VARIABLES)}`);
	}
	// L140: a merge names the head commit QA reviewed, and GitLab refuses it with 409 once the branch has another head
	// (doc/api/merge_requests.md, read 22 December 2026). It sets nothing else, such as a merge when checks pass later.
	if (r.method === "PUT" && /^\/api\/v4\/projects\/[^/]+\/merge_requests\/\d+\/merge$/.test(r.path)) {
		only(r.body, ["sha"], "a merge");
		if (typeof b.sha !== "string" || !COMMIT.test(b.sha)) throw new Disallowed(`${PROVIDER}: a merge names the commit that was reviewed, not ${JSON.stringify(b.sha ?? null)}`);
	}
	// L141: an image is built from exactly the commit whose CI was read, never from a branch's name.
	if (ARCHIVE_ROUTE.test(r.path) && !COMMIT.test(r.query.sha ?? "")) throw new Disallowed(`${PROVIDER}: an archive names a commit id, not ${JSON.stringify(r.query.sha ?? null)}`);
	// A license input is created, or updated in place once it exists (L56), and never deleted, so no pipeline finds it
	// missing.
	const variable = /^\/api\/v4\/projects\/[^/]+\/variables(?:\/([^/]+))?$/.exec(r.path);
	if (variable && r.method !== "GET") {
		if (r.method !== "POST" && r.method !== "PUT") throw new Disallowed(`${PROVIDER}: the executor never deletes a CI variable`);
		only(r.body, r.method === "POST" ? ["key", "value", "protected", "masked"] : ["value", "protected", "masked"], "a CI variable");
		const key = r.method === "POST" ? b.key : decodeURIComponent(variable[1] ?? "");
		if (!(CI_VARIABLES as readonly unknown[]).includes(key) || typeof b.value !== "string") throw new Disallowed(`${PROVIDER}: the executor sets only ${CI_VARIABLES.join(" and ")}`);
	}
}

const ARCHIVES = /^\/api\/v4\/projects\/[^/]+\/archive$/;
const RUNNER = /^\/api\/v4\/runners\/\d+$/;
// L147: the requests that retire one closed venture's project, and no other: its read, its runner list, the removal of a
// runner by its id, which the archiver takes from that list, and its archive, which names nothing in a body.
export function checkRetire(r: Request, business: BusinessId): void {
	const own = projectOf(r) === projectPath(business);
	if (own && r.method === "GET" && /^\/api\/v4\/projects\/[^/]+(?:\/runners)?$/.test(r.path)) return;
	if (r.method === "DELETE" && RUNNER.test(r.path)) return;
	if (own && r.method === "POST" && ARCHIVES.test(r.path) && r.body === null) return;
	throw new Disallowed(`${PROVIDER}: a venture's teardown reads its own project and runners, removes its runner and archives the project, not ${r.method} ${r.path}`);
}

// A commit's files as one tar, which the transport answers as bytes, and the most of it an image build takes.
export const ARCHIVE_ROUTE = /\/repository\/archive\.tar$/;
export const ARCHIVE_LIMIT = 64 * 1024 * 1024;
export class ArchiveTooLarge extends Error {}

// The CI template's file and the license check's inputs (packages/executor/deploy/ci.ts).
export const CI_FILE = ".gitlab-ci.yml";
export const CI_VARIABLES = ["OFFICE_LICENSES_ALLOWED", "OFFICE_LICENSE_EXCEPTIONS"] as const;
// The project setting installCi sets first: no one may run a pipeline with pipeline variables, which take precedence
// over project variables (doc/ci/variables, api/projects.md, read 12 December 2026). GitLab 17.1 to 17.7 apply the
// role only with restrict_user_defined_variables on, and later versions keep the two consistent, so both are sent.
export const NO_PIPELINE_VARIABLES = { ci_pipeline_variables_minimum_override_role: "no_one_allowed", restrict_user_defined_variables: true } as const;

// The adapter the executor loads. No action kind maps to a GitLab write yet: build plan PR-12e adds the repository and
// sandbox actions, and until then the executor's write path refuses every action, and its `call` refuses every GitLab
// write, since the adapter lists none it may send without a capability.
export function gitlab(cfg: CheckConfig & { manifest?: Record<string, unknown> } = { now: Date.now }): Adapter & { readonly parsed: Manifest } {
	const raw = { ...MANIFEST, ...cfg.manifest };
	const parsed = parseManifest(raw);
	if (!parsed.ok) throw new Error(`gitlab manifest: ${parsed.errors.join("; ")}`);
	return {
		manifest: raw,
		parsed: parsed.value,
		write(a: Action): Call {
			throw new Disallowed(`${PROVIDER}: no ${a.kind} goes through the internal GitLab`);
		},
		// A write's key is the project path it creates or changes, which a project lookup finds.
		lookup: (key: string): Call => ({ operation: "projects.get", params: { project: key }, query: {}, body: null, key: null }),
		read(call: Call, answer: unknown): Effect | null {
			const id = (answer as { id?: unknown } | null)?.id;
			return call.operation === "projects.get" || call.operation === "projects.create" ? (Number.isSafeInteger(id) ? { provider_ref: String(id), amount_cents: 0 } : null) : null;
		},
		check: (r: Request, action: Action | null, ref?: string | null) => check(r, action, cfg, ref ?? null),
	};
}

// The company library's tags (build plan PR-13a, docs/spec/19-company-library.md#design-and-code). A design or code
// item is a project of the `library` group at its slug, and each of its versions is a tag `v<version>` on one commit.
// The executor sends these calls with the library group's own token, platform/gitlab-library-token, which reaches no
// venture's project, as the ventures group's token reaches no library project. Every tag or protected-tag request
// passes checkLibrary, so the executor never moves or deletes a published tag:
//   - its project is `library/<slug>`, never a venture's;
//   - nothing is deleted: the manifest lists no tag or protected-tag DELETE, and a DELETE is refused here as well;
//   - a tag is `v<semver>` and made from a commit id, never a branch, so it names exactly the commit that was reviewed;
//   - a tag is protected by its exact name with create_access_level 0, so nobody may create it again, move it or
//     delete it. A Maintainer may still unprotect it in GitLab, and the manifest lists no such route.
// GitLab's documents, read 12 December 2026 from its source mirror: doc/user/project/protected_tags.md (protection
// prevents update or deletion; deleting a protected tag needs the Maintainer role and a place in its Allowed to create
// list, and only through the UI or API) and doc/api/protected_tags.md (create_access_level 0 is No access).
export const LIBRARY_GROUP = "library";
// The library group's own token, the only credential a library call may carry: check() refuses any other.
export const LIBRARY_SECRET = "platform/gitlab-library-token";
export const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// A tag or protected-tag route, with the tag it names, if any. A deeper path names a tag with a slash, which no tag has.
const TAG_ROUTE = /^\/api\/v4\/projects\/[^/]+\/(repository\/tags|protected_tags)(?:\/(.*))?$/;
export const libraryPath = (slug: string): string => `${LIBRARY_GROUP}/${slug}`;
export const tagOf = (version: string): string => `v${version}`;
// The library's own rules for a slug, a version and a file's path in an item's tree (packages/core/library). A sandbox
// input (packages/runner/sandbox) is held to the same rules.
export const isLibraryProject = (p: string | null): boolean => p !== null && p.startsWith(`${LIBRARY_GROUP}/`) && SLUG.test(p.slice(LIBRARY_GROUP.length + 1));
export const isTag = (t: unknown): t is string => typeof t === "string" && t.startsWith("v") && SEMVER.test(t.slice(1));

export const libraryCalls = {
	tag: (slug: string, tag: string): Call => ({ operation: "library.tags.get", params: { project: libraryPath(slug), tag }, query: {}, body: null, key: null }),
	createTag: (slug: string, tag: string, commit: string): Call => ({ operation: "library.tags.create", params: { project: libraryPath(slug) }, query: {}, body: { tag_name: tag, ref: commit }, key: `${libraryPath(slug)}@${tag}` }),
	protectTag: (slug: string, tag: string): Call => ({ operation: "library.protected_tags.create", params: { project: libraryPath(slug) }, query: {}, body: { name: tag, create_access_level: 0 }, key: `${libraryPath(slug)}@${tag}` }),
	protectedTag: (slug: string, tag: string): Call => ({ operation: "library.protected_tags.get", params: { project: libraryPath(slug), tag }, query: {}, body: null, key: null }),
	// A version's tree and files, read at the tag's commit id for a sandbox's input (docs/spec/16#development).
	tree: (slug: string, commit: string, page: number): Call => ({ operation: "library.tree", params: { project: libraryPath(slug) }, query: { ref: commit, page: String(page) }, body: null, key: null }),
	file: (slug: string, commit: string, path: string): Call => ({ operation: "library.files.raw", params: { project: libraryPath(slug), file: path }, query: { ref: commit }, body: null, key: null }),
};

// A library project's tree or one of its files, read only at a commit id, so a read names exactly the reviewed commit
// and never a branch or a tag that could point elsewhere by then.
const READ_ROUTE = /^\/api\/v4\/projects\/[^/]+\/repository\/(?:tree|files\/([^/]+)\/raw)$/;
// A path segment decoded once. A malformed one reads as "%", which no file path holds.
const decodedOnce = (s: string): string => {
	try {
		return decodeURIComponent(s);
	} catch {
		return "%";
	}
};
function checkLibraryRead(r: Request, ref: string | null): void {
	if (!isLibraryProject(projectOf(r)) || r.method !== "GET") throw new Disallowed(`${PROVIDER}: a library item's tree and files are only read, in the ${LIBRARY_GROUP} group`);
	if (ref !== LIBRARY_SECRET) throw new Disallowed(`${PROVIDER}: a library call carries ${LIBRARY_SECRET}, not ${ref ?? "a credential its sender does not name"}`);
	if (!COMMIT.test(r.query.ref ?? "")) throw new Disallowed(`${PROVIDER}: a library read names a commit id, not ${JSON.stringify(r.query.ref ?? null)}`);
	const file = READ_ROUTE.exec(r.path)![1];
	if (file !== undefined && !isFilePath(decodedOnce(file))) throw new Disallowed(`${PROVIDER}: a library file's path is relative and stays in its item's tree, not ${JSON.stringify(file)}`);
}

function checkLibrary(r: Request, route: string, tag: string | undefined, ref: string | null): void {
	const project = projectOf(r);
	if (!isLibraryProject(project)) throw new Disallowed(`${PROVIDER}: tags are written only in the ${LIBRARY_GROUP} group, not in ${project}`);
	if (r.method !== "GET" && r.method !== "POST") throw new Disallowed(`${PROVIDER}: a published library tag and its protection are never deleted or changed`);
	if (ref !== LIBRARY_SECRET) throw new Disallowed(`${PROVIDER}: a library call carries ${LIBRARY_SECRET}, not ${ref ?? "a credential its sender does not name"}`);
	if (tag !== undefined && (r.method !== "GET" || !isTag(decodeURIComponent(tag)))) throw new Disallowed(`${PROVIDER}: a library tag is v<semver>`);
	if (r.method === "GET") return;
	const b = (r.body ?? {}) as Record<string, unknown>;
	if (route === "repository/tags") {
		only(r.body, ["tag_name", "ref"], "a library tag");
		if (!isTag(b.tag_name)) throw new Disallowed(`${PROVIDER}: a library tag is v<semver>, not ${JSON.stringify(b.tag_name)}`);
		if (typeof b.ref !== "string" || !COMMIT.test(b.ref)) throw new Disallowed(`${PROVIDER}: a library tag is made from a commit id, not ${JSON.stringify(b.ref)}`);
	} else {
		only(r.body, ["name", "create_access_level"], "a protected tag");
		if (!isTag(b.name)) throw new Disallowed(`${PROVIDER}: a protected library tag names one v<semver> tag, not ${JSON.stringify(b.name)}`);
		if (b.create_access_level !== 0) throw new Disallowed(`${PROVIDER}: a library tag is protected with create_access_level 0, so nobody may create, move or delete it`);
	}
}
