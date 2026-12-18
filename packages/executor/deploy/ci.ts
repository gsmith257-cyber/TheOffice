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
	deleteVariable: (business: BusinessId, key: string): Call => ({ operation: "variables.delete", params: { ...project(business), key }, query: {}, body: null, key: null }),
	commit: (business: BusinessId, sha: string): Call => ({ operation: "commits.get", params: { ...project(business), sha }, query: {}, body: null, key: null }),
	file: (business: BusinessId, sha: string): Call => ({ operation: "files.raw", params: { ...project(business), file: CI_FILE }, query: { ref: sha }, body: null, key: null }),
	jobs: (business: BusinessId, pipeline: number): Call => ({ operation: "pipelines.jobs", params: { ...project(business), pipeline: String(pipeline) }, query: {}, body: null, key: null }),
	mergeRequest: (business: BusinessId, iid: number): Call => ({ operation: "merge_requests.get", params: { ...project(business), merge_request: String(iid) }, query: {}, body: null, key: null }),
	// The commits on `to` that are not on `from` (GitLab's compare with straight=true, `git log from..to`): none when `to`
	// is `from` or an ancestor of it.
	compare: (business: BusinessId, from: string, to: string): Call => ({ operation: "repository.compare", params: project(business), query: { from, to }, body: null, key: null }),
};

const taken = (e: unknown) => e instanceof GitLabError && e.status === 400;

async function setVariable(send: Send, business: BusinessId, key: string, value: string): Promise<void> {
	try {
		await send(ciCalls.createVariable(business, key, value));
	} catch (e) {
		if (!taken(e)) throw e;
		await send(ciCalls.deleteVariable(business, key));
		await send(ciCalls.createVariable(business, key, value));
	}
}

// Install the template and the license inputs. Idempotent: a second run updates the same file and variables. A
// variable is replaced by a delete and a create, since the manifest lists no variable update; a pipeline in between
// finds it missing and its license check fails closed. First, no one may run a pipeline with variables, which would
// override the license inputs; a GitLab that does not keep that setting (before 17.1) gets no template, so no CI.
export async function installCi(send: Send, business: BusinessId, allowed: readonly string[], exceptions: readonly string[]): Promise<void> {
	const set = (await send(calls.pipelineVariables(business))) as { ci_pipeline_variables_minimum_override_role?: unknown; restrict_user_defined_variables?: unknown };
	const role = NO_PIPELINE_VARIABLES.ci_pipeline_variables_minimum_override_role;
	if (set.ci_pipeline_variables_minimum_override_role !== role) throw new Error(`${projectPath(business)} did not keep ${role} for pipeline variables: GitLab answered ${JSON.stringify(set.ci_pipeline_variables_minimum_override_role)}`);
	// The role binds only while restrict_user_defined_variables is on (doc/api/projects.md at 17.5).
	if (set.restrict_user_defined_variables !== true) throw new Error(`${projectPath(business)} did not keep restrict_user_defined_variables on, so its pipeline variables role binds no one: GitLab answered ${JSON.stringify(set.restrict_user_defined_variables)}`);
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

// The dependencies a decided compliance case allows for a business: case.opened with reason license_exception names
// the dependency as name@version, and the case's latest decision or reopening is a decision to allow.
export function exceptionsOf(events: readonly { type: string; business: string | null; payload: Record<string, unknown> }[], business: string): string[] {
	const opened = new Map<string, string>();
	const state = new Map<string, boolean>();
	for (const e of events) {
		const id = String(e.payload.case ?? "");
		if (e.type === "case.opened" && e.payload.reason === "license_exception" && e.business === business && typeof e.payload.dependency === "string") opened.set(id, e.payload.dependency);
		if (e.type === "case.decided") state.set(id, e.payload.outcome === "allow" || e.payload.outcome === "allow_with_conditions");
		if (e.type === "case.reopened") state.set(id, false);
	}
	return [...opened].filter(([id]) => state.get(id) === true).map(([, dep]) => dep).sort();
}
