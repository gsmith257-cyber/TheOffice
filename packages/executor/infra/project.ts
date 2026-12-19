// An approved gitlab.create_project, run once per capability (A14 and A12, contracts L2): the venture's private
// project in the ventures group, a project runner locked to it whose token goes to the keeper for the business, and
// then the CI template with exactly the license exceptions the action's digest covers (deploy/ci.ts installCi). Every
// call is recorded and claimed as claim.ts says: its provider.called row names the action request and commits before
// the call (G-70), the first claims the capability's nonce, so a replay sends nothing, and an owner stop over the
// business or the kind refuses every row.
import type { KeyObject } from "node:crypto";
import type pg from "pg";
import type { Action, ActionOf } from "../../core/authority/action.ts";
import { type SignedCapability, verifyCapability } from "../../core/authority/capability.ts";
import { digestOf } from "../../core/authority/digest.ts";
import type { BusinessId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { calls, projectPath, SANDBOX_TOKEN_DAYS } from "../../connectors/gitlab/gitlab.ts";
import { type Call, type Request, requestDigest } from "../connector.ts";
import { installCi } from "../deploy/ci.ts";
import { capabilityCalls, type ClaimRefusal, Unclaimed } from "./claim.ts";
import { runnerJob } from "./runners.ts";
import type { Send } from "./send.ts";

export type ProjectRefusal = "bad_capability" | "not_this_action" | "wrong_project" | "no_token_store" | ClaimRefusal;
export type ProjectMade = { ok: true; project: number; runner: number } | { ok: false; reason: ProjectRefusal; detail?: string };
type CreateProject = ActionOf<"gitlab.create_project">;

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
}) {
	const iso = () => new Date(cfg.now()).toISOString() as Instant;
	const run = capabilityCalls(cfg);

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
		let project: { id: number };
		try {
			project = (await send(calls.createProject(a.business, cfg.namespace))) as { id: number };
		} catch (e) {
			if (e instanceof Unclaimed) return { ok: false, reason: e.reason };
			throw e;
		}
		const runner = (await send(calls.projectRunner(project.id, runnerJob(a.business)))) as { id: number; token: string };
		await keep(a.business, runner.token);
		await installCi(send, a.business, cfg.allowed, a.exceptions);
		await run.executed({ business: a.business, request, capability, result: { operation: "projects.create", answer: "effect", effect: null, trigger: "effect_confirmed", project: project.id, runner: runner.id, exceptions: [...a.exceptions] } });
		return { ok: true, project: project.id, runner: runner.id };
	};
}
export type ProjectMaker = ReturnType<typeof projectMaker>;

// A sandboxed task's project access token (L30, docs/spec/18-venture-infrastructure.md#the-internal-gitlab): control
// asks for one on its port for a task it checked, and the executor, which alone holds the automation token, mints it on
// that venture's own project, Developer at most, with the sandbox's scopes, expiring within SANDBOX_TOKEN_DAYS, named
// for the task. A business of another entity is refused before any call. Nothing keeps the token: control relays it to
// the runner, whose sandbox holds it.
export type SandboxToken = { project: string; value: string; expires_at: string };
export function sandboxTokenMinter(cfg: { pool: pg.Pool; entity: LegalEntityId; send: Send; now: () => number; use?: <T>(holder: string, body: () => Promise<T>) => Promise<T> }) {
	return async (x: { business: BusinessId; task: string }): Promise<SandboxToken> => {
		if (!(await cfg.pool.query("select from business where id = $1 and entity = $2", [x.business, cfg.entity])).rowCount) throw new Error(`${x.business} is no venture of ${cfg.entity}`);
		const expires = new Date(cfg.now() + SANDBOX_TOKEN_DAYS * 86_400_000).toISOString().slice(0, 10);
		const mint = () => cfg.send(calls.sandboxToken(x.business, `sandbox-${x.task}`, expires));
		const t = (await (cfg.use ? cfg.use("sandbox_token", mint) : mint())) as { token: string };
		return { project: projectPath(x.business), value: t.token, expires_at: expires };
	};
}
