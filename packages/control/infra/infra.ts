// Infrastructure change plans on Postgres (build plan PR-09b, gate G-55). packages/core/infra decides every rule. This
// module loads what a rule needs, runs it, and writes the outcome and its event in one transaction, as office_control.
// The plan's cost goes through the authority path as an `infra.change` request: its spend approver is routed by the
// reserved amount and treasury reserves it there. The board's two of three, the S1 review, the infra grant, the
// executor's result and the daily expiry are here (docs/spec/16-objectives-and-delivery.md#infrastructure-changes).
//
// Lock order: every transaction calls lock_chain_heads() before it locks or writes a row, as authority and treasury do.
import type pg from "pg";
import type { DecisionOutcome } from "../../core/authority/decision.ts";
import type { Blocker } from "../../core/authority/hold.ts";
import { ROLE_TITLES, type RoleTitle } from "../../core/authority/kinds.ts";
import { approveS1, type BoardPolicy, type BoardReview, type BoardState, boardState, type S1Refusal, type Vote, type VoteRefusal, voteRefusal } from "../../core/infra/board.ts";
import { type Applied, type Applier, type ApplyCall, applyChange, type ChangeRefusal, changeRefusal, type GrantRefusal, grantRefusal, type InfraGrant, type Recheck, type Target } from "../../core/infra/grant.ts";
import { type Actor, apiVersionOf, type Change, type ChangePlan, type ChangePlanBody, nextState, type PlanField, type PlannedResource, type PlanState, type PlanStep, parsePlan, planDigest, type TemplateRef, templateSha } from "../../core/infra/plan.ts";
import { type InfraVersion, infraVersion } from "../library/library.ts";
import type { Digest } from "../../core/authority/digest.ts";
import { OPEN, type TicketState } from "../../core/tickets/tickets.ts";
import { type ActionRequestId, type BusinessId, type CeilingId, type ChangePlanId, type LegalEntityId, newId, type ReservationId, type RoleId, type TaskId, type TicketId } from "../../core/ids.ts";
import type { Instant, ReservationKey } from "../../core/treasury/keys.ts";
import type { Category } from "../../core/treasury/policy.ts";
import { type RecheckResult, recheck } from "../../core/treasury/treasury.ts";
import type { Authority, Result } from "../authority/authority.ts";
import { stateOn, treasury } from "../treasury/treasury.ts";

export type Refusal = "invalid_plan" | "wrong_entity" | "unknown_role" | "unknown_plan" | "wrong_state" | "no_request" | "no_delegation" | "unknown_ticket" | "in_flight" | "recheck_failed" | "template_unavailable" | VoteRefusal | S1Refusal | GrantRefusal | ChangeRefusal;
export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: Refusal | Exclude<Result<never>, { ok: true }>["reason"]; treasury?: string; blockers?: Blocker[]; recheck?: RecheckResult };

export type Config = {
	pool: pg.Pool;
	entity: LegalEntityId;
	authority: Authority;
	// The operating policy's `review_board` section.
	board: BoardPolicy;
	// The control plane's time zone, an IANA name, as the operating loop takes it. The S1 review is due one business
	// day later there.
	tz: string;
};

// The executor's change port (L45): /infra/apply runs one change through the executor's Azure applier, and
// /infra/reconcile looks up each change whose call never answered, with the deployments manifest's landing bound.
export type Reconciled = { call: ApplyCall; outcome: "succeeded" | "failed"; receipt: string } | { call: ApplyCall; outcome: "withdrawn" | "running" | "may_land" };
export type InfraPort = {
	apply(call: ApplyCall): Promise<Applied>;
	reconcile(attempts: readonly { call: ApplyCall; started_at: number }[]): Promise<readonly Reconciled[]>;
};

export type Ballot = { vote: "approve" } | { vote: "reject"; checks: readonly [string, ...string[]] } | { vote: "return"; fields: readonly [PlanField, ...PlanField[]] };

// What the board's record of one plan shows: the plan, how it was approved, the request treasury reserved under, the
// delegation and each result the executor's applier returned.
export type BoardRecord = {
	plan: ChangePlan & { state: PlanState };
	votes: readonly Vote[];
	review: BoardReview | null;
	request: ActionRequestId | null;
	reservations: readonly ReservationId[];
	grant: InfraGrant | null;
	results: readonly { resource: string; change: string; receipt: string; outcome: "succeeded" | "failed"; applied_at: Instant }[];
};

class Refused extends Error {
	readonly reason: Refusal;
	constructor(reason: Refusal) {
		super(reason);
		this.reason = reason;
	}
}
const refuse = (reason: Refusal): never => {
	throw new Refused(reason);
};

type Row = Record<string, unknown>;
type Db = pg.PoolClient;
const iso = (d: Date | string) => new Date(d).toISOString() as Instant;

// L48: a resource that names an `infra` library template names an approved version of the entity's, the company's or
// the plan's own business's, by the SHA-256 the version pins, with a value for exactly its parameters.
type TemplateRefusal = "unknown_template" | "template_not_approved" | "template_mismatch" | "wrong_variables";
// A removal deploys nothing. It needs only the api-version its template names for the resource's type, so the version that
// made the resource serves after it was replaced or withdrawn.
const usable = (x: { change: Change }, v: InfraVersion): boolean => (x.change === "remove" ? v.status !== "draft" : v.status === "approved");
function templateProblem(x: PlannedResource, ref: TemplateRef, v: InfraVersion | undefined, business: BusinessId | null): TemplateRefusal | null {
	if (!v || (v.business !== null && v.business !== business)) return "unknown_template";
	if (!usable(x, v)) return "template_not_approved";
	if (x.change === "remove" && !apiVersionOf(v.template, x.id)) return "template_mismatch";
	if (v.sha256 !== ref.sha256 || templateSha(v.template) !== ref.sha256) return "template_mismatch";
	return Object.keys(ref.variables).sort().join() === [...v.variables].sort().join() ? null : "wrong_variables";
}

export function infra(cfg: Config) {
	const { pool, entity } = cfg;
	const t = treasury(pool, entity);

	async function run<T>(body: (c: Db) => Promise<T>): Promise<Outcome<T>> {
		const c = await pool.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
			const value = await body(c);
			await c.query("commit");
			return { ok: true, value };
		} catch (e) {
			await c.query("rollback");
			if (e instanceof Refused) return { ok: false, reason: e.reason };
			throw e;
		} finally {
			c.release();
		}
	}

	const one = async (c: Db | pg.Pool, sql: string, values: unknown[]): Promise<Row | undefined> => (await c.query(sql, values)).rows[0];

	async function append(c: Db, type: string, business: BusinessId | null, payload: object, role: RoleId | null): Promise<void> {
		const p = await one(c, "select id from policy_version where entity = $1 order by version desc limit 1", [entity]);
		if (!p) refuse("wrong_entity");
		await c.query("select append_event($1, $2, $3, $4, $5, $6, $7)", [newId("event"), type, entity, business, (p as Row).id, payload, role]);
	}

	async function actor(c: Db | pg.Pool, role: RoleId): Promise<Actor & { business: BusinessId | null }> {
		const r = await one(c, "select name, business from role where id = $1", [role]);
		if (!r || !(ROLE_TITLES as readonly unknown[]).includes(r.name)) return refuse("unknown_role");
		return { role, title: r.name as RoleTitle, business: (r.business as BusinessId | null) ?? null };
	}

	// A board seat votes, the CEO approves on the S1 path, and an issuer grants, each under the role's own owner-signed
	// `infra` delegation. The plan's spend approver decides under `spend`, through authority (decision D3).
	async function infraDelegated(c: Db, role: RoleId): Promise<void> {
		const d = await one(c, "select revoked from delegation where role = $1 and kind = 'infra' order by version desc limit 1", [role]);
		if (!d || d.revoked) return refuse("no_delegation");
	}

	async function load(c: Db | pg.Pool, plan: ChangePlanId, lock = false): Promise<ChangePlan & { state: PlanState }> {
		const r = await one(c, `select p.*, r.name as title from change_plan p join role r on r.id = p.requester where p.id = $1 and p.entity = $2${lock ? " for update of p" : ""}`, [plan, entity]);
		if (!r) return refuse("unknown_plan");
		return { id: plan, requester: { role: r.requester as RoleId, title: r.title as RoleTitle }, digest: r.digest as Digest, body: r.body as ChangePlanBody, state: r.state as PlanState };
	}

	// Move the plan one lifecycle step, from the state it was loaded in.
	async function step(c: Db, p: { id: ChangePlanId; state: PlanState }, s: PlanStep): Promise<PlanState> {
		const to = nextState(p.state, s) ?? refuse("wrong_state");
		const r = await c.query("update change_plan set state = $3 where id = $1 and state = $2", [p.id, p.state, to]);
		if (r.rowCount !== 1) refuse("wrong_state");
		return to;
	}

	const voteOf = (r: Row): Vote => {
		const base = { plan: r.plan as ChangePlanId, digest: r.digest as Digest, role: r.role as RoleId, title: r.title as RoleTitle, at: iso(r.voted_at as Date) };
		return r.vote === "approve" ? { ...base, vote: "approve" } : r.vote === "reject" ? { ...base, vote: "reject", checks: r.checks as [string, ...string[]] } : { ...base, vote: "return", fields: r.fields as [PlanField, ...PlanField[]] };
	};
	const votesOf = async (c: Db | pg.Pool, p: ChangePlan) => (await c.query("select * from change_vote where plan = $1 and digest = $2 order by voted_at, title", [p.id, p.digest])).rows.map(voteOf);

	// The plan's live infra.change request: the latest one for this digest that is not dead.
	const requestOf = async (c: Db | pg.Pool, p: Pick<ChangePlan, "id" | "digest">) =>
		(await one(c, "select id, state from action_request where action ->> 'kind' = 'infra.change' and action ->> 'plan' = $1 and action ->> 'plan_digest' = $2 and state not in ('rejected', 'returned', 'expired') order by id desc limit 1", [p.id, p.digest])) as
			| { id: ActionRequestId; state: string }
			| undefined;

	// A role writes a plan. control submits its cost as an infra.change request that brings the new plan, whose spend
	// approver is routed by the amount treasury will reserve. Authority checks the plan's digest against its body and
	// stores it in the transaction that records the request, so a request authority refuses leaves no plan. The board
	// votes on the plan meanwhile.
	async function submit(r: { requester: RoleId; task: TaskId; plan: unknown; category: Category; ceilings?: readonly CeilingId[]; at: Instant }) {
		const parsed = parsePlan(r.plan);
		if (!parsed.ok) return { ok: false as const, reason: "invalid_plan" as const, errors: parsed.errors };
		const body = parsed.value;
		if (body.entity !== entity) return { ok: false as const, reason: "wrong_entity" as const };
		for (const x of body.resources) {
			const why = x.template && templateProblem(x, x.template, await infraVersion(pool, entity, x.template.item, x.template.version), body.business);
			if (why) return { ok: false as const, reason: why };
		}
		const id = newId("change_plan") as ChangePlanId;
		const digest = planDigest(body);
		const draft = { kind: "infra.change", entity, business: body.business, plan: id, category: r.category, ceilings: r.ceilings ?? [], expires_at: body.expires_at };
		const req = await cfg.authority.submit({ requester: r.requester, task: r.task, draft, at: r.at }, { id, digest, body });
		if (!req.ok) return req;
		return { ok: true as const, value: { plan: id, digest, request: req.value.request, approvers: req.value.approvers } };
	}

	// One seat votes on the plan's digest. Two approvals of the board's three seats approve it, and its requester never
	// votes (SOD-10). Once two approvals cannot be reached, the plan is returned with the named fields or rejected.
	async function vote(r: { plan: ChangePlanId; by: RoleId; ballot: Ballot; at: Instant }): Promise<Outcome<BoardState>> {
		return run(async (c) => {
			const p = await load(c, r.plan, true);
			if (p.state !== "submitted") return refuse("wrong_state");
			const who = await actor(c, r.by);
			const v = { ...r.ballot, plan: p.id, digest: p.digest, role: who.role, title: who.title, at: r.at } as Vote;
			const earlier = await votesOf(c, p);
			const why = voteRefusal(p, v, earlier, cfg.board);
			if (why) return refuse(why);
			await infraDelegated(c, who.role);
			await c.query("insert into change_vote (plan, digest, role, title, vote, checks, fields, voted_at) values ($1, $2, $3, $4, $5, $6, $7, $8)", [
				p.id,
				p.digest,
				v.role,
				v.title,
				v.vote,
				v.vote === "reject" ? v.checks : null,
				v.vote === "return" ? v.fields : null,
				r.at,
			]);
			const board = boardState(p, [...earlier, v], cfg.board);
			await append(c, "change.voted", p.body.business, { plan: p.id, digest: p.digest, vote: v.vote, board: board.state, ...(v.vote === "approve" ? {} : v.vote === "reject" ? { checks: v.checks } : { fields: v.fields }) }, v.role);
			if (board.state === "approved") {
				await step(c, p, "approve");
				await append(c, "change.approved", p.body.business, { plan: p.id, digest: p.digest, via: "board", votes: board.votes.map((x) => x.role) }, v.role);
			} else if (board.state !== "pending") await step(c, p, board.state === "rejected" ? "reject" : "return");
			return board;
		});
	}

	// The S1 path: the CEO, who did not request the plan, approves alone a plan that cites an open S1 ticket. The board's
	// review is due one business day later in the control plane's time zone. A ticket is open in the states board's S1
	// rules call open (core/tickets OPEN), so a closed, duplicate or won't-fix ticket opens no S1 path.
	async function approveIncident(r: { plan: ChangePlanId; by: RoleId; at: Instant }): Promise<Outcome<BoardReview>> {
		return run(async (c) => {
			const p = await load(c, r.plan, true);
			if (p.state !== "submitted") return refuse("wrong_state");
			const who = await actor(c, r.by);
			const ticket = p.body.incident ?? refuse("other_incident");
			const k = await one(c, "select t.severity, t.business, t.state from ticket t join business b on b.id = t.business where t.id = $1 and b.entity = $2", [ticket, entity]);
			if (!k) return refuse("unknown_ticket");
			const s1 = approveS1(p, who, { ticket, business: k.business as BusinessId, severity: String(k.severity), open: OPEN.includes(k.state as TicketState) }, r.at, cfg.tz);
			if (!s1.ok) return refuse(s1.reason);
			await infraDelegated(c, who.role);
			const review = s1.review;
			await c.query("insert into change_review (plan, ticket, approved_by, opened_at, due_at) values ($1, $2, $3, $4, $5)", [p.id, review.ticket, review.approved_by, review.opened_at, review.due_at]);
			await step(c, p, "approve");
			await append(c, "change.approved", p.body.business, { plan: p.id, digest: p.digest, via: "s1", ticket: review.ticket }, who.role);
			await append(c, "change.review_opened", p.body.business, { plan: p.id, ticket: review.ticket, due_at: review.due_at }, who.role);
			return review;
		});
	}

	// Treasury reserves the plan's cost through the authority path, which refuses until the board approved the plan and
	// the routed spend approver approved the request. A retry after a crash finds the request ready and moves the plan.
	const liveRequest = (plan: ChangePlanId) => run(async (c) => (await requestOf(c, await load(c, plan))) ?? refuse("no_request"));

	async function reserve(r: { plan: ChangePlanId; at: Instant }): Promise<Outcome<{ request: ActionRequestId; reservation: ReservationId | null }>> {
		const found = await liveRequest(r.plan);
		if (!found.ok) return found;
		const q = found.value;
		const reserved = q.state === "ready" ? null : await cfg.authority.reserve({ request: q.id, at: r.at });
		if (reserved && !reserved.ok) return reserved;
		return run(async (c) => {
			const now = await load(c, r.plan, true);
			if (now.state !== "reserved") await step(c, now, "reserve");
			return { request: q.id, reservation: reserved?.value.reservation ?? null };
		});
	}

	// control's minute: each plan the board approved is reserved once its spend is, so its GM can delegate it. A refusal,
	// such as too little free cash, leaves it for the next minute, until the plan expires.
	async function reserveApproved(r: { at: Instant }): Promise<{ reserved: ChangePlanId[]; refused: { plan: ChangePlanId; reason: string }[] }> {
		const out = { reserved: [] as ChangePlanId[], refused: [] as { plan: ChangePlanId; reason: string }[] };
		const due = await pool.query(
			`select distinct p.id from change_plan p join action_request q on q.action ->> 'kind' = 'infra.change' and q.action ->> 'plan' = p.id and q.action ->> 'plan_digest' = p.digest
			where p.entity = $1 and p.state = 'approved' and q.state in ('approved', 'ready') order by p.id`,
			[entity],
		);
		for (const { id } of due.rows) {
			const x = await reserve({ plan: id, at: r.at });
			if (x.ok) out.reserved.push(id);
			else out.refused.push({ plan: id, reason: x.reason });
		}
		return out;
	}

	// A GM or director delegates a venture's reserved plan to a named worker, and the CEO company hosting's: the infra
	// grant, scoped to exactly the plan's region and resources, with an expiry no later than the plan's. The issuer acts
	// under its own owner-signed `infra` delegation.
	async function delegate(r: { plan: ChangePlanId; by: RoleId; worker: RoleId; expires_at: Instant; at: Instant }): Promise<Outcome<InfraGrant>> {
		return run(async (c) => {
			const p = await load(c, r.plan, true);
			const by = await actor(c, r.by);
			const worker = await actor(c, r.worker);
			const g: InfraGrant = { plan: p.id, digest: p.digest, worker: r.worker, scope: { region: p.body.region, resources: p.body.resources }, issued_by: r.by, issued_at: r.at, expires_at: r.expires_at };
			const active = (await c.query("select distinct name from role")).rows.map((x) => x.name as RoleTitle);
			const why = grantRefusal(p, p.state, by, worker, g, active);
			if (why) return refuse(why);
			// A worker acts for its own business alone, and company hosting's worker for none.
			if (worker.business !== p.body.business) return refuse("not_a_worker");
			await infraDelegated(c, r.by);
			await c.query("insert into infra_grant (plan, digest, worker, region, resources, issued_by, issued_at, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8)", [
				g.plan,
				g.digest,
				g.worker,
				g.scope.region,
				JSON.stringify(g.scope.resources),
				g.issued_by,
				g.issued_at,
				g.expires_at,
			]);
			await step(c, p, "delegate");
			await append(c, "change.delegated", p.body.business, { plan: p.id, digest: p.digest, worker: g.worker, region: g.scope.region, resources: g.scope.resources.map((x) => x.id), expires_at: g.expires_at }, r.by);
			return g;
		});
	}

	const grantOf = (r: Row): InfraGrant => ({
		plan: r.plan as ChangePlanId,
		digest: r.digest as Digest,
		worker: r.worker as RoleId,
		scope: { region: String(r.region), resources: r.resources as InfraGrant["scope"]["resources"] },
		issued_by: r.issued_by as RoleId,
		issued_at: iso(r.issued_at as Date),
		expires_at: iso(r.expires_at as Date),
	});

	// Treasury's recheck of every reservation of the plan's request, on this transaction's connection
	// (docs/spec/05-treasury.md#recheck-before-execution). A reservation that is no longer open, or a cost with no
	// reservation, gives unknown_reservation. A plan that costs nothing has nothing to recheck.
	async function recheckAll(c: Db, request: ActionRequestId, at: Instant): Promise<RecheckResult> {
		const held = (await c.query("select id from reservation where action_request = $1", [request])).rows.map((x) => x.id as ReservationKey);
		if (!held.length) return Number((await one(c, "select action ->> 'amount_cents' as cents from action_request where id = $1", [request]))?.cents) > 0 ? "unknown_reservation" : "ok";
		const { state, policy } = await stateOn(c, entity, at);
		const out = held.map((id) => recheck(state, policy, id, at));
		return out.includes("unknown_reservation") ? "unknown_reservation" : (out.find((x) => x !== "ok") ?? "ok");
	}

	// The executor's applier changes one resource for a worker. Only a live grant of the worker's own, on a delegated
	// plan, that lists the resource with that change and size reaches the applier, and only while authority.blockers
	// finds nothing that would stop a capability (G-20): an owner stop, hold or write freeze over the plan's business, a
	// spend approval past its expiry or under a revoked `spend` delegation, or an issuer whose `infra` delegation is
	// revoked. Then, under the plan's row lock, a resource with an earlier call is refused in_flight: that call may still
	// land (G-16), or it succeeded, since a failed one fails the plan. Then treasury rechecks the plan's reservations: a
	// reservation no longer open fails the plan and frees the rest, and a stale feed, open suspense or cash below
	// commitments leaves it delegated for a retry. The change is in flight from a row that commits before the call, while
	// the plan is still delegated, so the daily run leaves the plan and its cost alone until the result is recorded. The
	// result is recorded once per resource, and once every listed resource succeeded the plan is applied; a failure fails
	// it and frees its cost.
	async function apply(r: { worker: RoleId; target: Target; applier: Applier; at: Instant }): Promise<Outcome<{ plan: ChangePlanId; receipt: string; outcome: "succeeded" | "failed"; state: PlanState }>> {
		const grants = (await pool.query("select g.* from infra_grant g join change_plan p on p.id = g.plan where g.worker = $1 and p.entity = $2 and p.state = 'delegated'", [r.worker, entity])).rows.map(grantOf);
		const covered = changeRefusal(r.worker, r.target, grants, r.at);
		if (!covered.ok) return covered;
		const { grant } = covered;
		// L48: the template the resource names, read again from the library and handed over with the call. A version
		// withdrawn since the board's approval, or one whose template no longer hashes to the plan's SHA-256, is not.
		const ref = grant.scope.resources.find((x) => x.id === r.target.resource)?.template;
		const v = ref && (await infraVersion(pool, entity, ref.item, ref.version));
		if (ref && (!v || !(usable(r.target, v) || v.status === "deprecated") || templateSha(v.template) !== ref.sha256)) return { ok: false, reason: "template_unavailable" };
		const q = await requestOf(pool, { id: grant.plan, digest: grant.digest });
		if (!q) return { ok: false, reason: "no_request" };
		const stopped = await cfg.authority.blockers({ request: q.id, issuer: grant.issued_by }, r.at);
		if (!stopped.ok) return stopped;
		if (stopped.value.length) return { ok: false, reason: "blocked", blockers: stopped.value };
		// Treasury's recheck under the plan's row lock. A reservation that is no longer open fails the plan.
		const rechecked = async (c: Db, p: ChangePlan & { state: PlanState }, at: Instant): Promise<RecheckResult> => {
			const checked = await recheckAll(c, q.id, at);
			if (checked === "unknown_reservation") {
				await step(c, p, "fail");
				await append(c, "change.failed", p.body.business, { plan: p.id, digest: p.digest, resource: r.target.resource, recheck: checked }, r.worker);
			}
			return checked;
		};
		const started = await run(async (c) => {
			const p = await load(c, grant.plan, true);
			if (p.state !== "delegated") return refuse("no_delegation");
			if (await one(c, "select from change_attempt where plan = $1 and resource = $2 and withdrawn_at is null", [p.id, r.target.resource])) return refuse("in_flight");
			const money = await rechecked(c, p, r.at);
			if (money === "ok") await c.query("insert into change_attempt (plan, resource, started_at) values ($1, $2, $3) on conflict (plan, resource) do update set started_at = excluded.started_at, withdrawn_at = null", [p.id, r.target.resource, r.at]);
			return money;
		});
		if (!started.ok) return started;
		if (started.value === "unknown_reservation") {
			const freed = await free(grant.plan, r.at);
			if (!freed.ok) return freed;
		}
		if (started.value !== "ok") return { ok: false, reason: "recheck_failed", recheck: started.value };
		// PR-12h: the applier runs this before each provider call that changes anything, so a hold, a stop or a release
		// placed since the checks above stops the call. It is authority.blockers and treasury's recheck again, on a plan
		// still delegated, at the applier's time of the call. A change it stopped never went, so it is withdrawn and a retry
		// may call; so is one whose check threw, since the check comes before the call it guards. An applier that throws
		// otherwise may have called, so its change stays in flight until reconciliation records the result.
		let checkThrew = false;
		const check = async (at: Instant): ReturnType<Recheck> => {
			const again = await cfg.authority.blockers({ request: q.id, issuer: grant.issued_by }, at);
			if (!again.ok) throw new Error(`the check at the provider call was refused: ${again.reason}`);
			if (again.value.length) return { reason: "blocked", blockers: again.value };
			const still = await run(async (c) => {
				const p = await load(c, grant.plan, true);
				return p.state === "delegated" ? rechecked(c, p, at) : ("no_delegation" as const);
			});
			if (!still.ok) throw new Error(`the check at the provider call was refused: ${still.reason}`);
			if (still.value === "no_delegation") return { reason: "no_delegation" };
			return still.value === "ok" ? null : { reason: "recheck_failed", recheck: still.value };
		};
		const atCall: Recheck = (at = r.at) =>
			check(at).catch((e: unknown) => {
				checkThrew = true;
				throw e;
			});
		const withdraw = () => withdrawAttempt(grant.plan, r.target.resource, r.at);
		const done = await applyChange(r.applier, r.worker, r.target, [grant], r.at, atCall, v ? v.template : null).catch(async (e: unknown) => {
			if (checkThrew) await withdraw();
			throw e;
		});
		if (!done.ok) return done;
		if (done.applied.outcome === "refused") {
			await withdraw();
			const why = done.applied.refused;
			if (why.reason === "recheck_failed" && why.recheck === "unknown_reservation") {
				const freed = await free(grant.plan, r.at);
				if (!freed.ok) return freed;
			}
			return { ok: false, ...why };
		}
		return recordResult(done.plan, r.target, r.worker, done.applied, r.at);
	}

	// A change's result, from the applier's answer or from reconciliation's: recorded once per resource. Once every listed
	// resource succeeded the plan is applied; a failure fails it and frees its cost.
	async function recordResult(plan: ChangePlanId, target: Target, worker: RoleId, applied: { receipt: string; outcome: "succeeded" | "failed" }, at: Instant): Promise<Outcome<{ plan: ChangePlanId; receipt: string; outcome: "succeeded" | "failed"; state: PlanState }>> {
		const out = await run(async (c) => {
			const p = await load(c, plan, true);
			await c.query("insert into change_result (plan, resource, change, worker, receipt, outcome, applied_at) values ($1, $2, $3, $4, $5, $6, $7) on conflict (plan, resource) do nothing", [
				p.id,
				target.resource,
				target.change,
				worker,
				applied.receipt,
				applied.outcome,
				at,
			]);
			const results = (await c.query("select resource, receipt, outcome from change_result where plan = $1", [p.id])).rows;
			let state = p.state;
			if (p.state === "delegated" && applied.outcome === "failed") {
				state = await step(c, p, "fail");
				await append(c, "change.failed", p.body.business, { plan: p.id, digest: p.digest, resource: target.resource, receipt: applied.receipt }, worker);
			} else if (p.state === "delegated" && p.body.resources.every((x) => results.some((y) => y.resource === x.id && y.outcome === "succeeded"))) {
				state = await step(c, p, "apply");
				const q = await requestOf(c, p);
				await append(c, "change.applied", p.body.business, { plan: p.id, digest: p.digest, request: q?.id ?? null, receipts: results.map((y) => y.receipt).sort() }, worker);
			}
			return { plan: p.id, receipt: applied.receipt, outcome: applied.outcome, state };
		});
		if (!out.ok || out.value.state !== "failed") return out;
		const freed = await free(out.value.plan, at);
		return freed.ok ? out : freed;
	}

	// control's minute driver of the apply (L45, L48). First the executor reconciles each change whose call never
	// answered: it looks up the change's deployment by the name its idempotency key gives, and an ended one is recorded
	// as the applier's answer would have been, while one that can no longer land is withdrawn. Then each delegated plan
	// with a live grant, a resource still to apply and no change in flight is applied, one resource a minute, under the
	// grant's worker. Its applier is the executor's /infra/apply port, which apply's own checks reach only after the
	// stops and treasury's recheck let the call go, run again right before it hands the call over (PR-12h).
	async function drive(r: { port: InfraPort; at: Instant }): Promise<{ applied: { plan: ChangePlanId; resource: string; result: string }[]; reconciled: { plan: ChangePlanId; resource: string; outcome: string }[] }> {
		const open = (
			await pool.query(
				`select a.plan, a.resource, a.started_at, p.body, g.worker from change_attempt a join change_plan p on p.id = a.plan join infra_grant g on g.plan = a.plan
				where p.entity = $1 and a.withdrawn_at is null and not exists (select from change_result x where x.plan = a.plan and x.resource = a.resource) order by a.plan, a.resource`,
				[entity],
			)
		).rows;
		const reconciled: { plan: ChangePlanId; resource: string; outcome: string }[] = [];
		const targetOf = (body: ChangePlanBody, resource: string): Target => {
			const x = body.resources.find((y) => y.id === resource)!;
			return { resource: x.id, change: x.change, size: x.size };
		};
		if (open.length) {
			const calls: { call: ApplyCall; started_at: number }[] = [];
			for (const a of open) {
				const t = targetOf(a.body, a.resource);
				// A removal is looked up by its resource, with the api-version its template names.
				const ref = t.change === "remove" ? (a.body as ChangePlanBody).resources.find((y) => y.id === a.resource)!.template : undefined;
				const v = ref && (await infraVersion(pool, entity, ref.item, ref.version));
				calls.push({ call: { ...t, region: a.body.region, idempotency_key: `${a.plan}:${t.resource}:${t.change}`, template: ref && v ? { ...ref, body: v.template } : null }, started_at: new Date(a.started_at).getTime() });
			}
			for (const s of await r.port.reconcile(calls)) {
				const a = open.find((x) => `${x.plan}:${x.resource}:${targetOf(x.body, x.resource).change}` === s.call.idempotency_key);
				if (!a) continue;
				if (s.outcome === "succeeded" || s.outcome === "failed") {
					const done = await recordResult(a.plan, targetOf(a.body, a.resource), a.worker, { receipt: s.receipt, outcome: s.outcome }, r.at);
					if (!done.ok) throw new Error(`reconciling ${a.plan} ${a.resource}: ${done.reason}`);
				} else if (s.outcome === "withdrawn")
					await withdrawAttempt(a.plan, a.resource, r.at);
				reconciled.push({ plan: a.plan, resource: a.resource, outcome: s.outcome });
			}
		}
		const due = (
			await pool.query(
				`select p.id, p.body, g.worker from change_plan p join infra_grant g on g.plan = p.id where p.entity = $1 and p.state = 'delegated' and g.issued_at <= $2 and $2 < g.expires_at and not ${inFlight("p.id")} order by p.id`,
				[entity, r.at],
			)
		).rows;
		const applier: Applier = {
			async apply(call, recheck) {
				const refused = await recheck();
				return refused ? { outcome: "refused", refused } : r.port.apply(call);
			},
		};
		// One plan's refusal or a lost answer stops none after it: a change whose answer was lost stays in flight for the
		// next minute's reconciliation.
		const applied: { plan: ChangePlanId; resource: string; result: string }[] = [];
		for (const p of due) {
			const results = (await pool.query("select resource from change_result where plan = $1 and outcome = 'succeeded'", [p.id])).rows.map((x) => x.resource as string);
			const next = (p.body as ChangePlanBody).resources.find((x) => !results.includes(x.id));
			if (!next) continue;
			const result = await apply({ worker: p.worker, target: { resource: next.id, change: next.change, size: next.size }, applier, at: r.at }).then(
				(o) => (o.ok ? `${o.value.outcome}, plan ${o.value.state}` : `refused ${o.reason}`),
				(e: unknown) => `no answer: ${e instanceof Error ? e.message : String(e)}`,
			);
			applied.push({ plan: p.id, resource: next.id, result });
		}
		return { applied, reconciled };
	}

	// A change in flight on a plan: the applier was called for a resource and its result is not recorded yet.
	const inFlight = (plan: string) => `exists (select from change_attempt a where a.plan = ${plan} and a.withdrawn_at is null and not exists (select from change_result x where x.plan = a.plan and x.resource = a.resource))`;
	const IN_FLIGHT = inFlight("$1");
	// A change that never went, or never landed, is withdrawn, so a retry may call. One with a recorded result stays.
	const withdrawAttempt = (plan: ChangePlanId, resource: string, at: Instant) =>
		pool.query("update change_attempt a set withdrawn_at = $3 where plan = $1 and resource = $2 and withdrawn_at is null and not exists (select from change_result x where x.plan = a.plan and x.resource = a.resource)", [plan, resource, at]);

	// A failed or expired plan frees its cost: treasury releases each open reservation of its infra.change requests,
	// the latest month first so a subscription stops, each under its own key so a retry releases what is left. A plan
	// with a resource that already changed keeps its cost, since that resource still costs money, and so does a plan
	// with a change in flight until its result is recorded.
	async function free(plan: ChangePlanId, at: Instant): Promise<Outcome<null>> {
		const open = await pool.query(
			`select r.id from reservation r join action_request q on q.id = r.action_request
			where q.action ->> 'kind' = 'infra.change' and q.action ->> 'plan' = $1 and r.state = 'open'
			and not exists (select from change_result x where x.plan = $1 and x.outcome = 'succeeded') and not ${IN_FLIGHT} order by r.month desc nulls last`,
			[plan],
		);
		for (const { id } of open.rows) {
			const o = await t.release({ key: `${plan}/free/${id}`, reservation: id, at });
			if (o.kind === "rejected") return { ok: false, reason: "treasury_rejected", treasury: o.reason };
			// A key treasury has seen whose reservation is still open is a release it refused before: still refused.
			if (o.kind === "duplicate" && (await one(pool, "select from reservation where id = $1 and state = 'open'", [id]))) return { ok: false, reason: "treasury_rejected", treasury: "refused_before" };
		}
		return { ok: true, value: null };
	}

	// control's daily run: each plan whose expiry passed before it was applied moves to expired, unless a change of it
	// is in flight, and each failed or expired plan frees its cost. It returns the plans it expired, so a second run
	// returns none. A plan whose call never answered waits for its result, which the executor's reconciliation records.
	async function expire(r: { at: Instant }): Promise<Outcome<ChangePlanId[]>> {
		const due = await pool.query("select id from change_plan where entity = $1 and state in ('submitted', 'approved', 'reserved', 'delegated') and (body ->> 'expires_at')::timestamptz <= $2 order by id", [entity, r.at]);
		const expired: ChangePlanId[] = [];
		for (const { id } of due.rows) {
			const moved = await run(async (c) => {
				const p = await load(c, id, true);
				if (nextState(p.state, "expire") === null || Date.parse(p.body.expires_at) > Date.parse(r.at)) return false;
				// Under the plan's row lock, which apply takes to start a change, so no change starts after this check.
				if ((await one(c, `select ${IN_FLIGHT} as busy`, [p.id]))?.busy) return false;
				await step(c, p, "expire");
				await append(c, "change.expired", p.body.business, { plan: p.id, digest: p.digest, expires_at: p.body.expires_at }, null);
				return true;
			});
			if (!moved.ok) return moved;
			if (moved.value) expired.push(id);
		}
		const ended = await pool.query(
			`select distinct p.id from change_plan p join action_request q on q.action ->> 'kind' = 'infra.change' and q.action ->> 'plan' = p.id
			join reservation r on r.action_request = q.id where p.entity = $1 and p.state in ('failed', 'expired') and r.state = 'open' order by p.id`,
			[entity],
		);
		// In id order, as plans expire. A refused release means treasury's state disagrees with its rows, so the run stops
		// there: later plans keep their cost, nothing is recorded, and the watchdog records the run missed.
		for (const { id } of ended.rows) {
			const freed = await free(id, r.at);
			if (!freed.ok) return freed;
		}
		return { ok: true, value: expired };
	}

	// The board's record of a plan, which links to the executor's result.
	async function record(plan: ChangePlanId): Promise<Outcome<BoardRecord>> {
		return run(async (c) => {
			const p = await load(c, plan);
			const rv = await one(c, "select * from change_review where plan = $1", [plan]);
			const q = await requestOf(c, p);
			const g = await one(c, "select * from infra_grant where plan = $1", [plan]);
			return {
				plan: p,
				votes: await votesOf(c, p),
				review: rv ? { plan, ticket: rv.ticket as TicketId, approved_by: rv.approved_by as RoleId, opened_at: iso(rv.opened_at as Date), due_at: iso(rv.due_at as Date) } : null,
				request: q?.id ?? null,
				reservations: q ? (await c.query("select id from reservation where action_request = $1 order by month nulls first", [q.id])).rows.map((x) => x.id as ReservationId) : [],
				grant: g ? grantOf(g) : null,
				results: (await c.query("select resource, change, receipt, outcome, applied_at from change_result where plan = $1 order by resource", [plan])).rows.map((x) => ({ ...(x as BoardRecord["results"][number]), applied_at: iso(x.applied_at) })),
			};
		});
	}

	// The routed spend approver decides the plan's request through authority, as for any request.
	const decideSpend = async (r: { plan: ChangePlanId; approver: RoleId; outcome: DecisionOutcome; at: Instant }) => {
		const q = await liveRequest(r.plan);
		return q.ok ? cfg.authority.decide({ request: q.value.id, approver: r.approver, outcome: r.outcome, at: r.at }) : q;
	};

	return { submit, vote, approveIncident, decideSpend, reserve, reserveApproved, delegate, apply, drive, expire, record };
}

export type Infra = ReturnType<typeof infra>;
