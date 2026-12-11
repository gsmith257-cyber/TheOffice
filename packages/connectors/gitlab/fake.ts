// A fake GitLab instance, answering as the REST API v4 pages gitlab.ts names, with the access rules the connector's
// rules lean on: a group access token reaches every project of its group; a project access token reaches only its
// project, and a public project is readable by any token; a project runner gets only the jobs of the projects it is
// assigned to. It keeps projects, tokens, runners, branches, merge requests, pipelines and jobs. `reachable` says
// whether the VM answers at all: while it says no, every request is lost (NoResponse), as from a deallocated VM.
import { randomBytes } from "node:crypto";
import { NoResponse, type Request, type Transport } from "../../executor/connector.ts";

export class GitLabError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(`gitlab: ${status} ${message}`);
		this.status = status;
	}
}

type Token = { id: number; name: string; value: string; group: number | null; project: number | null; scopes: string[]; access_level: number; expires_at: string | null; revoked: boolean };
type Project = { id: number; path: string; namespace: number; visibility: string; archived: boolean; branches: Map<string, Record<string, string>> };
type Runner = { id: number; token: string; projects: number[]; locked: boolean; description: string };
type Job = { id: number; project: number; pipeline: number; status: "pending" | "running" | "success" | "failed"; runner: number | null; script: string };
type Pipeline = { id: number; project: number; ref: string; status: string; jobs: number[] };
type MergeRequest = { iid: number; project: number; source_branch: string; target_branch: string; title: string; state: string; pipeline: number | null };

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
	private next = 100;

	constructor(o: { automationToken: string; version?: string }) {
		this.version = o.version ?? "17.5.2";
		this.tokens.push({ id: this.next++, name: "automation", value: o.automationToken, group: this.group.id, project: null, scopes: ["api", "create_runner"], access_level: 50, expires_at: null, revoked: false });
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
		return /^\d+$/.test(decoded) ? this.projects.get(Number(decoded)) : [...this.projects.values()].find((p) => `${this.group.path}/${p.path}` === decoded);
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
	private json = (p: Project) => ({ id: p.id, path: p.path, path_with_namespace: `${this.group.path}/${p.path}`, namespace: { id: p.namespace }, visibility: p.visibility, archived: p.archived });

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
			return this.json(p);
		}
		if (method === "POST" && rest === "/archive") {
			const p = this.visible(t, ref, "api", 40);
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
			const mr: MergeRequest = { iid: this.mergeRequests.filter((x) => x.project === p.id).length + 1, project: p.id, source_branch: String(b.source_branch), target_branch: String(b.target_branch), title: String(b.title), state: "opened", pipeline: null };
			// A merge request pipeline runs the source branch's .gitlab-ci.yml, one job per file here.
			const ci = files[".gitlab-ci.yml"];
			if (ci !== undefined) mr.pipeline = this.pipeline(p.id, mr.source_branch, ci);
			this.mergeRequests.push(mr);
			return { iid: mr.iid, project_id: p.id, state: mr.state, pipeline: mr.pipeline === null ? null : { id: mr.pipeline } };
		}
		throw new GitLabError(404, "404 Not Found");
	}

	private mint(b: Record<string, any>, group: number | null, project: number | null) {
		const x: Token = { id: this.next++, name: String(b.name), value: `glpat-${randomBytes(12).toString("hex")}`, group, project, scopes: [...(b.scopes ?? [])], access_level: Number(b.access_level ?? 30), expires_at: b.expires_at ?? null, revoked: false };
		this.tokens.push(x);
		return { id: x.id, name: x.name, token: x.value, scopes: x.scopes, access_level: x.access_level, expires_at: x.expires_at };
	}

	private pipeline(project: number, ref: string, script: string): number {
		const p: Pipeline = { id: this.next++, project, ref, status: "pending", jobs: [] };
		const j: Job = { id: this.next++, project, pipeline: p.id, status: "pending", runner: null, script };
		p.jobs.push(j.id);
		this.jobs.push(j);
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
		this.pipelineOf(j).status = "running";
		return { id: j.id, token: `job-${j.id}`, project_id: j.project, script: j.script };
	}
	private finishJob(id: number, runnerToken: string, state: string) {
		const j = this.jobs.find((x) => x.id === id);
		const r = this.runners.find((x) => x.token === runnerToken);
		if (!j || !r || j.runner !== r.id) throw new GitLabError(403, "forbidden");
		j.status = state === "success" ? "success" : "failed";
		const p = this.pipelineOf(j);
		p.status = p.jobs.every((k) => this.jobs.find((x) => x.id === k)?.status === "success") ? "success" : j.status === "failed" ? "failed" : "running";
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
	push(credential: string, path: string, branch: string, files: Record<string, string>): void {
		if (!this.reachable()) throw new NoResponse("gitlab: the VM does not answer");
		const p = this.visible(this.token(credential), path, "write_repository", 30);
		p.branches.set(branch, { ...files });
	}
}
