// Provisioning plans and the subscription register on Postgres (build plan PR-12g, gates G-74 to G-76,
// docs/spec/18-venture-infrastructure.md). packages/core/provisioning decides every rule; this module loads what a rule
// needs, runs it, and writes the outcome and its event in one transaction as office_control. A step runs through its
// own path and none other: a change plan through infra's board, an owner exception through the owner's batch, a
// purchase through authority, and a configure step through its role's report.
//
// Lock order: every transaction calls lock_chain_heads() before it locks or writes a row, as authority and treasury do.
// A call into another module that opens its own transaction (infra.submit, treasury's release) runs outside ours.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { above } from "../../core/accountability/followups.ts";
import { ROLE_TITLES, type RoleTitle } from "../../core/authority/kinds.ts";
import type { Account } from "../../core/connector/account.ts";
import { type ConnectorState, nextMove, STEP_CONNECTORS } from "../../core/connector/lifecycle.ts";
import { NEW_MESSAGE_PROVIDER, parseManifest } from "../../core/connector/manifest.ts";
import type { ChangePlanBody } from "../../core/infra/plan.ts";
import { planDigest, removalPlan } from "../../core/infra/plan.ts";
import { type ActionRequestId, type BusinessId, type CeilingId, type ChangePlanId, type LegalEntityId, newId, type OwnerExceptionId, type ProvisioningPlanId, type ReservationId, type RoleId, type SubscriptionId, type TaskId } from "../../core/ids.ts";
import { check, type ItemKind, itemKind, type Limits, MAY_RENEW, nextSteps, parsePlan, type ProvisioningPlan, type ProvisioningStep, type StepState, teardownOrder, totals } from "../../core/provisioning/plan.ts";
import { addDays, addMonths, noticeDeadline, type Registered, review as reviewDay, type ReviewLimits, type SubscriptionState, termMonths } from "../../core/provisioning/subscription.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Category } from "../../core/treasury/policy.ts";
import { type CompanyRoles, LATEST_DECISION, orgOf } from "../accountability/accountability.ts";
import type { Infra } from "../infra/infra.ts";
import { loadLibrary, render } from "../compliance/library.ts";
import { dayOf, zoned } from "../loop/cycles.ts";
import { termsAllow } from "../research/terms.ts";
import type { taskControl } from "../tasks/tasks.ts";
import { monthDay, monthlyCents, treasury, within } from "../treasury/treasury.ts";

export const REVIEW_TASK_TYPE = "procurement.subscription_review";
// Whether the notice deadline renewed an active subscription with nobody deciding, and no role has decided on it since.
const UNDECIDED = (sub: string) => `coalesce((select d.payload ->> 'by' is null and d.payload ->> 'decision' = 'renew' from (${LATEST_DECISION(sub)}) d), false)`;
const WEEK_MS = 7 * 86_400_000;
// A sender address as mail_identity stores it (migration 0049): lower case, on a domain with a real top level.
const SENDER = /^[a-z0-9._%+-]+@([a-z0-9-]+\.)+([a-z]{2,}|xn--[a-z0-9-]+)$/;
// The vault secrets each provider's manifest in the connector registry names (`auth.secrets`), read once. A provider
// with no manifest, such as azure-containerapps, names none.
const REGISTRY = new URL("../../connectors/", import.meta.url);
let vaultSecrets: ReadonlyMap<string, readonly string[]> | undefined;
function secretsOf(provider: string): readonly string[] {
	vaultSecrets ??= new Map(
		readdirSync(REGISTRY)
			.map((d) => new URL(`${d}/manifest.json`, REGISTRY))
			.filter((f) => existsSync(f))
			.map((f) => {
				const m = parseManifest(JSON.parse(readFileSync(f, "utf8")));
				if (!m.ok) throw new Error(`${f.pathname}: ${m.errors.join("; ")}`);
				return [m.value.provider, m.value.auth.secrets] as const;
			}),
	);
	return vaultSecrets.get(provider) ?? [];
}

// A change plan's states that end it without its change.
const ENDED: readonly string[] = ["rejected", "returned", "failed", "expired"];

export type Config = {
	pool: pg.Pool;
	entity: LegalEntityId;
	// The control plane's IANA time zone: register days, review days and deadlines are local, as the loop's are.
	tz: string;
	infra: Pick<Infra, "submit">;
	tasks: Pick<ReturnType<typeof taskControl>, "open">;
	// The company's chain, as accountability reads it: the role above an undecided renewal's follow-up holder decides too.
	roles: CompanyRoles;
	// The operating policy's `provisioning` keys and treasury's forecast horizon.
	limits: Limits & ReviewLimits;
	// Whether the account an owner exception asked for exists at the provider its packet names, as the owner made it, and
	// which account that is. Production reads it with the provider's account read, through the executor's
	// /verify/account (L82 D1 a); tests use a fake.
	verify: (r: { plan: ProvisioningPlanId; step: string; business: BusinessId | null; provider: string; packet: unknown }) => Promise<{ verified: true; account: Account } | { verified: false; reason: string }>;
};

export type Refusal =
	| "invalid_plan"
	| "unknown_business"
	| "unknown_role"
	| "unknown_plan"
	| "unknown_step"
	| "wrong_kind"
	| "wrong_state"
	| "not_ready"
	| "step_mismatch"
	| "unknown_request"
	| "unknown_subscription"
	| "not_accountable"
	| "label_taken"
	| "not_winding_down"
	| (string & {});
export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: Refusal; problems?: readonly { step: string | null; code: string }[]; errors?: readonly string[] };
const refuse = <T>(reason: Refusal, extra: object = {}): Outcome<T> => ({ ok: false, reason, ...extra });

type StepRow = { step: string; kind: string; owner_role: RoleId; state: StepState; change_plan: ChangePlanId | null; owner_exception: OwnerExceptionId | null; action_request: ActionRequestId | null; subscription: SubscriptionId | null; teardown: string; removal_plan: ChangePlanId | null };
type Loaded = { id: ProvisioningPlanId; business: BusinessId | null; body: ProvisioningPlan; state: string; steps: Map<string, StepRow> };

export function provisioning(cfg: Config) {
	const { pool, entity, tz } = cfg;
	const day = (at: Instant) => dayOf(Date.parse(at), tz);

	// The body under the chain heads, in its own transaction, or in a savepoint of a caller's open one, such as a tool
	// call's (G-70: after its agent.tool_called row), whose rows it then commits with, or not at all.
	async function tx<T>(body: (c: pg.ClientBase) => Promise<T>, db?: pg.ClientBase): Promise<T> {
		const c = db ?? (await pool.connect());
		const [open, keep, undo] = db ? ["savepoint provisioning", "release savepoint provisioning", "rollback to savepoint provisioning"] : ["begin", "commit", "rollback"];
		try {
			await c.query(open);
			await c.query("select lock_chain_heads()");
			const v = await body(c);
			await c.query(keep);
			return v;
		} catch (e) {
			await c.query(undo);
			throw e;
		} finally {
			if (!db) (c as pg.PoolClient).release();
		}
	}

	async function append(c: pg.ClientBase, type: string, business: string | null, payload: object): Promise<string> {
		const policy = (await c.query("select id from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.id;
		const id = newId("event");
		await c.query("select append_event($1, $2, $3, $4, $5, $6)", [id, type, entity, business, policy, payload]);
		return id;
	}

	async function load(c: pg.Pool | pg.ClientBase, plan: ProvisioningPlanId, lock = false): Promise<Loaded | null> {
		const p = (await c.query(`select id, business, body, state from provisioning_plan where id = $1 and entity = $2${lock ? " for update" : ""}`, [plan, entity])).rows[0];
		if (!p) return null;
		const steps = (await c.query("select * from provisioning_step where plan = $1", [plan])).rows as StepRow[];
		return { id: p.id, business: p.business, body: p.body, state: p.state, steps: new Map(steps.map((s) => [s.step, s])) };
	}
	const stepOf = (p: Loaded, id: string): ProvisioningStep | undefined => p.body.steps.find((s) => s.id === id);
	const states = (p: Loaded) => new Map([...p.steps].map(([k, v]) => [k, v.state]));

	// Whether `by` answers for a plan: its business's GM, or the Platform lead for a company plan. Company roles name no
	// entity, so the caller's own title decides, never a role looked up by title.
	const answersFor = async (by: RoleId, business: BusinessId | null, q: pg.Pool | pg.ClientBase = pool): Promise<boolean> =>
		Boolean((await q.query("select from role where id = $1 and name = $2 and business is not distinct from $3", [by, business ? "gm" : "platform_lead", business])).rowCount);

	// G-74: a plan is stored only when it parses, every check passes, its business's GM sends it (the Platform lead for a
	// company plan), and every step's role exists for the plan's business. Its owner exceptions then open at once if
	// nothing holds them. A plan is unique by its business and label: a retry of the same plan returns the stored one.
	// On a caller's open transaction, such as the GM's `submit` call's, it reads and writes only on that connection.
	async function accept(r: { by: RoleId; plan: unknown; at: Instant }, db?: pg.ClientBase): Promise<Outcome<{ plan: ProvisioningPlanId; committed_cents: number; owner_minutes: number }>> {
		const q = db ?? pool;
		const parsed = parsePlan(r.plan);
		if (!parsed.ok) return refuse("invalid_plan", { errors: parsed.errors });
		const body = parsed.value;
		const problems = check(body, cfg.limits);
		if (problems.length) return refuse(problems[0]!.code, { problems });
		const business = body.business === "company" ? null : (body.business as BusinessId);
		if (business && !(await q.query("select from business where id = $1 and entity = $2", [business, entity])).rowCount) return refuse("unknown_business");
		if (!(await answersFor(r.by, business, q))) return refuse("not_accountable");
		const roles = new Map<string, RoleId>();
		for (const title of new Set(body.steps.map((s) => s.owner_role.replaceAll("-", "_")))) {
			if (!ROLE_TITLES.includes(title as RoleTitle)) return refuse("unknown_role");
			const role = (await q.query("select id from role where name = $1 and (business = $2 or business is null) order by business nulls last, id limit 1", [title, business])).rows[0]?.id;
			if (!role) return refuse("unknown_role");
			roles.set(title, role);
		}
		// G-40 option (a): the move into Incubate checked the onboarding packet the venture's idea's latest pitch carried for
		// each new vendor (packages/control/research/incubate.ts). A plan's owner exception matches a pitched step by its
		// vendor's name or by the provider its draft manifest names, and is equal to a pitched step it matches in everything
		// but the plan's own id and needs.
		const carried = ({ id: _, needs: _n, ...rest }: ProvisioningStep) => JSON.parse(JSON.stringify(rest));
		const provider = (x: ProvisioningStep): unknown => (x.packet as { manifest?: { provider?: unknown } } | undefined)?.manifest?.provider;
		const pitchedFor = (s: ProvisioningStep, x: ProvisioningStep) => x.packet?.vendor === s.packet?.vendor || (typeof provider(x) === "string" && provider(x) === provider(s));
		const t = totals(body, cfg.limits);
		// The pitch, the stored plan and the terms reviews are read after the chain heads' lock, so a pitch or a terms
		// decision recorded while accept waits for it is seen.
		const accepted = await tx(async (c): Promise<Outcome<ProvisioningPlanId>> => {
			const pitch: { packets: Record<string, ProvisioningStep>; stack_budget_cents: string } | undefined =
				business ? (await c.query("select p.packets, p.stack_budget_cents from pitch p join idea i on i.id = p.idea where i.business = $1 order by p.id desc limit 1", [business])).rows[0] : undefined;
			const pitched: ProvisioningStep[] = Object.values(pitch?.packets ?? {});
			// The plan stored under this business and label, if any, and whether it is this same plan. A retry of a stored
			// plan skips these checks, which it passed when stored: a terms case reopened since then must not refuse the retry
			// that opens what a crash left unopened.
			const stored: { id: ProvisioningPlanId; same: boolean } | undefined = (
				await c.query("select id, body = $4::jsonb as same from provisioning_plan where entity = $1 and business is not distinct from $2 and label = $3", [entity, business, body.id, JSON.stringify(body)])
			).rows[0];
			const exceptions = business && !stored?.same ? body.steps.filter((s) => s.kind === "owner_exception") : [];
			// A pitched step is carried once: a second copy would open a second owner exception for one account.
			const carriedOnce = new Set<ProvisioningStep>();
			for (const s of exceptions) {
				const matches = pitched.filter((x) => pitchedFor(s, x));
				if (!matches.length) continue;
				const same = matches.filter((x) => isDeepStrictEqual(carried(x), carried(s)));
				if (!same.length) return refuse("pitch_packet_mismatch", { problems: [{ step: s.id, code: "pitch_packet_mismatch" }] });
				const once = same.find((x) => !carriedOnce.has(x));
				if (!once) return refuse("pitched_step_repeated", { problems: [{ step: s.id, code: "pitched_step_repeated" }] });
				carriedOnce.add(once);
			}
			// Every owner exception of a venture's plan cites a terms review that allows its packet, by the move into
			// Incubate's own check, so a step that renames its vendor away from the pitch still needs one.
			for (const s of exceptions)
				if (!(await termsAllow(c, entity, s.packet!.terms_case))) return refuse("packet_terms_not_allowed", { problems: [{ step: s.id, code: "packet_terms_not_allowed" }] });
			// The plan commits, to the forecast horizon, no more than the latest pitch set aside for the stack, whatever the
			// plan itself declares (docs/spec/18-venture-infrastructure.md#from-bill-of-materials-to-a-running-stack).
			if (pitch && t.committed_cents > Number(pitch.stack_budget_cents)) return refuse("over_pitch_stack_budget", { problems: [{ step: null, code: "over_pitch_stack_budget" }] });
			if (stored) return stored.same ? { ok: true, value: stored.id } : refuse("label_taken");
			const id = newId("provisioning_plan") as ProvisioningPlanId;
			await c.query("insert into provisioning_plan (id, business, entity, label, body, accepted_at) values ($1, $2, $3, $4, $5, $6)", [id, business, entity, body.id, JSON.stringify(body), r.at]);
			for (const s of body.steps) await c.query("insert into provisioning_step (plan, step, kind, owner_role) values ($1, $2, $3, $4)", [id, s.id, s.kind, roles.get(s.owner_role.replaceAll("-", "_"))]);
			await append(c, "provisioning.planned", business, { plan: id, label: body.id, by: r.by, committed_cents: t.committed_cents, monthly_cents: t.monthly_cents, owner_minutes: t.owner_minutes, owner_exceptions: t.owner_exceptions });
			return { ok: true, value: id };
		}, db);
		if (!accepted.ok) return accepted;
		const id = accepted.value;
		// On a retry this opens only what a crash before it left unopened.
		await advance({ plan: id, at: r.at }, db);
		return { ok: true, value: { plan: id, committed_cents: t.committed_cents, owner_minutes: t.owner_minutes } };
	}

	// The subscription a step's reservation made, if treasury reserved it: a change plan's through its infra.change
	// request, a purchase's through its own request.
	async function subscriptionOf(c: pg.ClientBase, s: StepRow): Promise<SubscriptionId | null> {
		const q = s.change_plan
			? "select r.subscription from reservation r join action_request q on q.id = r.action_request where q.action ->> 'kind' = 'infra.change' and q.action ->> 'plan' = $1 and r.subscription is not null limit 1"
			: "select subscription from reservation where action_request = $1 and subscription is not null limit 1";
		const ref = s.change_plan ?? s.action_request;
		return ref ? ((await c.query(q, [ref])).rows[0]?.subscription ?? null) : null;
	}

	// The renewal date of a subscription registered on `today`: the first end of a term, counted from its first month's
	// day, that falls after today (docs/spec/05-treasury.md#recurring-costs).
	const renewsAfter = (firstDay: string, minTermMonths: number, today: string): string => {
		const term = termMonths(minTermMonths);
		let k = 1;
		while (addMonths(firstDay, k * term) <= today) k++;
		return addMonths(firstDay, k * term);
	};
	const firstDayOf = async (c: pg.ClientBase, sub: SubscriptionId): Promise<string> => (await c.query(`select to_char(${monthDay("$1", "1")}, 'YYYY-MM-DD') as day`, [sub])).rows[0].day;

	// The register's fields, once, from the step that bought the subscription. Its term runs from its first month's day.
	async function register(c: pg.ClientBase, p: Loaded, s: StepRow, sub: SubscriptionId, at: Instant): Promise<void> {
		const step = stepOf(p, s.step)!;
		const source = s.change_plan
			? (await c.query("select body ->> 'provider' as vendor, body -> 'data' as data from change_plan where id = $1", [s.change_plan])).rows[0]
			: (await c.query("select action ->> 'vendor' as vendor, coalesce(action -> 'data_classes', '[]') as data from action_request where id = $1", [s.action_request])).rows[0];
		const today = day(at);
		const done = await c.query(
			`update subscription set owner_role = $2, vendor = $3, plan_name = $4, seats = 1, unit_cents = $5, billing_period = 'month', cancellation = $6, notice_days = $7,
				data_classes = $8, terms_case = $9, item_kind = $10, on_no_decision = $11, provisioning_plan = $12, step = $13, registered_at = $14, renews_on = $15, last_used_on = $16
			where id = $1 and registered_at is null`,
			[sub, s.owner_role, source.vendor, step.title, step.monthly_cents, step.cancellation, step.notice_days ?? 0, source.data, step.license_case ?? null, itemKind(step), step.on_no_decision ?? "cancel", p.id, s.step, at, renewsAfter(await firstDayOf(c, sub), step.min_term_months, today), today],
		);
		await c.query("update provisioning_step set subscription = $3 where plan = $1 and step = $2", [p.id, s.step, sub]);
		if (done.rowCount) await append(c, "subscription.registered", p.business, { subscription: sub, plan: p.id, step: s.step, item_kind: itemKind(step), on_no_decision: step.on_no_decision ?? "cancel" });
	}

	// A done step that makes its business's connector writes it approved in the same transaction, with the step's done
	// event as the evidence.
	async function finish(c: pg.ClientBase, p: Loaded, s: StepRow, state: "done" | "failed" | "blocked", reason: string | null, extra: object = {}): Promise<void> {
		await c.query("update provisioning_step set state = $3, reason = $4 where plan = $1 and step = $2", [p.id, s.step, state, reason]);
		s.state = state;
		const done = await append(c, state === "done" ? "provisioning.step_done" : "provisioning.step_failed", p.business, { plan: p.id, step: s.step, ...(reason ? { reason } : {}), ...extra });
		const provider = stepOf(p, s.step)?.connector;
		if (state === "done" && provider && p.business) await approveConnector(c, p.business, provider, done);
	}

	// docs/spec/03-domain-model.md#connector-lifecycle: the business's connector of the provider goes approved, unless it
	// has one already that is past proposed and not revoked. A provider with no call of its own moves on at once.
	async function approveConnector(c: pg.ClientBase, business: BusinessId, provider: string, evidence: string): Promise<void> {
		const had = (await c.query("select id, state from connector where business = $1 and provider = $2 and state <> 'revoked' order by state = 'proposed' limit 1 for update", [business, provider])).rows[0];
		if (had && had.state !== "proposed") return;
		const id = had?.id ?? newId("connector");
		if (had) await c.query("update connector set state = 'approved' where id = $1", [id]);
		else await c.query("insert into connector (id, business, provider, state) values ($1, $2, $3, 'approved')", [id, business, provider]);
		await append(c, "connector.transitioned", business, { connector: id, provider, from: "proposed", to: "approved", evidence });
		await move(c, { id, business, provider, state: "approved" }, false, evidence);
		// The executor loads the connector only once the vault holds every secret its manifest names, and only the owner
		// puts them there, so one owner exception asks for them by name, due a week after the step (L61 C).
		const secrets = secretsOf(provider);
		if (!secrets.length) return;
		const ox = newId("owner_exception") as OwnerExceptionId;
		const act = `${provider} connector ${id}: put its secrets in the vault under the connector's scope: ${secrets.join(", ")}.`;
		await c.query("insert into owner_exception (id, business, deadline, act) select $1, $2, at + interval '7 days', $3 from event where id = $4", [ox, business, act, evidence]);
		await append(c, "owner.exception_opened", business, { owner_exception: ox, act, connector: id, secrets });
	}

	// Each move the lifecycle allows from `landed`, one event each, naming the same evidence. `cleared`: the owner's clear
	// of the connector's vault exception, the evidence of a bootstrap provider's move to live (L74).
	async function move(c: pg.ClientBase, k: { id: string; business: BusinessId; provider: string; state: ConnectorState }, landed: boolean, evidence: string, cleared?: string): Promise<ConnectorState> {
		let from = k.state;
		for (let to = nextMove(k.provider, from, landed, cleared !== undefined); to; to = nextMove(k.provider, from, landed, cleared !== undefined)) {
			await c.query("update connector set state = $2 where id = $1", [k.id, to]);
			const why = to === "live" && STEP_CONNECTORS[k.provider]?.bootstrap && cleared ? cleared : evidence;
			await append(c, "connector.transitioned", k.business, { connector: k.id, provider: k.provider, from, to, evidence: why });
			from = to;
		}
		return from;
	}

	// The owner's clear of the vault exception a connector's step opened (L61 C), which records its bootstrap (L74).
	const CLEARED = `select x.id from event o join event x on x.entity = o.entity and x.type = 'owner.exception_cleared' and x.payload ->> 'owner_exception' = o.payload ->> 'owner_exception'
		where o.entity = $1 and o.type = 'owner.exception_opened' and o.payload ->> 'connector' = $2 and not (x.payload ? 'withdrawn') order by x.at, x.chain, x.seq limit 1`;

	// The first call at a connector that landed: a capability call whose request executed with its effect, or a preview
	// call whose revision the executor recorded as previewed.
	const LANDED = `select p.id from event p where p.entity = $1 and p.type = 'provider.called' and p.payload ->> 'connector' = $2
		and (exists (select from event x where x.entity = $1 and x.type = 'action.executed' and x.payload ->> 'action_request' = p.payload ->> 'action_request' and x.payload ->> 'trigger' in ('effect_confirmed', 'effect_found'))
			or exists (select from event v where v.entity = $1 and v.type = 'release.previewed' and v.business = p.business and v.payload ->> 'revision' = p.payload ->> 'preview'))
		order by p.at, p.chain, p.seq limit 1`;

	// The loop's minute pass (18's connectors). First it advances each running plan with a started change plan step, so
	// a step whose plan control's apply driver applied is done and writes its connector approved (L52). Then it moves
	// each approved or tested connector a provisioning step made on from its first call that landed: approved to tested,
	// then to live unless its provider needs the owner's bootstrap. Safe to run again: advance changes only what its
	// records say changed, and a connector moves only as a landed call allows. Returns each connector it moved from a
	// landed call and where to.
	async function connectors(r: { at: Instant }): Promise<{ connector: string; provider: string; to: ConnectorState }[]> {
		// It advances each running plan with a started change plan or purchase, whose end its request or plan records. It
		// also advances each one with a started owner exception step whose exception the owner cleared, so the
		// account is verified at its provider and the step is done (L82 D1 a).
		const changing = await pool.query(
			`select distinct p.id from provisioning_plan p join provisioning_step s on s.plan = p.id left join owner_exception o on o.id = s.owner_exception where p.entity = $1
				and ((p.state = 'running' and s.kind in ('change_plan', 'purchase') and s.state = 'started') or (p.state = 'running' and s.kind = 'owner_exception' and s.state = 'started' and o.cleared_at is not null)) order by p.id`,
			[entity],
		);
		for (const { id } of changing.rows) await advance({ plan: id, at: r.at });
		return tx(async (c) => {
			const rows = (await c.query("select k.id, k.business, k.provider, k.state from connector k join business b on b.id = k.business where b.entity = $1 and k.provider = any($2) and k.state in ('approved', 'tested') order by k.id for update of k", [entity, Object.keys(STEP_CONNECTORS)])).rows;
			const moved: { connector: string; provider: string; to: ConnectorState }[] = [];
			for (const k of rows) {
				const call = (await c.query(LANDED, [entity, k.id])).rows[0]?.id as string | undefined;
				if (!call) continue;
				const cleared = (await c.query(CLEARED, [entity, k.id])).rows[0]?.id as string | undefined;
				const to = await move(c, k, true, call, cleared);
				if (to !== k.state) moved.push({ connector: k.id, provider: k.provider, to });
			}
			return moved;
		});
	}

	// Moves every started step on from its path's record, blocks what a failure stops, and opens the owner exceptions
	// once all of them are ready, together, in one transaction (G-74: one sitting). Safe to run again at any time: it
	// changes only what its records say changed. Returns each step's state and the steps ready for their role.
	async function advance(r: { plan: ProvisioningPlanId; at: Instant }, db?: pg.ClientBase): Promise<Outcome<{ states: Record<string, StepState>; ready: string[] }>> {
		const before = await load(db ?? pool, r.plan);
		if (!before) return refuse("unknown_plan");
		// An account the owner made is verified at the provider before any lock is taken: the port may write too. A
		// caller's transaction already holds the chain heads, so there the next advance verifies it.
		// Only a cleared exception is read, and only an account the provider named completes its step.
		const verified = new Map<string, Account>();
		for (const s of db ? [] : before.steps.values())
			if (s.kind === "owner_exception" && s.state === "started" && (await pool.query("select from owner_exception where id = $1 and cleared_at is not null", [s.owner_exception])).rowCount) {
				const packet = stepOf(before, s.step)?.packet;
				const v = await cfg.verify({ plan: r.plan, step: s.step, business: before.business, provider: packet?.provider ?? "", packet });
				if (v.verified) verified.set(s.step, v.account);
			}
		return tx(async (c) => {
			const p = (await load(c, r.plan, true))!;
			for (const s of p.steps.values()) {
				if (s.state !== "started") continue;
				if (s.kind === "change_plan") {
					const plan = (await c.query("select state from change_plan where id = $1", [s.change_plan])).rows[0]?.state;
					const sub = s.subscription ?? (await subscriptionOf(c, s));
					if (sub && !s.subscription) await register(c, p, s, sub, r.at);
					if (plan === "applied") await finish(c, p, s, "done", null);
					else if (["rejected", "failed", "expired"].includes(plan)) await finish(c, p, s, "failed", `change plan ${s.change_plan} is ${plan}`);
				} else if (s.kind === "purchase") {
					const q = (await c.query("select state from action_request where id = $1", [s.action_request])).rows[0]?.state;
					const sub = s.subscription ?? (await subscriptionOf(c, s));
					if (sub && !s.subscription) await register(c, p, s, sub, r.at);
					if (sub) await finish(c, p, s, "done", null);
					else if (["rejected", "expired", "returned", "failed"].includes(q)) await finish(c, p, s, "failed", `purchase request ${s.action_request} is ${q}`);
				} else if (s.kind === "owner_exception" && verified.has(s.step)) {
					const account = verified.get(s.step)!;
					await finish(c, p, s, "done", null, { verified: { provider: account.provider, account: account.id } });
					await recordVendor(c, p, s, account, r.at);
				}
			}
			const next = nextSteps(p.body, states(p));
			for (const id of next.blocked) await finish(c, p, p.steps.get(id)!, "blocked", `a step it needs failed: ${stepOf(p, id)!.needs.filter((n) => ["failed", "blocked"].includes(p.steps.get(n)!.state)).join(", ")}`);
			if (p.state === "running") for (const id of next.exceptions) await openException(c, p, p.steps.get(id)!, r.at);
			return { ok: true as const, value: { states: Object.fromEntries(states(p)), ready: nextSteps(p.body, states(p)).ready } };
		}, db);
	}

	// The vendor registry's entry for an account verified at its provider (docs/spec/07-security.md#untrusted-input, L82),
	// in the transaction of the step it completes, so neither commits without the other. The provider is the vendor's key,
	// recorded once: authority's registerVendor writes the same rows. Its first payment details come with it only when the
	// provider's answer names them, and later ones only through the owner's vendor.update_payment_details.
	async function recordVendor(c: pg.ClientBase, p: Loaded, s: StepRow, a: Account, at: Instant): Promise<void> {
		const merchant = a.merchant ?? stepOf(p, s.step)!.packet!.vendor;
		if (!(await c.query("insert into vendor (entity, key, merchant) values ($1, $2, $3) on conflict do nothing", [entity, a.provider, merchant])).rowCount) return;
		if (a.checkout_domain && a.payment_ref) await c.query("insert into payment_details (entity, vendor, checkout_domain, payment_ref, usable_from) values ($1, $2, $3, $4, $5)", [entity, a.provider, a.checkout_domain, a.payment_ref, at]);
		await append(c, "vendor.recorded", null, { vendor: a.provider, merchant, usable_from: at, verified: { plan: p.id, step: s.step, account: a.id } });
	}

	// One owner exception with its onboarding packet. advance opens a plan's exceptions in one transaction.
	async function openException(c: pg.ClientBase, p: Loaded, s: StepRow, at: Instant): Promise<void> {
		const step = stepOf(p, s.step)!;
		const packet = step.packet!;
		const ox = newId("owner_exception") as OwnerExceptionId;
		const act = `${step.title}: create the account at ${packet.vendor} (${step.owner_minutes} owner minutes). ${packet.steps.map((x, i) => `${i + 1}. ${x}`).join(" ")}`;
		await c.query("insert into owner_exception (id, business, deadline, act, packet) values ($1, $2, $3, $4, $5)", [ox, p.business, new Date(Date.parse(at) + WEEK_MS).toISOString(), act, JSON.stringify({ ...packet, plan: p.id, step: s.step, owner_minutes: step.owner_minutes })]);
		await c.query("update provisioning_step set state = 'started', owner_exception = $3 where plan = $1 and step = $2", [p.id, s.step, ox]);
		s.state = "started";
		await append(c, "owner.exception_opened", p.business, { owner_exception: ox, act, plan: p.id, step: s.step });
		await append(c, "provisioning.step_started", p.business, { plan: p.id, step: s.step, owner_exception: ox });
	}

	// A pending step whose needs are all done, of the kind the call runs, which only its accountable role starts.
	async function readyStep(plan: ProvisioningPlanId, step: string, kind: ProvisioningStep["kind"], by: RoleId): Promise<Outcome<{ p: Loaded; s: StepRow; def: ProvisioningStep }>> {
		const p = await load(pool, plan);
		if (!p) return refuse("unknown_plan");
		const s = p.steps.get(step);
		const def = stepOf(p, step);
		if (!s || !def) return refuse("unknown_step");
		if (s.kind !== kind) return refuse("wrong_kind");
		if (s.state !== "pending" || p.state !== "running") return refuse("wrong_state");
		if (!def.needs.every((n) => p.steps.get(n)?.state === "done")) return refuse("not_ready");
		if (by !== s.owner_role) return refuse("not_accountable");
		return { ok: true, value: { p, s, def } };
	}

	async function started(p: Loaded, s: StepRow, column: "change_plan" | "action_request", ref: string): Promise<Outcome<null>> {
		return tx(async (c) => {
			const n = await c.query(`update provisioning_step set state = 'started', ${column} = $3 where plan = $1 and step = $2 and state = 'pending'`, [p.id, s.step, ref]);
			if (!n.rowCount) return refuse<null>("wrong_state");
			await append(c, "provisioning.step_started", p.business, { plan: p.id, step: s.step, [column]: ref });
			return { ok: true as const, value: null };
		});
	}

	const sameCost = (def: ProvisioningStep, t: { unit_cents: number; tax_cents: number; usage_cap_cents: number; fees_cents: number; min_term_months: number; period: string }) =>
		monthlyCents(t as never) === def.monthly_cents && t.fees_cents === def.setup_cents && (t.period === "once" ? def.monthly_cents === 0 : t.min_term_months === def.min_term_months);

	// A change plan step goes to the review board through infra (PR-09b), with the plan its role drafted and the ceilings
	// its spend draws on, such as the venture's tranche, which treasury requires (G-12). The plan must cost what the step
	// committed. A retry after a crash finds the plan it submitted by its digest and links it.
	async function startChange(r: { plan: ProvisioningPlanId; step: string; by: RoleId; body: ChangePlanBody; task: TaskId; category: Category; ceilings?: readonly CeilingId[]; at: Instant }): Promise<Outcome<{ change_plan: ChangePlanId; approvers: readonly string[] }>> {
		const got = await readyStep(r.plan, r.step, "change_plan", r.by);
		if (!got.ok) return got;
		const { p, s, def } = got.value;
		if (!sameCost(def, r.body.cost.terms) || r.body.business !== p.business) return refuse("step_mismatch");
		const digest = planDigest(r.body);
		let id = (await pool.query("select id from change_plan c where entity = $1 and digest = $2 and not exists (select from provisioning_step s where s.change_plan = c.id)", [entity, digest])).rows[0]?.id as ChangePlanId | undefined;
		let approvers: readonly string[] = [];
		if (!id) {
			const sub = await cfg.infra.submit({ requester: r.by, task: r.task, plan: r.body, category: r.category, ceilings: r.ceilings ?? [], at: r.at });
			if (!sub.ok) return refuse(sub.reason);
			({ plan: id, approvers } = sub.value);
		}
		const done = await started(p, s, "change_plan", id);
		return done.ok ? { ok: true, value: { change_plan: id, approvers } } : done;
	}

	// A purchase step runs through the purchase path: the request procurement submitted through authority, for the
	// step's terms, naming this plan and step. Treasury's reservation makes its subscription record (G-75), which advance
	// registers, and the daily review leaves it to the step even when treasury reserved it first.
	async function startPurchase(r: { plan: ProvisioningPlanId; step: string; by: RoleId; request: ActionRequestId; at: Instant }): Promise<Outcome<null>> {
		const got = await readyStep(r.plan, r.step, "purchase", r.by);
		if (!got.ok) return got;
		const { p, s, def } = got.value;
		const q = (await pool.query("select action from action_request where id = $1 and action ->> 'kind' = 'purchase' and action ->> 'entity' = $2", [r.request, entity])).rows[0];
		if (!q) return refuse("unknown_request");
		const named = q.action.provisioning;
		if (!sameCost(def, q.action.terms) || (q.action.business ?? null) !== p.business || named?.plan !== p.id || named?.step !== s.step) return refuse("step_mismatch");
		return started(p, s, "action_request", r.request);
	}

	// The business's domains: each DNS zone and App Service domain its applied change plans made and none removed since.
	async function domainsOf(business: BusinessId): Promise<string[]> {
		const rows = (await pool.query("select lower(r ->> 'id') as id, r ->> 'change' as change from change_plan c, jsonb_array_elements(c.body -> 'resources') r where c.entity = $1 and c.body ->> 'business' = $2 and c.state = 'applied' order by (select max(x.applied_at) from change_result x where x.plan = c.id), c.id", [entity, business])).rows;
		const names = new Map<string, boolean>();
		for (const r of rows) {
			const m = /\/providers\/microsoft\.(?:network\/dnszones|domainregistration\/domains)\/([^/]+)$/.exec(r.id);
			if (m) names.set(m[1]!, r.change !== "remove");
		}
		return [...names].filter(([, live]) => live).map(([n]) => n);
	}

	// A configure step is done when its accountable role says so. The step that sets up a venture's sending names the
	// business's sender (docs/spec/08-connectors.md#microsoft-365-mail): an address on a domain of the business's applied
	// change plans and a display name. control writes it with the AI disclosure it renders from the library's template
	// with the business's name, in the step's transaction, and no other step takes a sender.
	async function configured(r: { plan: ProvisioningPlanId; step: string; by: RoleId; at: Instant; sender?: { email: string; name: string } }): Promise<Outcome<null>> {
		const got = await readyStep(r.plan, r.step, "configure", r.by);
		if (!got.ok) return got;
		const { p, s, def } = got.value;
		if (def.connector !== NEW_MESSAGE_PROVIDER || !p.business) {
			if (r.sender !== undefined) return refuse("step_mismatch");
			await tx(async (c) => finish(c, p, s, "done", null));
			return { ok: true, value: null };
		}
		if (!r.sender) return refuse("sender_required");
		const email = typeof r.sender.email === "string" ? r.sender.email.trim().toLowerCase() : "";
		const name = typeof r.sender.name === "string" ? r.sender.name.trim() : "";
		if (email.length > 254 || !SENDER.test(email) || name.length < 1 || name.length > 100 || /\p{Cc}/u.test(name)) return refuse("invalid_sender");
		const domain = email.slice(email.indexOf("@") + 1);
		if (!(await domainsOf(p.business)).some((d) => domain === d || domain.endsWith(`.${d}`))) return refuse("sender_domain_not_the_business");
		const business = (await pool.query("select name from business where id = $1", [p.business])).rows[0].name as string;
		const disclosure = render(loadLibrary(), { template: "ai-disclosure", vars: { business_name: business } }).trim();
		await tx(async (c) => {
			await c.query("insert into mail_identity (business, sender_email, sender_name, disclosure, set_at, set_by) values ($1, $2, $3, $4, $5, $6)", [p.business, email, name, disclosure, r.at, r.by]);
			await finish(c, p, s, "done", null, { sender: { email, name } });
		});
		return { ok: true, value: null };
	}

	type Sub = { id: SubscriptionId; business: BusinessId | null; owner_role: RoleId; state: SubscriptionState; renews_on: string; notice_days: number; min_term_months: number; on_no_decision: "renew" | "cancel"; ends_on: string | null; review_task: TaskId | null; cancel_task: TaskId | null };
	const SUB = `select s.id, s.business, s.owner_role, s.state, to_char(s.renews_on, 'YYYY-MM-DD') as renews_on, s.notice_days, s.min_term_months, s.on_no_decision, s.review_task, s.cancel_task,
		to_char(s.ends_on, 'YYYY-MM-DD') as ends_on, to_char(greatest(coalesce(s.last_used_on, s.registered_at::date), s.cancel_closed_on), 'YYYY-MM-DD') as idle_since,
		exists (select from task t where t.id = s.cancel_task and t.state in ('open', 'claimed', 'waiting')) as cancel_task_open
		from subscription s left join business b on b.id = s.business where coalesce(s.entity, b.entity) = $1 and s.registered_at is not null`;
	const lockSub = async (c: pg.Pool | pg.ClientBase, id: string): Promise<Sub | undefined> => (await c.query(`${SUB} and s.id = $2 for update of s`, [entity, id])).rows[0];

	// The months of the term starting `from` that treasury does not hold yet, reserved now in this transaction, each keyed
	// by the decision and the month so a retry reserves it once. They copy the subscription's latest month and its
	// approval. A month treasury rejects records treasury.rejected, and the feed's next sync or a suspense clearing
	// reserves it (docs/spec/05-treasury.md#recurring-costs).
	const reserveTerm = (c: pg.ClientBase, s: Sub, decision: string, from: string, by: RoleId | null, at: Instant) => within(c, entity, by).renew(`${decision}/${from}`, at, s.id);

	// A renewal decided: renew starts the next term and reserves it whole; cancel ends the subscription at its term's
	// end. `by` is null when the notice deadline decided, and `given` is the local day the cancellation counts as given
	// to the vendor.
	// Every decision, the deadline's too, answers the review task, and a cancellation the idle cancel task. A renewal the
	// deadline gave is undecided: accountability's undecided_renewal follow-up reads it from this event.
	async function decided(c: pg.ClientBase, s: Sub, decision: "renew" | "cancel", by: RoleId | null, at: Instant, given: string): Promise<void> {
		const payload = { subscription: s.id, decision, by, ...(by === null ? { undecided: true } : {}) };
		if (decision === "renew") {
			const next = addMonths(s.renews_on, termMonths(s.min_term_months));
			await c.query("update subscription set state = 'active', renews_on = $2 where id = $1", [s.id, next]);
			await append(c, "subscription.renewal_decided", s.business, { ...payload, renews_on: next });
			await reserveTerm(c, s, "renewal", s.renews_on, by, at);
		} else {
			await append(c, "subscription.renewal_decided", s.business, payload);
			await cancelled(c, s, by, at, given);
		}
		await closeTasks(c, s, decision === "cancel" ? [s.review_task, s.cancel_task] : [s.review_task]);
	}

	// Who decides a subscription or cancels it: its accountable role, or, while its undecided renewal has an open
	// follow-up, that follow-up's holder or the role above, which act on the work
	// (docs/spec/14-operating-loop.md#when-the-accountable-role-does-not-act).
	async function mayDecide(c: pg.ClientBase, s: Sub, by: RoleId): Promise<boolean> {
		if (by === s.owner_role) return true;
		const holder: string | undefined = (await c.query("select acting_role from followup where item = $1 and kind = 'undecided_renewal' and closed_at is null", [s.id])).rows[0]?.acting_role;
		return holder !== undefined && (by === holder || by === above(holder, await orgOf(c, entity, cfg.roles)));
	}

	// A cancellation given by the notice deadline ends the term at its renewal date. One given after it is too late to
	// stop the next term, which the vendor bills, so the subscription ends at that term's end and treasury keeps that
	// term reserved (18, Teardown step 1).
	async function cancelled(c: pg.ClientBase, s: Sub, by: RoleId | null, at: Instant, given: string): Promise<void> {
		const late = given > noticeDeadline(s.renews_on, s.notice_days);
		const ends = late ? addMonths(s.renews_on, termMonths(s.min_term_months)) : s.renews_on;
		await c.query("update subscription set state = 'cancelled', ends_on = $2 where id = $1", [s.id, ends]);
		await append(c, "subscription.cancelled", s.business, { subscription: s.id, ends_on: ends, by, at });
		if (late) await reserveTerm(c, s, "cancellation", s.renews_on, by, at);
	}

	// The months past a cancelled subscription's end that treasury reserved before the cancellation (a charge after it
	// reserves none), and every open month of an ended one, are released, each under its own key, so a second run
	// releases only what a crash left. A notice period's months stay reserved.
	async function releaseMonths(at: Instant): Promise<void> {
		const months = await pool.query(
			`select r.id, r.subscription from reservation r join subscription s on s.id = r.subscription left join business b on b.id = s.business
			where coalesce(s.entity, b.entity) = $1 and r.state = 'open' and (s.state = 'ended' or (s.state = 'cancelled' and ${monthDay("s.id", "r.month")} >= s.ends_on))
			order by r.subscription, r.month desc`,
			[entity],
		);
		const t = treasury(pool, entity);
		for (const m of months.rows) await t.release({ key: `${m.subscription}/release/${m.id}`, reservation: m.id as ReservationId, at });
	}

	// A role's decision answers the tasks opened for it, so control closes each one still open: the review task, and on
	// a cancellation the idle cancel task too. A decision is no run with a result to accept (G-34), so the task ends
	// `cancelled`.
	async function closeTasks(c: pg.ClientBase, s: Sub, tasks: readonly (TaskId | null)[]): Promise<void> {
		const closed = await c.query("update task set state = 'cancelled' where id = any($1) and state in ('open', 'claimed', 'waiting') returning id", [tasks.filter((t) => t !== null)]);
		for (const t of closed.rows) await append(c, "task.cancelled", s.business, { task: t.id, task_type: REVIEW_TASK_TYPE, subscription: s.id });
	}

	// The accountable role decides a renewal review (06's `decide`): renew starts the next term, cancel ends this one.
	// After the deadline renewed it with nobody deciding, a decision is still due: renew keeps the term the default
	// started, and cancel ends the subscription at that term's end.
	async function decide(r: { subscription: SubscriptionId; by: RoleId; decision: "renew" | "cancel"; at: Instant }): Promise<Outcome<null>> {
		const out = await tx(async (c): Promise<Outcome<null>> => {
			const s = await lockSub(c, r.subscription);
			if (!s) return refuse("unknown_subscription");
			const defaulted = s.state === "active" && (await c.query(`select ${UNDECIDED("$1")} as x`, [s.id])).rows[0].x === true;
			if (s.state !== "renewal_due" && !defaulted) return refuse("wrong_state");
			if (!(await mayDecide(c, s, r.by))) return refuse("not_accountable");
			if (!defaulted) await decided(c, s, r.decision, r.by, r.at, day(r.at));
			else if (r.decision === "renew") await append(c, "subscription.renewal_decided", s.business, { subscription: s.id, decision: "renew", by: r.by, renews_on: s.renews_on });
			else await cancelActive(c, s, r.by, r.at);
			return { ok: true, value: null };
		});
		if (out.ok && r.decision === "cancel") await releaseMonths(r.at);
		return out;
	}

	// An active subscription cancelled ends at its term's end, and the cancellation answers its open tasks.
	async function cancelActive(c: pg.ClientBase, s: Sub, by: RoleId, at: Instant): Promise<void> {
		await cancelled(c, s, by, at, day(at));
		await closeTasks(c, s, [s.review_task, s.cancel_task]);
	}

	// The role cancels an active subscription; it ends at its term's end.
	async function cancel(r: { subscription: SubscriptionId; by: RoleId; at: Instant }): Promise<Outcome<null>> {
		const out = await tx(async (c): Promise<Outcome<null>> => {
			const s = await lockSub(c, r.subscription);
			if (!s) return refuse("unknown_subscription");
			if (s.state !== "active" && s.state !== "renewal_due") return refuse("wrong_state");
			if (!(await mayDecide(c, s, r.by))) return refuse("not_accountable");
			if (s.state === "renewal_due") await decided(c, s, "cancel", r.by, r.at, day(r.at));
			else await cancelActive(c, s, r.by, r.at);
			return { ok: true, value: null };
		});
		if (out.ok) await releaseMonths(r.at);
		return out;
	}

	// Usage from the vendor's API or the connector's calls, as the subscription's accountable role reports it: the
	// last-used day only moves forward.
	async function used(r: { subscription: SubscriptionId; by: RoleId; on: string }): Promise<Outcome<null>> {
		const s = (await pool.query(`${SUB} and s.id = $2`, [entity, r.subscription])).rows[0] as Sub | undefined;
		if (!s) return refuse("unknown_subscription");
		if (r.by !== s.owner_role) return refuse("not_accountable");
		await pool.query("update subscription set last_used_on = greatest(coalesce(last_used_on, $2::date), $2::date) where id = $1", [r.subscription, r.on]);
		return { ok: true, value: null };
	}

	// A subscription its plan step registers: its request started a step, or names a purchase step of its business's
	// running plan that is still pending, which advance registers once the step starts with it.
	const FOR_A_STEP = `exists (select from reservation r join action_request q on q.id = r.action_request where r.subscription = s.id and (
		exists (select from provisioning_step p where p.action_request = q.id or p.change_plan = q.action ->> 'plan')
		or exists (select from provisioning_step p join provisioning_plan pp on pp.id = p.plan where pp.id = q.action -> 'provisioning' ->> 'plan' and p.step = q.action -> 'provisioning' ->> 'step'
			and p.kind = 'purchase' and p.state = 'pending' and pp.state = 'running' and pp.business is not distinct from s.business)))`;

	// G-76: a subscription bought outside a plan, which no step registers, is registered once with defaults for what its
	// request does not carry (18, Subscriptions and licenses): its request id as its plan, one seat, no notice and no
	// data classes but a change plan's own. A change plan buys hosting or a domain, cancelled through the API, and renews
	// when nobody decides; a purchase is a tool, cancelled on the billing page, and is cancelled. Its terms run from its
	// first month's day, and it is idle from the day it registers. The step check runs again under the lock, since a
	// step may start with its request in between.
	async function registerOffPlan(at: Instant, today: string): Promise<string[]> {
		const found = await pool.query(
			`select s.id from subscription s left join business b on b.id = s.business where coalesce(s.entity, b.entity) = $1 and s.registered_at is null and s.state = 'active'
			and not ${FOR_A_STEP} order by s.id`,
			[entity],
		);
		const registered: string[] = [];
		for (const { id } of found.rows)
			await tx(async (c) => {
				const s = (
					await c.query(
						`select s.id, s.business, s.monthly_cents, s.min_term_months, to_char(${monthDay("s.id", "1")}, 'YYYY-MM-DD') as first_day, q.id as request, x.id is not null as change,
						coalesce(x.body ->> 'provider', q.action ->> 'vendor') as vendor, coalesce(x.body -> 'data', '[]') as data,
						exists (select from jsonb_array_elements(x.body -> 'resources') e where e ->> 'id' ilike '%/providers/Microsoft.DomainRegistration/domains/%') as domain
						from subscription s join reservation r on r.subscription = s.id and r.month = 1 join action_request q on q.id = r.action_request
						left join change_plan x on q.action ->> 'kind' = 'infra.change' and x.id = q.action ->> 'plan'
						where s.id = $1 and s.registered_at is null and not ${FOR_A_STEP} for update of s`,
						[id],
					)
				).rows[0];
				if (!s) return;
				const kind: ItemKind = s.change ? (s.domain ? "domain" : "hosting") : "tool";
				const onNoDecision = MAY_RENEW.includes(kind) ? "renew" : "cancel";
				await c.query(
					`update subscription set vendor = $2, plan_name = $3, seats = 1, unit_cents = $4, billing_period = 'month', cancellation = $5, notice_days = 0, data_classes = $6,
					item_kind = $7, on_no_decision = $8, registered_at = $9, renews_on = $10, last_used_on = $11 where id = $1`,
					[s.id, s.vendor, s.request, s.monthly_cents, s.change ? "api" : "billing_page", s.data, kind, onNoDecision, at, renewsAfter(s.first_day, s.min_term_months, today), today],
				);
				await append(c, "subscription.registered", s.business, { subscription: s.id, request: s.request, item_kind: kind, on_no_decision: onNoDecision, defaults: true });
				// A change plan carries its data classes. A purchase's request carries none and no terms case, so the owner
				// gets the license determination (04, the owner exceptions inbox): whether it is a license, under which
				// terms, and which data classes it receives.
				if (!s.change) {
					const ox = newId("owner_exception") as OwnerExceptionId;
					const act = `Subscription ${s.id} from ${s.vendor}, bought outside a plan by request ${s.request}, is registered as a tool with no data classes. Decide whether it is a license, under which terms case, and which data classes it receives; the GM cancels it if it may not run.`;
					await c.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, $3, $4)", [ox, s.business, new Date(Date.parse(at) + WEEK_MS).toISOString(), act]);
					await append(c, "owner.exception_opened", s.business, { owner_exception: ox, act, subscription: s.id });
				}
				registered.push(s.id);
			});
		return registered;
	}

	// A purchase's subscription starts when treasury reserves it, and its step is done then, so the step path never sees a
	// request that ends afterwards with nothing bought (R4a gap 4). A subscription whose buying request, the request of its
	// first month, ended failed, expired or returned was never bought: the review ends it on the day it runs, answers its
	// open tasks, and releaseMonths releases its open months. A change plan's subscription is left to its plan's removal.
	async function endUnbought(at: Instant, today: string): Promise<string[]> {
		const UNBOUGHT = `exists (select from reservation r join action_request q on q.id = r.action_request where r.subscription = s.id and r.month = 1
			and q.action ->> 'kind' <> 'infra.change' and q.state in ('failed', 'expired', 'returned'))`;
		const found = await pool.query(`select s.id from subscription s left join business b on b.id = s.business where coalesce(s.entity, b.entity) = $1 and s.state in ('active', 'renewal_due') and ${UNBOUGHT} order by s.id`, [entity]);
		const ended: string[] = [];
		for (const { id } of found.rows)
			await tx(async (c) => {
				const s = await lockSub(c, id);
				if (!s || !["active", "renewal_due"].includes(s.state)) return;
				const q = (await c.query("select q.id, q.state from reservation r join action_request q on q.id = r.action_request where r.subscription = $1 and r.month = 1", [id])).rows[0];
				await c.query("update subscription set state = 'ended', ends_on = $2 where id = $1", [id, today]);
				await closeTasks(c, s, [s.review_task, s.cancel_task]);
				await append(c, "subscription.ended", s.business, { subscription: id, at, request: q.id, reason: `purchase request ${q.id} is ${q.state}` });
				ended.push(id);
			});
		return ended;
	}

	// The daily subscription review, the loop's subscription.daily_review cycle (G-76). On the run's local day: the
	// register of subscriptions bought outside a plan, review tasks for renewals near their notice deadline,
	// on_no_decision for reviews nobody decided by it, ends of cancelled terms, and a cancel task for each subscription
	// idle for idle_days_before_cancel. Each subscription is its own transaction. Returns the cycle's output.
	async function review(r: { at: Instant }): Promise<{ registered: string[]; renewal_due: string[]; cancel: string[]; no_decision: string[]; ended: string[]; refused: { subscription: string; task: "renewal" | "idle"; reason: string }[] }> {
		const today = day(r.at);
		// An idle cancel task the role closed without cancelling starts a fresh idle window on the day the review sees it.
		await tx((c) =>
			c.query(
				`update subscription s set cancel_closed_on = $2 from task t where t.id = s.cancel_task and t.state not in ('open', 'claimed', 'waiting') and s.cancel_closed_on is null
				and coalesce(s.entity, (select b.entity from business b where b.id = s.business)) = $1`,
				[entity, today],
			),
		);
		// A task open the task path refuses is recorded here and tried again on the next run; the review goes on.
		const refused: { subscription: string; task: "renewal" | "idle"; reason: string }[] = [];
		const out = { registered: await registerOffPlan(r.at, today), renewal_due: [] as string[], cancel: [] as string[], no_decision: [] as string[], ended: await endUnbought(r.at, today), refused };
		const subs = (await pool.query(SUB, [entity])).rows as (Sub & Registered)[];
		for (const due of reviewDay(subs, today, cfg.limits)) {
			await tx(async (c) => {
				const s = await lockSub(c, due.subscription);
				if (!s) return;
				// A cancel task is due by the notice deadline, the last day a cancellation saves the next term, or in a week once
				// that day has passed. A task is due as its deadline day ends.
				const notice = noticeDeadline(s.renews_on, s.notice_days);
				const deadline = notice >= today ? notice : addDays(today, 7);
				const open = (reason: "renewal" | "idle", on: string) =>
					cfg.tasks.open({ type: REVIEW_TASK_TYPE, entity, business: s.business, owner: s.owner_role, creator: null, input: { subscription: s.id, reason, deadline: on }, deadline: new Date(zoned(addDays(on, 1), "00:00", tz)).toISOString() }, c);
				if (due.act === "open_review" && s.state === "active") {
					const t = await open("renewal", due.deadline);
					if (!t.ok) return void refused.push({ subscription: s.id, task: "renewal", reason: t.reason });
					await c.query("update subscription set state = 'renewal_due', review_task = $2 where id = $1", [s.id, t.task]);
					await append(c, "subscription.renewal_due", s.business, { subscription: s.id, review_task: t.task, deadline: due.deadline });
					out.renewal_due.push(s.id);
				} else if (due.act === "no_decision" && s.state === "renewal_due") {
					// G-76: an undecided review follows on_no_decision, and a renewal it gives opens accountability's
					// undecided_renewal follow-up on the next watchdog pass. The default answers as the deadline day ends, so a
					// review on the day after it gives a cancellation in time, and a later review gives it late.
					await decided(c, s, due.trigger === "deadline_renew" ? "renew" : "cancel", null, r.at, addDays(today, -1));
					out.no_decision.push(s.id);
				} else if (due.act === "end" && s.state === "cancelled") {
					await c.query("update subscription set state = 'ended' where id = $1", [s.id]);
					await append(c, "subscription.ended", s.business, { subscription: s.id, at: r.at });
					out.ended.push(s.id);
				} else if (due.act === "idle_cancel") {
					const t = await open("idle", deadline);
					if (!t.ok) return void refused.push({ subscription: s.id, task: "idle", reason: t.reason });
					await c.query("update subscription set cancel_task = $2, cancel_closed_on = null where id = $1", [s.id, t.task]);
					out.cancel.push(s.id);
				}
			});
		}
		await releaseMonths(r.at);
		return out;
	}

	// The teardown at wind-down (18, Teardown), run by the plan's GM, in reverse dependency order: a step comes down only
	// after every step that needs it is down. Its subscription is cancelled, a change plan's resources leave through a
	// removal plan, and a step that waits for the dispute window waits. A purchase whose request is undecided waits for
	// its decision. Any other step's teardown is its role's act, which `tornDown` records. Run it again as removal plans
	// apply, requests are decided and the window passes; it changes only what moved.
	// `resubmit`: a removal plan that ended without applying gets a new one, which the GM asks for by starting it again.
	async function teardown(r: { plan: ProvisioningPlanId; by: RoleId; task: TaskId; category: Category; disputeWindowEnds: Instant; removal: (step: string, applied: ChangePlanBody) => ChangePlanBody; resubmit?: boolean; at: Instant }): Promise<Outcome<Record<string, string>>> {
		const p0 = await load(pool, r.plan);
		if (!p0) return refuse("unknown_plan");
		if (!(await answersFor(r.by, p0.business))) return refuse("not_accountable");
		if (!p0.business || (await pool.query("select state from business where id = $1", [p0.business])).rows[0]?.state !== "winding_down") return refuse("not_winding_down");
		// The plan opens no owner exception from here on, and each one still open is withdrawn from the owner's batch: its
		// step created nothing.
		await tx(async (c) => {
			const p = (await load(c, r.plan, true))!;
			await c.query("update provisioning_plan set state = 'tearing_down' where id = $1 and state = 'running'", [p.id]);
			for (const s of p.steps.values()) {
				if (s.kind !== "owner_exception" || s.state !== "started") continue;
				if (!(await c.query("update owner_exception set cleared_at = $2 where id = $1 and cleared_at is null", [s.owner_exception, r.at])).rowCount) continue;
				await append(c, "owner.exception_cleared", p.business, { owner_exception: s.owner_exception, withdrawn: true, plan: p.id, step: s.step });
				await finish(c, p, s, "failed", `owner exception ${s.owner_exception} withdrawn at wind-down`);
			}
		});
		// A purchase decided since the last run registers its subscription, or fails, before anything comes down.
		await advance({ plan: r.plan, at: r.at });
		const waiting = Date.parse(r.at) < Date.parse(r.disputeWindowEnds);
		for (const id of teardownOrder(p0.body)) {
			const p = (await load(pool, r.plan))!;
			const s = p.steps.get(id)!;
			const def = stepOf(p, id)!;
			if (s.teardown === "done") continue;
			const dependents = p.body.steps.filter((x) => x.needs.includes(id));
			if (dependents.some((x) => p.steps.get(x.id)!.teardown !== "done")) continue;
			if (s.kind === "purchase" && s.state === "started") continue;
			// Nothing was created: the step never started, failed or was blocked, or its change plan never applied. Only an
			// account the owner cleared may exist unverified. Nothing waits for the window.
			const unapplied = s.kind === "change_plan" && s.state !== "done";
			const nothing = s.state !== "done" && !(s.kind === "owner_exception" && s.state === "started");
			if (!nothing && def.after_dispute_window && waiting) {
				if (s.teardown !== "waiting") await pool.query("update provisioning_step set teardown = 'waiting' where plan = $1 and step = $2", [p.id, id]);
				continue;
			}
			const sub = s.subscription ? await lockSub(pool, s.subscription) : undefined;
			if (sub && (sub.state === "active" || sub.state === "renewal_due")) {
				const c0 = await cancel({ subscription: sub.id, by: sub.owner_role, at: r.at });
				if (!c0.ok) return c0 as Outcome<never>;
			}
			if (nothing) await tx(async (c) => tornDownIn(c, p, s, unapplied && s.change_plan ? `change plan ${s.change_plan} never applied` : "nothing was created"));
			else if (s.kind === "change_plan") {
				const removal = s.removal_plan ? (await pool.query("select state from change_plan where id = $1", [s.removal_plan])).rows[0]?.state : null;
				if (!removal || (r.resubmit && ENDED.includes(removal))) {
					const applied = (await pool.query("select body from change_plan where id = $1", [s.change_plan])).rows[0].body as ChangePlanBody;
					const sub2 = await cfg.infra.submit({ requester: s.owner_role, task: r.task, plan: r.removal(id, applied), category: r.category, at: r.at });
					if (!sub2.ok) return refuse(sub2.reason);
					await pool.query("update provisioning_step set teardown = 'started', removal_plan = $3 where plan = $1 and step = $2", [p.id, id, sub2.value.plan]);
				} else if (removal === "applied") await tx(async (c) => tornDownIn(c, p, s, `removal plan ${s.removal_plan} applied`));
			} else if (s.kind === "purchase") await tx(async (c) => tornDownIn(c, p, s, `subscription ${s.subscription} cancelled`));
			else if (s.teardown === "none") await pool.query("update provisioning_step set teardown = 'started' where plan = $1 and step = $2", [p.id, id]);
		}
		const p = (await load(pool, r.plan))!;
		return { ok: true, value: Object.fromEntries([...p.steps].map(([k, v]) => [k, v.teardown])) };
	}

	// A closing venture's plan comes down as its GM starts it, or starts it again after a removal plan ended unapplied.
	// control works out the rest: the dispute window, from the venture's last sale and the policy's holdbacks.dispute_days,
	// and each removal plan, from the plan that made the resources. `carryTeardowns` then runs it on, under the same task.
	const REMOVAL_DAYS = 14;
	async function runTeardown(r: { plan: ProvisioningPlanId; by: RoleId; task: TaskId; resubmit: boolean; at: Instant }): Promise<Outcome<Record<string, string>>> {
		const w = (
			await pool.query(
				`select (select max(e.occurred_at) from processor_event e where e.business = p.business and e.type = 'charge.succeeded')
					+ make_interval(days => (select (v.document -> 'holdbacks' ->> 'dispute_days')::int from policy_version v where v.entity = p.entity order by v.version desc limit 1)) as ends
				from provisioning_plan p where p.id = $1 and p.entity = $2`,
				[r.plan, entity],
			)
		).rows[0];
		if (!w) return refuse("unknown_plan");
		const until = new Date(Date.parse(r.at) + REMOVAL_DAYS * 86_400_000).toISOString() as Instant;
		return teardown({ ...r, category: "pilot", disputeWindowEnds: (w.ends ?? new Date(r.at)).toISOString() as Instant, removal: (_step, applied) => removalPlan(applied, dayOf(Date.parse(r.at), cfg.tz), until) });
	}
	async function startTeardown(r: { plan: ProvisioningPlanId; by: RoleId; task: TaskId; at: Instant }): Promise<Outcome<Record<string, string>>> {
		const out = await runTeardown({ ...r, resubmit: true });
		await pool.query("update provisioning_plan set teardown_task = $2 where id = $1 and state = 'tearing_down'", [r.plan, r.task]);
		return out;
	}
	// control's minute: each teardown its GM started runs on, until every step is down.
	async function carryTeardowns(r: { at: Instant }): Promise<{ plan: string; reason: string }[]> {
		const open = await pool.query(
			`select p.id, p.teardown_task, (select min(g.id) from role g where g.business = p.business and g.name = 'gm') as gm from provisioning_plan p
			where p.entity = $1 and p.state = 'tearing_down' and p.teardown_task is not null and exists (select from provisioning_step s where s.plan = p.id and s.teardown <> 'done') order by p.id`,
			[entity],
		);
		const refused: { plan: string; reason: string }[] = [];
		for (const p of open.rows) {
			const out = await runTeardown({ plan: p.id, by: p.gm, task: p.teardown_task, resubmit: false, at: r.at });
			if (!out.ok) refused.push({ plan: p.id, reason: out.reason });
		}
		return refused;
	}

	async function tornDownIn(c: pg.ClientBase, p: Loaded, s: StepRow, how: string): Promise<void> {
		await c.query("update provisioning_step set teardown = 'done' where plan = $1 and step = $2", [p.id, s.step]);
		await append(c, "provisioning.step_torn_down", p.business, { plan: p.id, step: s.step, how });
	}

	// The accountable role reports a teardown that is its own act, such as archiving the repository.
	async function tornDown(r: { plan: ProvisioningPlanId; step: string; by: RoleId; at: Instant }): Promise<Outcome<null>> {
		const p = await load(pool, r.plan);
		const s = p?.steps.get(r.step);
		if (!p || !s) return refuse(p ? "unknown_step" : "unknown_plan");
		if (s.teardown !== "started" || s.kind === "change_plan" || s.kind === "purchase") return refuse("wrong_state");
		if (r.by !== s.owner_role) return refuse("not_accountable");
		await tx(async (c) => tornDownIn(c, p, s, `reported by ${r.by}`));
		return { ok: true, value: null };
	}

	// The register as the console and the board read it.
	async function registered(): Promise<{ id: SubscriptionId; state: SubscriptionState; vendor: string; plan_name: string; item_kind: string; unit_cents: number; renews_on: string; on_no_decision: string; step: string | null }[]> {
		return (
			await pool.query(
				`select s.id, s.state, s.vendor, s.plan_name, s.item_kind, s.unit_cents::int as unit_cents, to_char(s.renews_on, 'YYYY-MM-DD') as renews_on, s.on_no_decision, s.step
				from subscription s left join business b on b.id = s.business where coalesce(s.entity, b.entity) = $1 and s.registered_at is not null order by s.step, s.id`,
				[entity],
			)
		).rows;
	}

	return { accept, advance, startChange, startPurchase, configured, connectors, decide, cancel, used, review, teardown, startTeardown, carryTeardowns, tornDown, registered };
}

export type Provisioning = ReturnType<typeof provisioning>;
