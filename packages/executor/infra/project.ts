// An approved gitlab.create_project, run once per capability (A14 and A12, contracts L2): the venture's private
// project in the ventures group, a project runner locked to it whose token goes to the keeper for the business, and
// then the CI template with exactly the license exceptions the action's digest covers (deploy/ci.ts installCi). Every
// call is recorded and claimed as claim.ts says: its provider.called row names the action request and commits before
// the call (G-70), the first claims the capability's nonce, so a replay sends nothing, and an owner stop over the
// business or the kind refuses every row. A run cut off after its claim records a receipt that ends the request
// failed, and the run under a new approval converges on what it left: the same project, one runner (L49,
// docs/spec/18-venture-infrastructure.md#the-internal-gitlab).
import type { KeyObject } from "node:crypto";
import type pg from "pg";
import type { Action, ActionOf } from "../../core/authority/action.ts";
import { type SignedCapability, verifyCapability } from "../../core/authority/capability.ts";
import { digestOf } from "../../core/authority/digest.ts";
import type { BusinessId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { calls, projectPath, SANDBOX_TOKEN_DAYS } from "../../connectors/gitlab/gitlab.ts";
import { type Call, errorStatus, type Request, requestDigest } from "../connector.ts";
import { installCi } from "../deploy/ci.ts";
import { capabilityCalls, type ClaimRefusal, Unclaimed } from "./claim.ts";
import { runnerJob } from "../../core/infra/runner-job.ts";
import type { Send } from "./send.ts";

// `failed`: the run claimed its capability and was cut off, and its receipt records that, so the request ends failed.
export type ProjectRefusal = "bad_capability" | "not_this_action" | "wrong_project" | "no_token_store" | "failed" | ClaimRefusal;
// runner: the runner this run made, or null when the keeper already held the business's runner token.
export type ProjectMade = { ok: true; project: number; runner: number | null } | { ok: false; reason: ProjectRefusal; detail?: string };
type CreateProject = ActionOf<"gitlab.create_project">;

// The projects at the business's path that the office made, by what its gitlab.create_project runs recorded (L49, L56):
// each receipt's `project`, or `left.project` for a run cut off after its claim. A claimed run with no receipt, such as
// one a crash cut off, may have made one, so then any project at the path counts. A project made outside the office is
// never one of them. `except` is the request that asks, whose own run is not an earlier one.
async function madeBefore(pool: Pick<pg.Pool, "query">, business: BusinessId, except: string | null): Promise<{ projects: string[]; unrecorded: boolean }> {
	return (
		await pool.query(
			`with asked as (select q.id from action_request q where q.id is distinct from $2 and q.action ->> 'kind' = 'gitlab.create_project' and q.action ->> 'business' = $1)
			select array_remove(array(select coalesce(r.result ->> 'project', r.result -> 'left' ->> 'project') from receipt r join asked on asked.id = r.action_request), null) as projects,
			exists (select from capability k join asked on asked.id = k.action_request
				where k.claimed_at is not null and not exists (select from receipt r where r.action_request = asked.id)) as unrecorded`,
			[business, except],
		)
	).rows[0];
}
// The project at the business's path, or null when GitLab finds none there.
const projectAt = async (send: Send, business: BusinessId) => (await send(calls.project(business)).catch((e: unknown) => (errorStatus(e) === 404 ? null : Promise.reject(e)))) as { id: number } | null;
// Removes the office's runners from the business's project: those the project lists under the business's runner job.
// Returns their ids.
async function dropRunners(send: Send, business: BusinessId): Promise<number[]> {
	const office = ((await send(calls.projectRunners(business))) as { id: number; description?: string; runner_type?: string }[]).filter((r) => r.runner_type === "project_type" && r.description === runnerJob(business));
	for (const r of office) await send(calls.deleteRunner(r.id));
	return office.map((r) => r.id);
}

// A closed venture's repository (docs/spec/18-venture-infrastructure.md#teardown, lead decision L147): its runner's
// registration goes and its project is archived, which leaves it readable and refuses every push, merge request and
// pipeline. control names the venture on the runner minute, and `repository_due` answers again here before anything is
// sent. GitLab's archive of an archived project changes nothing (doc/api/projects.md), so a run cut off half way is
// finished by the next. A venture the office never made a project for has none to archive. One whose project GitLab
// does not find, though the office made it, is no archive: GitLab also answers 404 to a token that lost its access.
export function projectArchiver(cfg: { pool: Pick<pg.Pool, "query">; gitlab: (business: BusinessId) => Send; record: (r: { type: "repository.archived"; business: BusinessId; payload: Record<string, unknown> }) => Promise<void>; now: () => number }) {
	return async function archive(business: BusinessId): Promise<void> {
		if ((await cfg.pool.query("select repository_due($1) as due", [business])).rows[0].due !== true) throw new Error(`the repository of ${business} is not due to be archived`);
		const send = cfg.gitlab(business);
		const project = await projectAt(send, business);
		if (!project) {
			const made = await madeBefore(cfg.pool, business, null);
			if (made.unrecorded || made.projects.length) throw new Error("GitLab finds no project at the path of the one the office made");
		}
		const runners = project ? await dropRunners(send, business) : [];
		if (project && ((await send(calls.archive(business))) as { archived?: unknown } | null)?.archived !== true) throw new Error("GitLab did not answer that the project is archived");
		await cfg.record({ type: "repository.archived", business, payload: { project: project?.id ?? null, runners, at: new Date(cfg.now()).toISOString() } });
	};
}

export function projectMaker(cfg: {
	pool: pg.Pool;
	entity: LegalEntityId;
	controlKey: KeyObject;
	now: () => number;
	// The ventures group's id, where each venture's project is made.
	namespace: number;
	// The GitLab seam for one action: the automation token, the adapter's check of each request for this action, and
	// `record`, which commits the call's provider.called row before the call.
	gitlab: (record: (r: Request, c: Call) => Promise<void>, action: Action) => Send;
	// The licenses the operating policy allows, which the CI template's license check reads.
	allowed: readonly string[];
	// Keeps a new runner's token for its business. Without one, nothing is created.
	keep: ((business: BusinessId, token: string) => Promise<void>) | null;
	// Whether the keeper holds a runner token for the business. A keeper that cannot say holds none, so a run makes the
	// runner as a first run does.
	held?: ((business: BusinessId) => Promise<boolean>) | undefined;
}) {
	const iso = () => new Date(cfg.now()).toISOString() as Instant;
	const run = capabilityCalls(cfg);

	// The run's writes, converging on what an earlier run of the business left (L49): it reads the project at the
	// business's path before it makes one when an earlier run may have made it, reuses it only when it is the office's,
	// makes a runner only when the keeper holds no token, and installs the CI template and its variables over whatever is
	// there. A project at the path that is not the office's is asked for again, and GitLab refuses it as taken.
	async function converge(send: Send, a: CreateProject, request: string, keep: (business: BusinessId, token: string) => Promise<void>, left: { project: number | null; runner: number | null }) {
		const before = await madeBefore(cfg.pool, a.business, request);
		const atPath = before.unrecorded || before.projects.length > 0 ? await projectAt(send, a.business) : null;
		const found = atPath && (before.unrecorded || before.projects.includes(String(atPath.id))) ? atPath : null;
		const project = found ?? ((await send(calls.createProject(a.business, cfg.namespace))) as { id: number });
		left.project = project.id;
		if (!(await cfg.held?.(a.business))) {
			// A reused project may hold the office's runner whose token no keeper holds, such as one a run cut off before
			// its keep made (L56): it goes before the new one, so the project keeps one office runner.
			if (found) await dropRunners(send, a.business);
			const runner = (await send(calls.projectRunner(project.id, runnerJob(a.business)))) as { id: number; token: string };
			left.runner = runner.id;
			await keep(a.business, runner.token);
		}
		await installCi(send, a.business, cfg.allowed, a.exceptions);
		return { project: project.id, runner: left.runner, reused: found !== null };
	}

	return async function create(signed: SignedCapability, a: CreateProject): Promise<ProjectMade> {
		const v = verifyCapability(signed, cfg.controlKey, iso());
		if (!v.ok) return { ok: false, reason: "bad_capability", detail: v.reason ?? v.errors.join("; ") };
		if (v.value.kind !== "gitlab.create_project" || v.value.digest !== digestOf(a) || v.value.business !== a.business) return { ok: false, reason: "not_this_action" };
		if (a.project !== a.business.toLowerCase()) return { ok: false, reason: "wrong_project", detail: `${a.project} is not ${a.business.toLowerCase()}` };
		const keep = cfg.keep;
		if (!keep) return { ok: false, reason: "no_token_store" };
		const { request, capability, nonce } = v.value;
		let claim: { capability: string; nonce: string } | null = { capability, nonce };
		const send = cfg.gitlab(async (r, c) => {
			await run.called({ kind: "gitlab.create_project", business: a.business, request, operation: c.operation, call_sha256: requestDigest(r), claim });
			claim = null;
		}, a);
		const left = { project: null as number | null, runner: null as number | null };
		let made: Awaited<ReturnType<typeof converge>>;
		try {
			made = await converge(send, a, request, keep, left);
		} catch (e) {
			// Refused at its claim: the capability is not this run's, so the run records nothing.
			if (claim !== null) {
				if (e instanceof Unclaimed) return { ok: false, reason: e.reason };
				throw e;
			}
			// Cut off after its claim, by an error answer, a lost one or a stop: the receipt ends the request failed, naming what
			// the run left, and a new approval converges on it (L49).
			const status = errorStatus(e);
			const stop = e instanceof Unclaimed ? e.reason : null;
			await run.executed({ business: a.business, request, capability, result: { operation: "gitlab.create_project", answer: stop ?? (status ? "refused" : "no_response"), ...(status ? { status } : {}), effect: null, trigger: "no_effect_confirmed", left } });
			return { ok: false, reason: "failed", detail: e instanceof Error ? e.message : String(e) };
		}
		await run.executed({ business: a.business, request, capability, result: { operation: "projects.create", answer: "effect", effect: null, trigger: "effect_confirmed", project: made.project, runner: made.runner, reused: made.reused, exceptions: [...a.exceptions] } });
		return { ok: true, project: made.project, runner: made.runner };
	};
}
export type ProjectMaker = ReturnType<typeof projectMaker>;

// A sandboxed task's project access token (L30, docs/spec/18-venture-infrastructure.md#the-internal-gitlab): control
// asks for one on its port for a task it checked, and the executor, which alone holds the automation token, mints it on
// that venture's own project, Developer at most, with the sandbox's scopes, expiring within SANDBOX_TOKEN_DAYS, named
// for the task. A business of another entity is refused before any call. Nothing keeps the token: control relays it to
// the runner, whose sandbox holds it. GitLab's 404 to the mint, and only that answer, means the venture has no project
// yet: the mint answers `no_project` (L79), and every other failure still throws.
export type SandboxToken = { project: string; value: string; expires_at: string };
export type NoProject = { ok: false; reason: "no_project" };
export function sandboxTokenMinter(cfg: { pool: pg.Pool; entity: LegalEntityId; send: Send; now: () => number; use?: <T>(holder: string, body: () => Promise<T>) => Promise<T> }) {
	return async (x: { business: BusinessId; task: string }): Promise<SandboxToken | NoProject> => {
		if (!(await cfg.pool.query("select from business where id = $1 and entity = $2", [x.business, cfg.entity])).rowCount) throw new Error(`${x.business} is no venture of ${cfg.entity}`);
		const expires = new Date(cfg.now() + SANDBOX_TOKEN_DAYS * 86_400_000).toISOString().slice(0, 10);
		const mint = () => cfg.send(calls.sandboxToken(x.business, `sandbox-${x.task}`, expires)).catch((e: unknown) => (errorStatus(e) === 404 ? null : Promise.reject(e)));
		const t = (await (cfg.use ? cfg.use("sandbox_token", mint) : mint())) as { token: string } | null;
		if (t === null) return { ok: false, reason: "no_project" };
		return { project: projectPath(x.business), value: t.token, expires_at: expires };
	};
}
