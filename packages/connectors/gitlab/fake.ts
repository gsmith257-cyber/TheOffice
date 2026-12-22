// A fake GitLab instance, answering as the REST API v4 pages gitlab.ts names, with the access rules the connector's
// rules lean on: a group access token reaches every project of its group; a project access token reaches only its
// project, and a public project is readable by any token; a project runner gets only the jobs of the projects it is
// assigned to. It keeps projects, tokens, runners, branches, merge requests, pipelines and jobs. `reachable` says
// whether the VM answers at all: while it says no, every request is lost (NoResponse), as from a deallocated VM.
import { createHash, randomBytes } from "node:crypto";
import { NoResponse, type Request, type Transport } from "../../executor/connector.ts";
import { pack } from "../../core/tar.ts";
import { GitLabError } from "./gitlab.ts";

export { GitLabError };

type Token = { id: number; name: string; value: string; group: number | null; project: number | null; scopes: string[]; access_level: number; expires_at: string | null; revoked: boolean };
// PR-12e: each project also keeps its commits by sha (a digest of the tree, here) and its CI variables, a pipeline
// names its commit, and a pipeline has one job per top-level job of its .gitlab-ci.yml, each handed the commit's files
// and the project's variables when a runner takes it. A commit's parent is the head of its branch when it was made, or
// of main for a new branch, so a merge request's merge commit can be compared with a release's commit.
// A commit git made, as a push names it, keeps git's id (`ids`, by the digest of its tree).
type Project = { ids?: Map<string, string>; id: number; path: string; namespace: number; visibility: string; archived: boolean; branches: Map<string, Record<string, string>>; commits?: Map<string, Record<string, string>>; parents?: Map<string, string>; variables?: Map<string, string>; pipelineVariables?: string; restrictVariables?: boolean };
type Runner = { id: number; token: string; projects: number[]; locked: boolean; description: string };
// A library project's git history (build plan PR-13a): its commits by id, each branch's head, its tags, and its tag
// protections by exact name, each with its create_access_level.
type Repo = { commits: Map<string, Record<string, string>>; heads: Map<string, string>; tags: Map<string, string>; protectedTags: Map<string, number> };
type Job = { id: number; project: number; pipeline: number; status: "pending" | "running" | "success" | "failed"; runner: number | null; script: string; name?: string };
type Pipeline = { id: number; project: number; ref: string; status: string; jobs: number[]; sha?: string };
// A tree's commit id: the same files give the same sha, as a fast-forward merge keeps the source branch's commit.
export const shaOf = (files: Readonly<Record<string, string>>): string => createHash("sha1").update(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)))).digest("hex");
const RESERVED = new Set(["stages", "variables", "default", "workflow", "include", "image", "services", "before_script", "after_script", "cache"]);
// The top-level job names of a .gitlab-ci.yml; a file with none is one job.
const jobNames = (ci: string): string[] => [...ci.matchAll(/^([A-Za-z][\w:.-]*):\s*$/gm)].map((m) => m[1]!).filter((n) => !RESERVED.has(n));
type MergeRequest = { iid: number; project: number; source_branch: string; target_branch: string; title: string; state: string; pipeline: number | null; base: string; sha?: string; merged_at?: string; conflict?: boolean };
// A Map in the saved text, under a key no project file or branch is named.
const MAP = "$fake-gitlab-map";
const saveMaps = (_k: string, v: unknown): unknown => (v instanceof Map ? { [MAP]: [...v] } : v);
const loadMaps = (_k: string, v: unknown): unknown => (v !== null && typeof v === "object" && MAP in v ? new Map((v as Record<string, [unknown, unknown][]>)[MAP]) : v);

export class FakeGitLab implements Transport {
	readonly version: string;
	readonly group = { id: 7, path: "ventures" };
	readonly projects = new Map<number, Project>();
	readonly tokens: Token[] = [];
	readonly runners: Runner[] = [];
	readonly jobs: Job[] = [];
	readonly pipelines: Pipeline[] = [];
	readonly mergeRequests: MergeRequest[] = [];
	readonly received: Request[] = [];
	reachable: () => boolean = () => true;
	// The clock a merge request's merged_at reads.
	now: () => number = () => Date.now();
	private next = 100;
	// The library group, its projects' git histories, and, when given, its own group access token (Maintainer, api).
	readonly library = { id: 8, path: "library" };
	readonly repos = new Map<number, Repo>();

	constructor(o: { automationToken: string; version?: string; libraryToken?: string }) {
		this.version = o.version ?? "17.5.2";
		this.tokens.push({ id: this.next++, name: "automation", value: o.automationToken, group: this.group.id, project: null, scopes: ["api", "create_runner"], access_level: 50, expires_at: null, revoked: false });
		if (o.libraryToken) this.tokens.push({ id: this.next++, name: "library", value: o.libraryToken, group: this.library.id, project: null, scopes: ["api"], access_level: 40, expires_at: null, revoked: false });
	}
	private groupPath = (namespace: number) => (namespace === this.library.id ? this.library.path : this.group.path);

	// A real GitLab keeps its projects, tokens, runners, merge requests, pipelines and jobs when the executor that calls it
	// restarts (L40), so a process that holds this fake saves it before it stops and loads it when it starts again.
	save(): string {
		return JSON.stringify({ next: this.next, projects: this.projects, repos: this.repos, tokens: this.tokens, runners: this.runners, jobs: this.jobs, pipelines: this.pipelines, mergeRequests: this.mergeRequests }, saveMaps);
	}
	load(saved: string): this {
		const s = JSON.parse(saved, loadMaps) as Pick<FakeGitLab, "projects" | "repos" | "tokens" | "runners" | "jobs" | "pipelines" | "mergeRequests"> & { next: number };
		this.next = s.next;
		for (const [mine, theirs] of [
			[this.projects, s.projects],
			[this.repos, s.repos],
		] as [Map<number, unknown>, Map<number, unknown>][]) {
			mine.clear();
			for (const [k, v] of theirs) mine.set(k, v);
		}
		for (const [mine, theirs] of [
			[this.tokens, s.tokens],
			[this.runners, s.runners],
			[this.jobs, s.jobs],
			[this.pipelines, s.pipelines],
			[this.mergeRequests, s.mergeRequests],
		] as [unknown[], unknown[]][])
			mine.splice(0, mine.length, ...theirs);
		return this;
	}

	// The executor's transport: its automation token is the request's credential.
	async send(r: Request): Promise<unknown> {
		this.received.push(r);
		return this.api(r.credential, r.method, r.path, r.query, r.body);
	}

	private token(value: string): Token {
		const t = this.tokens.find((x) => x.value === value && !x.revoked);
		if (!t) throw new GitLabError(401, "unauthorized");
		return t;
	}
	private project(ref: string): Project | undefined {
		const decoded = decodeURIComponent(ref);
		return /^\d+$/.test(decoded) ? this.projects.get(Number(decoded)) : [...this.projects.values()].find((p) => `${this.groupPath(p.namespace)}/${p.path}` === decoded);
	}
	// What a token may do in a project: a member's role, or a Guest's read of a public project.
	private role(t: Token, p: Project): number {
		if (t.group === p.namespace) return t.access_level;
		if (t.project === p.id) return t.access_level;
		return p.visibility === "public" ? 10 : 0;
	}
	private visible(t: Token, ref: string, scope: "read_api" | "api" | "read_repository" | "write_repository", level = 10): Project {
		const p = this.project(ref);
		// GitLab answers 404 for a project the token cannot see, so a token cannot tell it exists.
		if (!p || this.role(t, p) < Math.max(level, 1)) throw new GitLabError(404, "404 Project Not Found");
		const ok = t.scopes.includes(scope) || (scope === "read_api" && t.scopes.includes("api")) || (scope === "read_repository" && t.scopes.includes("write_repository"));
		if (!ok) throw new GitLabError(403, `insufficient_scope ${scope}`);
		return p;
	}
	// GitLab Self-Managed's default role for pipeline variables is maintainer.
	private json = (p: Project) => ({ id: p.id, path: p.path, path_with_namespace: `${this.groupPath(p.namespace)}/${p.path}`, namespace: { id: p.namespace }, visibility: p.visibility, archived: p.archived, ci_pipeline_variables_minimum_override_role: p.pipelineVariables ?? "maintainer", restrict_user_defined_variables: p.restrictVariables ?? false });

	// The REST API, for any client: the executor, a sandbox with its project access token, or a runner.
	async api(credential: string, method: string, path: string, query: Readonly<Record<string, string>> = {}, body: Readonly<Record<string, unknown>> | null = null): Promise<unknown> {
		if (!this.reachable()) throw new NoResponse("gitlab: the VM does not answer");
		const b = (body ?? {}) as Record<string, any>;
		if (method === "POST" && path === "/api/v4/jobs/request") return this.requestJob(String(b.token));
		const jobUpdate = /^\/api\/v4\/jobs\/(\d+)$/.exec(path);
		if (method === "PUT" && jobUpdate) return this.finishJob(Number(jobUpdate[1]), String(b.token), String(b.state));
		const t = this.token(credential);
		if (method === "GET" && path === "/api/v4/version") return { version: this.version, revision: "fake" };
		if (method === "POST" && path === "/api/v4/projects") {
			if (t.group !== Number(b.namespace_id) || t.access_level < 40) throw new GitLabError(403, "forbidden");
			if ([...this.projects.values()].some((p) => p.path === b.path)) throw new GitLabError(400, "path has already been taken");
			const p: Project = { id: this.next++, path: String(b.path), namespace: t.group, visibility: b.visibility ?? "private", archived: false, branches: new Map([["main", { "README.md": "# project\n" }]]) };
			p.commits = new Map([[shaOf(p.branches.get("main")!), p.branches.get("main")!]]);
			p.variables = new Map();
			this.projects.set(p.id, p);
			return this.json(p);
		}
		if (method === "POST" && path === "/api/v4/user/runners") {
			const p = this.visible(t, String(b.project_id), "api", 40);
			if (!t.scopes.includes("create_runner")) throw new GitLabError(403, "insufficient_scope create_runner");
			const r: Runner = { id: this.next++, token: `glrt-${randomBytes(12).toString("hex")}`, projects: [p.id], locked: b.locked === true, description: String(b.description ?? "") };
			this.runners.push(r);
			return { id: r.id, token: r.token };
		}
		// Deleting a project runner needs the Maintainer role on each project it is assigned to.
		const runner = /^\/api\/v4\/runners\/(\d+)$/.exec(path);
		if (method === "DELETE" && runner) {
			const i = this.runners.findIndex((x) => x.id === Number(runner[1]));
			if (i < 0) throw new GitLabError(404, "404 Not Found");
			for (const p of this.runners[i]!.projects) this.visible(t, String(p), "api", 40);
			this.runners.splice(i, 1);
			return {};
		}
		const groupTokens = /^\/api\/v4\/groups\/([^/]+)\/access_tokens$/.exec(path);
		if (method === "POST" && groupTokens) {
			if (t.group !== this.group.id || t.access_level < 50) throw new GitLabError(403, "forbidden");
			return this.mint(b, this.group.id, null);
		}
		const m = /^\/api\/v4\/projects\/([^/]+)(\/.*)?$/.exec(path);
		if (!m) throw new GitLabError(404, "404 Not Found");
		const ref = m[1]!;
		const rest = m[2] ?? "";
		if (method === "GET" && rest === "") return this.json(this.visible(t, ref, "read_api"));
		if (method === "PUT" && rest === "") {
			const p = this.visible(t, ref, "api", 40);
			if (typeof b.visibility === "string") p.visibility = b.visibility;
			// PR-12e: who may run a pipeline with variables. A Maintainer sets it, and once it is owner or no_one_allowed
			// only an Owner changes it (doc/ci/variables, read 12 December 2026).
			if (typeof b.ci_pipeline_variables_minimum_override_role === "string") {
				if (["owner", "no_one_allowed"].includes(p.pipelineVariables ?? "maintainer") && this.role(t, p) < 50) throw new GitLabError(403, "403 Forbidden");
				p.pipelineVariables = b.ci_pipeline_variables_minimum_override_role;
			}
			// The role takes effect only while restrict_user_defined_variables is on (doc/api/projects.md at 17.5).
			if (typeof b.restrict_user_defined_variables === "boolean") p.restrictVariables = b.restrict_user_defined_variables;
			return this.json(p);
		}
		if (method === "POST" && rest === "/archive") {
			// An administrator's or the project's Owner's act (doc/api/projects.md).
			const p = this.visible(t, ref, "api", 50);
			p.archived = true;
			return this.json(p);
		}
		if (method === "POST" && rest === "/access_tokens") return this.mint(b, null, this.visible(t, ref, "api", 40).id);
		if (method === "GET" && rest === "/access_tokens") {
			const p = this.visible(t, ref, "read_api", 40);
			return this.tokens.filter((x) => x.project === p.id).map((x) => ({ id: x.id, name: x.name, scopes: x.scopes, access_level: x.access_level, expires_at: x.expires_at, revoked: x.revoked }));
		}
		const revoke = /^\/access_tokens\/(\d+)$/.exec(rest);
		if (method === "DELETE" && revoke) {
			const p = this.visible(t, ref, "api", 40);
			const x = this.tokens.find((y) => y.id === Number(revoke[1]) && y.project === p.id);
			if (!x) throw new GitLabError(404, "404 Not Found");
			x.revoked = true;
			return {};
		}
		if (method === "POST" && rest === "/runners") {
			const p = this.visible(t, ref, "api", 40);
			const r = this.runners.find((x) => x.id === Number(b.runner_id));
			if (!r) throw new GitLabError(404, "404 Not Found");
			if (r.locked) throw new GitLabError(403, "runner is locked");
			r.projects.push(p.id);
			return { id: r.id };
		}
		if (method === "GET" && rest === "/runners") {
			const p = this.visible(t, ref, "read_api", 40);
			return this.runners.filter((r) => r.projects.includes(p.id)).map((r) => ({ id: r.id, description: r.description, runner_type: "project_type", is_shared: false }));
		}
		if (method === "GET" && rest === "/jobs") {
			const p = this.visible(t, ref, "read_api", 20);
			return this.jobs.filter((j) => j.project === p.id && (!query.scope || j.status === query.scope)).map((j) => ({ id: j.id, status: j.status, pipeline: { id: j.pipeline, project_id: j.project } }));
		}
		if (method === "GET" && rest === "/pipelines") {
			const p = this.visible(t, ref, "read_api", 20);
			return this.pipelines.filter((x) => x.project === p.id).map((x) => ({ id: x.id, project_id: x.project, ref: x.ref, status: x.status }));
		}
		if (method === "GET" && rest === "/merge_requests") {
			const p = this.visible(t, ref, "read_api", 20);
			return this.mergeRequests.filter((x) => x.project === p.id && (!query.state || x.state === query.state)).map((x) => ({ iid: x.iid, project_id: x.project, source_branch: x.source_branch, title: x.title, state: x.state }));
		}
		if (method === "POST" && rest === "/merge_requests") {
			const p = this.visible(t, ref, "api", 30);
			const files = p.branches.get(String(b.source_branch));
			if (!files || !p.branches.has(String(b.target_branch))) throw new GitLabError(400, "branch not found");
			const mr: MergeRequest = { iid: this.mergeRequests.filter((x) => x.project === p.id).length + 1, project: p.id, source_branch: String(b.source_branch), target_branch: String(b.target_branch), title: String(b.title), state: "opened", pipeline: null, base: this.idOf(p, p.branches.get(String(b.target_branch))!) };
			// A merge request pipeline runs the source branch's .gitlab-ci.yml, one job per file here.
			const ci = files[".gitlab-ci.yml"];
			if (ci !== undefined) mr.pipeline = this.pipeline(p.id, mr.source_branch, ci, this.idOf(p, files));
			this.mergeRequests.push(mr);
			return { iid: mr.iid, project_id: p.id, state: mr.state, pipeline: mr.pipeline === null ? null : { id: mr.pipeline } };
		}
		const tags = /^\/(repository\/tags|protected_tags)(?:\/([^/]+))?$/.exec(rest);
		if (tags) return this.tagApi(t, ref, method, tags[1]!, tags[2] === undefined ? null : decodeURIComponent(tags[2]), b, query);
		const read = /^\/repository\/(?:tree|files\/([^/]+)\/raw)$/.exec(rest);
		if (read && method === "GET" && this.repos.has(this.project(ref)?.id ?? -1)) return this.libraryRead(t, ref, read[1], query);
		return this.delivery(t, method, ref, rest, query, b);
	}

	// A library project's tree and files at a commit (doc/api/repositories.md, doc/api/repository_files.md): the tree
	// lists each file as a blob, 20 a page unless `per_page` says otherwise (at most 100), and a file is its raw content.
	private libraryRead(t: Token, ref: string, file: string | undefined, query: Readonly<Record<string, string>>): unknown {
		const p = this.visible(t, ref, "read_api", 20);
		const files = this.repos.get(p.id)!.commits.get(String(query.ref));
		if (!files) throw new GitLabError(404, "404 Tree Not Found");
		if (file !== undefined) {
			const body = files[decodeURIComponent(file)];
			if (body === undefined) throw new GitLabError(404, "404 File Not Found");
			return body;
		}
		const per = Math.min(Number(query.per_page ?? 20), 100), page = Number(query.page ?? 1);
		return Object.keys(files).sort().slice((page - 1) * per, page * per).map((path) => ({ path, name: path.split("/").pop(), type: "blob" }));
	}

	// Tags and protected tags on a library project, as GitLab answers them (doc/api/tags.md, doc/api/protected_tags.md and
	// doc/user/project/protected_tags.md): an existing name is never created again; a protected tag is deleted only by a
	// Maintainer its create_access_level admits, so never under level 0; unprotecting one takes a Maintainer.
	// The protected-tag list is paginated, 20 a page unless `per_page` says otherwise (at most 100), and one protection
	// is read by its name.
	private tagApi(t: Token, ref: string, method: string, route: string, name: string | null, b: Record<string, any>, query: Readonly<Record<string, string>>): unknown {
		const p = this.visible(t, ref, method === "GET" ? "read_api" : "api", route === "protected_tags" ? 40 : method === "GET" ? 20 : 30);
		const repo = this.repos.get(p.id);
		if (!repo) throw new GitLabError(404, "404 Not Found");
		const role = this.role(t, p);
		const tagJson = (n: string) => ({ name: n, commit: { id: repo.tags.get(n) }, protected: repo.protectedTags.has(n) });
		if (route === "repository/tags") {
			if (method === "GET" && name !== null) {
				if (!repo.tags.has(name)) throw new GitLabError(404, "404 Tag Not Found");
				return tagJson(name);
			}
			if (method === "POST" && name === null) {
				const tag = String(b.tag_name);
				if (repo.tags.has(tag)) throw new GitLabError(400, `Tag ${tag} already exists`);
				const level = repo.protectedTags.get(tag);
				if (level !== undefined && (level === 0 || role < level)) throw new GitLabError(403, "You are not allowed to create this tag as it is protected.");
				const commit = repo.commits.has(String(b.ref)) ? String(b.ref) : repo.heads.get(String(b.ref));
				if (!commit) throw new GitLabError(400, "Target is invalid");
				repo.tags.set(tag, commit);
				return tagJson(tag);
			}
			if (method === "DELETE" && name !== null) {
				if (!repo.tags.has(name)) throw new GitLabError(404, "404 Tag Not Found");
				const level = repo.protectedTags.get(name);
				if (level !== undefined && (level === 0 || role < Math.max(level, 40))) throw new GitLabError(403, "You are not allowed to delete this protected tag.");
				repo.tags.delete(name);
				return null;
			}
		} else {
			const protection = (n: string) => ({ name: n, create_access_levels: [{ access_level: repo.protectedTags.get(n) }] });
			if (method === "GET" && name === null) {
				const per = Math.min(Number(query.per_page ?? 20), 100);
				return [...repo.protectedTags.keys()].slice((Number(query.page ?? 1) - 1) * per, Number(query.page ?? 1) * per).map(protection);
			}
			if (method === "GET" && name !== null) {
				if (!repo.protectedTags.has(name)) throw new GitLabError(404, "404 Not found");
				return protection(name);
			}
			if (method === "POST" && name === null) {
				const n = String(b.name);
				if (repo.protectedTags.has(n)) throw new GitLabError(409, `Protected tag '${n}' already exists`);
				repo.protectedTags.set(n, Number(b.create_access_level ?? 40));
				return protection(n);
			}
			if (method === "DELETE" && name !== null) {
				if (!repo.protectedTags.delete(name)) throw new GitLabError(404, "404 Not Found");
				return null;
			}
		}
		throw new GitLabError(404, "404 Not Found");
	}

	// A library project with its first commit on main, as the operator or a publishing sandbox makes it: the manifest lists
	// no call that creates one.
	libraryProject(slug: string, files: Record<string, string>): { id: number; commit: string } {
		const p: Project = { id: this.next++, path: slug, namespace: this.library.id, visibility: "private", archived: false, branches: new Map() };
		this.projects.set(p.id, p);
		this.repos.set(p.id, { commits: new Map(), heads: new Map(), tags: new Map(), protectedTags: new Map() });
		p.branches.set("main", { ...files });
		return { id: p.id, commit: this.libraryCommit(p, "main", files) };
	}
	private libraryCommit(p: Project, branch: string, files: Record<string, string>): string {
		const repo = this.repos.get(p.id)!;
		const id = createHash("sha1").update(`${p.id}:${repo.commits.size}:${JSON.stringify(files)}`).digest("hex");
		repo.commits.set(id, { ...files });
		repo.heads.set(branch, id);
		return id;
	}

	// `git push` of a tag, `<commit>:refs/tags/<tag>` or, with commit null, `--delete`. A protected tag is never moved
	// by a push, and is deleted only through the UI or API.
	pushTag(credential: string, path: string, tag: string, commit: string | null): void {
		if (!this.reachable()) throw new NoResponse("gitlab: the VM does not answer");
		const t = this.token(credential);
		const p = this.visible(t, path, "write_repository", 30);
		const repo = this.repos.get(p.id);
		if (!repo) throw new GitLabError(404, "404 Project Not Found");
		const level = repo.protectedTags.get(tag);
		if (level !== undefined && commit === null) throw new GitLabError(403, "You can only delete protected tags using the web interface.");
		if (level !== undefined && repo.tags.has(tag)) throw new GitLabError(403, "You are not allowed to change existing tags on this project.");
		if (level !== undefined && (level === 0 || this.role(t, p) < level)) throw new GitLabError(403, "You are not allowed to create this tag as it is protected.");
		if (commit === null) repo.tags.delete(tag);
		else if (repo.commits.has(commit)) repo.tags.set(tag, commit);
		else throw new GitLabError(400, "unknown commit");
	}

	// PR-12e's routes: commits, a file at a commit, a pipeline's jobs, CI variables (Maintainer and above, as GitLab
	// documents for project variables) and a fast-forward merge.
	private delivery(t: Token, method: string, ref: string, rest: string, query: Readonly<Record<string, string>>, b: Record<string, any>): unknown {
		if (method === "POST" && rest === "/repository/commits") {
			const p = this.visible(t, ref, "api", 30);
			const files = { ...(p.branches.get(String(b.branch)) ?? {}) };
			for (const a of b.actions ?? []) files[String(a.file_path)] = String(a.content);
			this.commit(p, String(b.branch), files);
			return { id: this.idOf(p, files) };
		}
		const commit = /^\/repository\/commits\/([0-9a-f]{40})$/.exec(rest);
		if (method === "GET" && commit) {
			const p = this.visible(t, ref, "read_api", 20);
			if (!p.commits?.has(commit[1]!)) throw new GitLabError(404, "404 Commit Not Found");
			const last = this.pipelines.filter((x) => x.project === p.id && x.sha === commit[1]).at(-1);
			return { id: commit[1], last_pipeline: last ? { id: last.id, sha: last.sha, ref: last.ref, status: last.status } : null };
		}
		// A branch and its head commit (api/branches.md), which is how the executor finds the default branch's head: the
		// commits route here, as the connector's shape has it, takes a commit id and never a branch name.
		const branch = /^\/repository\/branches\/([^/]+)$/.exec(rest);
		if (method === "GET" && branch) {
			const p = this.visible(t, ref, "read_api", 20);
			const files = p.branches.get(decodeURIComponent(branch[1]!));
			if (!files) throw new GitLabError(404, "404 Branch Not Found");
			return { name: decodeURIComponent(branch[1]!), commit: { id: this.idOf(p, files) } };
		}
		// A new project's default branch is protected (doc/api/groups.md, default_branch_protection 2).
		if (method === "GET" && rest === "/protected_branches/main") {
			this.visible(t, ref, "read_api", 40);
			const level = (n: number) => [{ id: 1, access_level: n, access_level_description: n === 40 ? "Maintainers" : "Developers + Maintainers" }];
			return { id: 1, name: "main", push_access_levels: level(40), merge_access_levels: level(this.mergers), allow_force_push: false, code_owner_approval_required: false };
		}
		const file = /^\/repository\/files\/([^/]+)\/raw$/.exec(rest);
		if (method === "GET" && file) {
			const p = this.visible(t, ref, "read_api", 20);
			const body = p.commits?.get(String(query.ref))?.[decodeURIComponent(file[1]!)];
			if (body === undefined) throw new GitLabError(404, "404 File Not Found");
			return body;
		}
		// A commit's archive (doc/api/repositories.md): a tar of its files, in one folder named for the project, the ref asked
		// for and the commit.
		if (method === "GET" && rest === "/repository/archive.tar") {
			const p = this.visible(t, ref, "read_api", 20);
			const files = p.commits?.get(String(query.sha));
			if (!files) throw new GitLabError(404, "404 Tree Not Found");
			return pack(Object.fromEntries(Object.entries(files).map(([path, body]) => [`${p.path}-${query.sha}-${query.sha}/${path}`, body])));
		}
		const jobs = /^\/pipelines\/(\d+)\/jobs$/.exec(rest);
		if (method === "GET" && jobs) {
			const p = this.visible(t, ref, "read_api", 20);
			return this.jobs.filter((j) => j.project === p.id && j.pipeline === Number(jobs[1])).map((j) => ({ id: j.id, name: j.name, status: j.status }));
		}
		const variable = /^\/variables(?:\/([^/]+))?$/.exec(rest);
		if (variable && (method === "POST" || method === "PUT" || method === "DELETE")) {
			const p = this.visible(t, ref, "api", 40);
			const key = method === "POST" ? String(b.key) : decodeURIComponent(variable[1]!);
			if (method === "DELETE") {
				if (!p.variables?.delete(key)) throw new GitLabError(404, "404 Variable Not Found");
				return {};
			}
			// An update changes an existing variable in place, and answers 404 for one that does not exist.
			if (method === "PUT") {
				if (!p.variables?.has(key)) throw new GitLabError(404, "404 Variable Not Found");
				p.variables?.set(key, String(b.value));
				return { key, value: String(b.value) };
			}
			if (p.variables?.has(key)) throw new GitLabError(400, `(${key}) has already been taken`);
			p.variables?.set(key, String(b.value));
			return { key, value: String(b.value) };
		}
		const merge = /^\/merge_requests\/(\d+)\/merge$/.exec(rest);
		if (method === "PUT" && merge) {
			const p = this.visible(t, ref, "api", 30);
			if (this.role(t, p) < this.mergers) throw new GitLabError(401, "401 Unauthorized");
			const mr = this.mergeRequests.find((x) => x.project === p.id && x.iid === Number(merge[1]) && x.state === "opened");
			if (!mr || mr.conflict) throw new GitLabError(405, "405 Method Not Allowed");
			const head = this.idOf(p, p.branches.get(mr.source_branch)!);
			if (b.sha !== undefined && b.sha !== head) throw new GitLabError(409, "SHA does not match HEAD of source branch");
			// A fast-forward merge: the target branch takes the source branch's head, and GitLab creates no merge commit,
			// so merge_commit_sha stays null and `sha` keeps the head that was merged.
			mr.sha = head;
			this.commit(p, mr.target_branch, { ...p.branches.get(mr.source_branch)! });
			mr.state = "merged";
			mr.merged_at = new Date(this.now()).toISOString();
			return { iid: mr.iid, state: mr.state, sha: mr.sha, merge_commit_sha: null, squash_commit_sha: null, merged_at: mr.merged_at };
		}
		const one = /^\/merge_requests\/(\d+)$/.exec(rest);
		if (method === "GET" && one) {
			const p = this.visible(t, ref, "read_api", 20);
			const mr = this.mergeRequests.find((x) => x.project === p.id && x.iid === Number(one[1]));
			if (!mr) throw new GitLabError(404, "404 Not found");
			const head = p.branches.get(mr.source_branch);
			return { iid: mr.iid, state: mr.state, sha: mr.sha ?? (head ? this.idOf(p, head) : null), merge_commit_sha: null, squash_commit_sha: null, merged_at: mr.merged_at ?? null, detailed_merge_status: mr.state !== "opened" ? "not_open" : mr.conflict ? "conflict" : "mergeable" };
		}
		if (method === "GET" && rest === "/repository/compare") {
			const p = this.visible(t, ref, "read_api", 20);
			if (!p.commits?.has(String(query.from)) || !p.commits.has(String(query.to))) throw new GitLabError(404, "404 Ref Not Found");
			const from = this.ancestry(p, String(query.from));
			return { commits: [...this.ancestry(p, String(query.to))].filter((c) => !from.has(c)).map((id) => ({ id })), compare_timeout: false, compare_same_ref: query.from === query.to };
		}
		throw new GitLabError(404, "404 Not Found");
	}

	// The least role that may merge to a default branch: Maintainer, unless an administrator loosened the group's default.
	mergers = 40;
	private idOf = (p: Project, files: Readonly<Record<string, string>>): string => p.ids?.get(shaOf(files)) ?? shaOf(files);
	private commit(p: Project, branch: string, files: Record<string, string>): void {
		const sha = this.idOf(p, files);
		const head = p.branches.get(branch) ?? p.branches.get("main");
		const parents = (p.parents ??= new Map());
		if (head && this.idOf(p, head) !== sha && !parents.has(sha) && !(p.commits?.has(sha) ?? false)) parents.set(sha, this.idOf(p, head));
		p.branches.set(branch, files);
		(p.commits ??= new Map()).set(sha, { ...files });
	}

	// A commit and its ancestors.
	private ancestry(p: Project, sha: string): Set<string> {
		const seen = new Set<string>();
		for (let c: string | undefined = sha; c !== undefined && !seen.has(c); c = p.parents?.get(c)) seen.add(c);
		return seen;
	}

	private mint(b: Record<string, any>, group: number | null, project: number | null) {
		const x: Token = { id: this.next++, name: String(b.name), value: `glpat-${randomBytes(12).toString("hex")}`, group, project, scopes: [...(b.scopes ?? [])], access_level: Number(b.access_level ?? 30), expires_at: b.expires_at ?? null, revoked: false };
		this.tokens.push(x);
		return { id: x.id, name: x.name, token: x.value, scopes: x.scopes, access_level: x.access_level, expires_at: x.expires_at };
	}

	private pipeline(project: number, ref: string, script: string, sha?: string): number {
		const p: Pipeline = { id: this.next++, project, ref, status: "pending", jobs: [], ...(sha ? { sha } : {}) };
		const names = jobNames(script);
		for (const name of names.length ? names : [undefined]) {
			const j: Job = { id: this.next++, project, pipeline: p.id, status: "pending", runner: null, script, ...(name ? { name } : {}) };
			p.jobs.push(j.id);
			this.jobs.push(j);
		}
		this.pipelines.push(p);
		return p.id;
	}

	// The runner's job request: the oldest pending job of a project the runner is assigned to, or 204's null.
	private requestJob(runnerToken: string) {
		const r = this.runners.find((x) => x.token === runnerToken);
		if (!r) throw new GitLabError(403, "forbidden");
		const j = this.jobs.find((x) => x.status === "pending" && r.projects.includes(x.project));
		if (!j) return null;
		j.status = "running";
		j.runner = r.id;
		const pipe = this.pipelineOf(j);
		pipe.status = "running";
		const p = this.projects.get(j.project)!;
		const files = pipe.sha ? p.commits?.get(pipe.sha) : undefined;
		return { id: j.id, token: `job-${j.id}`, project_id: j.project, script: j.script, name: j.name ?? null, files: files ?? {}, variables: Object.fromEntries(p.variables ?? []) };
	}
	private finishJob(id: number, runnerToken: string, state: string) {
		const j = this.jobs.find((x) => x.id === id);
		const r = this.runners.find((x) => x.token === runnerToken);
		if (!j || !r || j.runner !== r.id) throw new GitLabError(403, "forbidden");
		j.status = state === "success" ? "success" : "failed";
		const p = this.pipelineOf(j);
		// A pipeline runs until its last job ends, and fails if any job failed.
		const states = p.jobs.map((k) => this.jobs.find((x) => x.id === k)?.status);
		p.status = states.some((s) => s === "pending" || s === "running") ? "running" : states.every((s) => s === "success") ? "success" : "failed";
		return {};
	}
	private pipelineOf(j: Job): Pipeline {
		return this.pipelines.find((p) => p.id === j.pipeline)!;
	}

	// Git over HTTPS, as `git clone` and `git push` with `oauth2:<token>` reach it: read_repository to clone, a Developer
	// with write_repository to push.
	clone(credential: string, path: string): Map<string, Record<string, string>> {
		if (!this.reachable()) throw new NoResponse("gitlab: the VM does not answer");
		const p = this.visible(this.token(credential), path, "read_repository");
		return new Map([...p.branches].map(([k, v]) => [k, { ...v }]));
	}
	// `id`: the commit's id, when git made it. A tree this fake already holds keeps the id it answered for it. A push to an
	// open merge request's branch starts its pipeline, as GitLab does.
	push(credential: string, path: string, branch: string, files: Record<string, string>, id?: string): void {
		if (!this.reachable()) throw new NoResponse("gitlab: the VM does not answer");
		const p = this.visible(this.token(credential), path, "write_repository", 30);
		if (id !== undefined && !p.commits?.has(this.idOf(p, files))) (p.ids ??= new Map()).set(shaOf(files), id);
		this.commit(p, branch, { ...files });
		const mr = this.mergeRequests.find((x) => x.project === p.id && x.source_branch === branch && x.state === "opened");
		if (mr && files[".gitlab-ci.yml"] !== undefined) mr.pipeline = this.pipeline(p.id, branch, files[".gitlab-ci.yml"], this.idOf(p, files));
		if (this.repos.has(p.id)) this.libraryCommit(p, branch, files);
	}
}
