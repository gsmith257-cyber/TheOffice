// CI on every pull request of a venture project (build plan PR-12e, gates G-60 and G-78). The executor installs the
// template in ci/gitlab-ci.yml on the project's default branch and sets the license check's two project variables, which
// a Developer token can neither read nor change. A commit's CI is green only when its .gitlab-ci.yml is the template
// byte for byte, its pipeline succeeded, and each template job ran and succeeded, so a change that edits or drops a job
// is not green whatever its pipeline says. Every call goes through the executor's Send with the GitLab connector's check.
import { readFileSync } from "node:fs";
import { CI_FILE, CI_VARIABLES, calls, GitLabError, NO_PIPELINE_VARIABLES, projectPath } from "../../connectors/gitlab/gitlab.ts";
import type { BusinessId } from "../../core/ids.ts";
import type { Call } from "../connector.ts";
import type { Send } from "../infra/send.ts";

export const TEMPLATE = readFileSync(new URL("./ci/gitlab-ci.yml", import.meta.url), "utf8");
export const JOBS = ["office:test", "office:license", "office:detect"] as const;
const [ALLOWED, EXCEPTIONS] = CI_VARIABLES;

const project = (business: BusinessId) => ({ project: projectPath(business) });
export const ciCalls = {
	install: (business: BusinessId, action: "create" | "update"): Call => ({
		operation: "repository.commit",
		params: project(business),
		query: {},
		body: { branch: "main", commit_message: "Install the office CI template", actions: [{ action, file_path: CI_FILE, content: TEMPLATE }] },
		key: `${projectPath(business)}:ci`,
	}),
	createVariable: (business: BusinessId, key: string, value: string): Call => ({ operation: "variables.create", params: project(business), query: {}, body: { key, value, protected: false, masked: false }, key: `${projectPath(business)}:${key}` }),
	updateVariable: (business: BusinessId, key: string, value: string): Call => ({ operation: "variables.update", params: { ...project(business), key }, query: {}, body: { value, protected: false, masked: false }, key: null }),
	commit: (business: BusinessId, sha: string): Call => ({ operation: "commits.get", params: { ...project(business), sha }, query: {}, body: null, key: null }),
	// A branch and its head commit (api/branches.md): the connector's commits.get takes a commit id, so the default
	// branch's head comes from here (L39).
	branch: (business: BusinessId, branch: string): Call => ({ operation: "branches.get", params: { ...project(business), branch }, query: {}, body: null, key: null }),
	// Who may push and merge to the default branch (api/protected_branches.md).
	protection: (business: BusinessId, branch: string): Call => ({ operation: "protected_branches.get", params: { ...project(business), branch }, query: {}, body: null, key: null }),
	file: (business: BusinessId, sha: string): Call => ({ operation: "files.raw", params: { ...project(business), file: CI_FILE }, query: { ref: sha }, body: null, key: null }),
	// The commit's files as one tar, under one folder named for the project and the commit (api/repositories.md).
	archive: (business: BusinessId, sha: string): Call => ({ operation: "repository.archive", params: project(business), query: { sha }, body: null, key: null }),
	jobs: (business: BusinessId, pipeline: number): Call => ({ operation: "pipelines.jobs", params: { ...project(business), pipeline: String(pipeline) }, query: {}, body: null, key: null }),
	mergeRequest: (business: BusinessId, iid: number): Call => ({ operation: "merge_requests.get", params: { ...project(business), merge_request: String(iid) }, query: {}, body: null, key: null }),
	// The merge of a merge request at the commit that was reviewed, which GitLab refuses with 409 once its branch has
	// another head.
	merge: (business: BusinessId, iid: number, sha: string): Call => ({ operation: "merge_requests.merge", params: { ...project(business), merge_request: String(iid) }, query: {}, body: { sha }, key: `${projectPath(business)}!${iid}@${sha}` }),
	// The commits on `to` that are not on `from` (GitLab's compare with straight=true, `git log from..to`): none when `to`
	// is `from` or an ancestor of it.
	compare: (business: BusinessId, from: string, to: string): Call => ({ operation: "repository.compare", params: project(business), query: { from, to }, body: null, key: null }),
};

// L140: only a Maintainer may push or merge to the default branch, so a sandbox's Developer token merges nothing and a
// fix reaches it through the executor's merge of a reviewed commit alone. GitLab protects a new project's default branch
// this way (doc/api/groups.md, default_branch_protection 2, read 22 December 2026), and an administrator can loosen it.
const maintainers = (levels: unknown): boolean => Array.isArray(levels) && levels.length > 0 && levels.every((l) => (l?.access_level === 0 || l?.access_level >= 40) && !l.user_id && !l.group_id && !l.deploy_key_id);

const taken = (e: unknown) => e instanceof GitLabError && e.status === 400;

async function setVariable(send: Send, business: BusinessId, key: string, value: string): Promise<void> {
	try {
		await send(ciCalls.createVariable(business, key, value));
	} catch (e) {
		if (!taken(e)) throw e;
		await send(ciCalls.updateVariable(business, key, value));
	}
}

// Install the template and the license inputs. Idempotent: a second run updates the same file, and each variable in
// place, so no pipeline finds a license input missing (L56). First, no one may run a pipeline with variables, which would
// override the license inputs; a GitLab that does not keep that setting (before 17.1) gets no template, so no CI. A
// default branch that a Developer may merge to gets none either.
export async function installCi(send: Send, business: BusinessId, allowed: readonly string[], exceptions: readonly string[]): Promise<void> {
	const set = (await send(calls.pipelineVariables(business))) as { ci_pipeline_variables_minimum_override_role?: unknown; restrict_user_defined_variables?: unknown };
	const role = NO_PIPELINE_VARIABLES.ci_pipeline_variables_minimum_override_role;
	if (set.ci_pipeline_variables_minimum_override_role !== role) throw new Error(`${projectPath(business)} did not keep ${role} for pipeline variables: GitLab answered ${JSON.stringify(set.ci_pipeline_variables_minimum_override_role)}`);
	// The role binds only while restrict_user_defined_variables is on (doc/api/projects.md at 17.5).
	if (set.restrict_user_defined_variables !== true) throw new Error(`${projectPath(business)} did not keep restrict_user_defined_variables on, so its pipeline variables role binds no one: GitLab answered ${JSON.stringify(set.restrict_user_defined_variables)}`);
	const main = (await send(ciCalls.protection(business, "main"))) as { push_access_levels?: unknown; merge_access_levels?: unknown; allow_force_push?: unknown } | null;
	if (!maintainers(main?.push_access_levels) || !maintainers(main?.merge_access_levels) || main?.allow_force_push !== false) throw new Error(`${projectPath(business)}'s main lets a role below Maintainer push or merge, or takes a forced push: GitLab answered ${JSON.stringify(main)}`);
	try {
		await send(ciCalls.install(business, "create"));
	} catch (e) {
		if (!taken(e)) throw e;
		await send(ciCalls.install(business, "update"));
	}
	await setVariable(send, business, ALLOWED, allowed.join(","));
	await setExceptions(send, business, exceptions);
}

// A decided compliance case that allows a dependency adds it here, and CI passes it from the next pipeline on.
export const setExceptions = (send: Send, business: BusinessId, exceptions: readonly string[]) => setVariable(send, business, EXCEPTIONS, JSON.stringify([...exceptions].sort()));

export type CiStatus = { commit: string; pipeline: number | null; status: string; jobs: { name: string; status: string }[]; template: boolean; green: boolean };

// The head commit of the venture's default branch, main, where installCi puts the template (L39).
export async function headOf(send: Send, business: BusinessId): Promise<string> {
	const b = (await send(ciCalls.branch(business, "main"))) as { commit?: { id?: unknown } } | null;
	const id = b?.commit?.id;
	if (typeof id !== "string" || !/^[0-9a-f]{40}$/.test(id)) throw new Error(`${projectPath(business)}'s main names no head commit: GitLab answered ${JSON.stringify(b)}`);
	return id;
}

export async function ciStatus(send: Send, business: BusinessId, sha: string): Promise<CiStatus> {
	const c = (await send(ciCalls.commit(business, sha))) as { last_pipeline?: { id: number; status: string } | null };
	const last = c.last_pipeline ?? null;
	if (!last) return { commit: sha, pipeline: null, status: "none", jobs: [], template: false, green: false };
	const file = (await send(ciCalls.file(business, sha)).catch((e: unknown) => {
		if (e instanceof GitLabError && e.status === 404) return null;
		throw e;
	})) as string | null;
	const jobs = ((await send(ciCalls.jobs(business, last.id))) as { name?: string; status: string }[]).map((j) => ({ name: String(j.name ?? ""), status: j.status }));
	const template = file === TEMPLATE;
	const green = template && last.status === "success" && JOBS.every((n) => jobs.some((j) => j.name === n && j.status === "success"));
	return { commit: sha, pipeline: last.id, status: last.status, jobs, template, green };
}
