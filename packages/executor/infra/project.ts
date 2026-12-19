// An approved gitlab.create_project, run once per capability (A14 and A12, contracts L2): the venture's private
// project in the ventures group, a project runner locked to it whose token goes to the keeper for the business, and
// then the CI template with exactly the license exceptions the action's digest covers (deploy/ci.ts installCi). Every
// call's provider.called row names the action request and commits before the call (G-70). The first, the project's,
// claims the capability's nonce in the same transaction, so a replay sends nothing. An owner stop over the business or
// the kind refuses every row. A run cut off after its claim stays executing, for the watchdog.
import type { KeyObject } from "node:crypto";
import type pg from "pg";
import type { Action, ActionOf } from "../../core/authority/action.ts";
import { type SignedCapability, verifyCapability } from "../../core/authority/capability.ts";
import { digestOf } from "../../core/authority/digest.ts";
import { blockedBy, type Subject } from "../../core/authority/hold.ts";
import { type BusinessId, type LegalEntityId, newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { calls } from "../../connectors/gitlab/gitlab.ts";
import { type Call, type Request, requestDigest } from "../connector.ts";
import { installCi } from "../deploy/ci.ts";
import { stopOf } from "../deploy/record.ts";
import { runnerJob } from "./runners.ts";
import type { Send } from "./send.ts";

export type ProjectRefusal = "bad_capability" | "not_this_action" | "wrong_project" | "no_token_store" | "owner_stop" | "already_claimed" | "not_ready" | "expired" | "unknown_capability";
export type ProjectMade = { ok: true; project: number; runner: number } | { ok: false; reason: ProjectRefusal; detail?: string };
type CreateProject = ActionOf<"gitlab.create_project">;

class Unclaimed extends Error {
	readonly reason: ProjectRefusal;
	constructor(reason: ProjectRefusal) {
		super(reason);
		this.reason = reason;
	}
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
}) {
	const iso = () => new Date(cfg.now()).toISOString() as Instant;
	const policy = "(select id from policy_version where entity = $1 order by version desc limit 1)";

	async function tx<T>(f: (c: pg.ClientBase) => Promise<T>): Promise<T> {
		const c = await cfg.pool.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
			const out = await f(c);
			await c.query("commit");
			return out;
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	}

	// A call's provider.called row, under the chain heads. The first also claims the capability, with executor.ts's claim
	// statement; on a refusal nothing commits.
	const called = (x: { business: BusinessId; request: string; operation: string; call_sha256: string; claim: { capability: string; nonce: string } | null }) =>
		tx(async (c) => {
			const stops = (await c.query("select * from hold where class = 'stop' and released_at is null")).rows.map(stopOf);
			const subject: Subject = { entity: cfg.entity, business: x.business, kind: "gitlab.create_project", connector: null, expires_at: null, approvals: [] };
			if (blockedBy(subject, { holds: [], stops, revoked: new Set() }, iso()).length) throw new Unclaimed("owner_stop");
			const payload = { action_request: x.request, ...(x.claim ? { capability: x.claim.capability, nonce: x.claim.nonce } : {}), operation: x.operation, call_sha256: x.call_sha256 };
			await c.query(`select append_event($2, 'provider.called', $1, $3, ${policy}, $4)`, [cfg.entity, newId("event"), x.business, payload]);
			if (!x.claim) return;
			const k = await c.query(
				`update capability k set claimed_at = clock_timestamp() from action_request q
				where k.id = $1 and k.nonce = $2 and k.claimed_at is null and q.id = k.action_request and q.state = 'ready' and k.expires_at > clock_timestamp()`,
				[x.claim.capability, x.claim.nonce],
			);
			if (k.rowCount === 1) return;
			const why = (await c.query("select k.claimed_at is not null as claimed, q.state, k.expires_at <= clock_timestamp() as expired from capability k join action_request q on q.id = k.action_request where k.id = $1", [x.claim.capability])).rows[0];
			throw new Unclaimed(why?.claimed ? "already_claimed" : why && why.state !== "ready" ? "not_ready" : why?.expired ? "expired" : "unknown_capability");
		});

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
			await called({ business: a.business, request, operation: c.operation, call_sha256: requestDigest(r), claim });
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
		// The outcome, as executor.ts records a call's: its receipt and action.executed, which authority's finish reads.
		await tx(async (c) => {
			const receipt = newId("receipt");
			const result = { operation: "projects.create", answer: "effect", effect: null, trigger: "effect_confirmed", project: project.id, runner: runner.id, exceptions: [...a.exceptions] };
			await c.query("insert into receipt (id, action_request, capability, result, recorded_at) values ($1, $2, $3, $4, $5)", [receipt, request, capability, result, iso()]);
			await c.query(`select append_event($2, 'action.executed', $1, $3, ${policy}, $4)`, [cfg.entity, newId("event"), a.business, { action_request: request, capability, receipt, trigger: "effect_confirmed" }]);
		});
		return { ok: true, project: project.id, runner: runner.id };
	};
}
export type ProjectMaker = ReturnType<typeof projectMaker>;
