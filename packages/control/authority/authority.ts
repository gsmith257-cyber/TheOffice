// Authority on Postgres (build plan PR-07). packages/core/authority decides every rule. This module loads what a rule
// needs, runs it, and writes the outcome and its event in one transaction, as office_control.
//
// Lock order (docs/spec/17-audit-and-transcripts.md): every transaction calls lock_chain_heads() before it locks or
// writes any row, so it never waits for a chain head while holding an authority row. Treasury runs its own
// transactions with the same order, so reserve() calls it between two of ours, never inside one.
import { type KeyObject, randomBytes } from "node:crypto";
import type pg from "pg";
import { type Action, type ActionOf, type Draft, type DraftOf, type LedgerAccount, PAYMENT_DETAILS_DELAY_HOURS, parseDraft, recipientSha256, RETURNABLE_FIELDS, type ReturnableField, type StoredRestore } from "../../core/authority/action.ts";
import { CAPABILITY_MAX_MINUTES, type CapabilityPayload, signCapability } from "../../core/authority/capability.ts";
import { type Challenge, type ChallengePolicy, challengeRefusal, requiresChallenge } from "../../core/authority/challenge.ts";
import { type Claim, isCurrentClaim } from "../../core/authority/citation.ts";
import { approvalState, type Decision, type DecisionOutcome, escalate, returnOrEscalate, route, treasuryApprover } from "../../core/authority/decision.ts";
import { canonical, digestOf } from "../../core/authority/digest.ts";
import { type ReleaseFacts, type ReleaseRefusal, releaseGate, revisionOf } from "../../core/authority/release.ts";
import { type Blocker, blockedBy, covers, type Guards, type Hold, type OwnerStop, releaseRefusal, type Scope, type StopScope } from "../../core/authority/hold.ts";
import { ACTION_KINDS, type ActionKind, checkAutoApprove, type DataClass, REQUESTERS, ROLE_TITLES, type RoleTitle } from "../../core/authority/kinds.ts";
import { STEP_CONNECTORS } from "../../core/connector/lifecycle.ts";
import { NEW_MESSAGE_PROVIDER } from "../../core/connector/manifest.ts";
import { secretName } from "../../core/connector/secret-name.ts";
import { type ChangePlanBody, parsePlan, planDigest } from "../../core/infra/plan.ts";
import { DELEGATION_KEYS, DELEGATIONS_KEYS, parseDelegations } from "../../core/authority/delegations.ts";
import { type IsoDay, startRefusals, verifyOwnerDecisions } from "../../core/authority/owner-decisions.ts";
import { ENROLLMENT_KEYS, type OwnerKeys, parsePasskey, REMOVAL_KEYS } from "../../core/authority/owner-key.ts";
import { actionRequestLifecycle } from "../../core/lifecycle/action-request.ts";
import { passkeysOf, verifyDocument } from "../../core/authority/signed.ts";
import { coverMiss, isCoverable, NO_APPROVER, parseStanding, STANDING_KEYS, type StandingAuthorization, type StandingRefusal } from "../../core/authority/standing.ts";
import type { Cents } from "../../core/cents.ts";
import type { ApplyRefusal, StaffingTerms } from "../../core/staffing/staffing.ts";
import { type ActionRequestId, type BusinessId, type CapabilityId, type ChangePlanId, type ConnectorId, type DecisionId, type ForecastId, type HoldId, type LegalEntityId, type LibraryItemId, type MemoryClaimId, newId, type OwnerExceptionId, type ReservationId, type RoleId, type StandingAuthorizationId, type TaskId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { APPROVERS, type Approver } from "../../core/treasury/policy.ts";
import { SIGNED_POLICY_REFUSALS, verifySignedPolicy } from "../../core/treasury/signed-policy.ts";
import { licenseExceptions } from "../delivery/gitlab-work.ts";
import { vendorRows } from "./vendors.ts";
import { askStopSteps, settleStopSteps } from "./stop-steps.ts";
import { askByHand, byHand, openStep, requestOf, withdrawStep } from "./by-hand.ts";
import { type OwnerCase, type OwnerCaseRefusal, ownerDecidesCase } from "../compliance/cases.ts";
import { ownerAnswers } from "../tasks/consult.ts";
import { answerTest, type TestAnswer, type TestRefusal, unproven } from "../research/market-test.ts";
import { releaseTranche, type TrancheRefusal } from "../ventures/tranche.ts";
import { commitmentCents, type Kept, type Outcome as TreasuryOutcome, stateOn, type Treasury, treasury } from "../treasury/treasury.ts";

export type Refusal =
	| "invalid_draft"
	| "wrong_entity"
	| "wrong_business"
	| "requester_in_other_business"
	| "unknown_role"
	| "unknown_vendor"
	| "vendor_exists"
	| "invalid_vendor"
	| "card_number"
	| "invalid_quote"
	| "no_quote"
	| "quote_mismatch"
	| "no_payment_details"
	| "registry_unavailable"
	| "unknown_charge"
	| "refund_above_charge"
	| "unknown_connector"
	| "unknown_lead"
	| "purpose_on_reply"
	| "unknown_sale"
	| "unknown_customer"
	| "data_flow"
	| "contact_pending"
	| "no_change"
	| "not_requester"
	| "no_sender"
	| "launch_gate"
	| "card_limit_above_envelopes"
	| "card_limit_required"
	| "invalid_card_limit"
	| "not_the_card"
	| "requester_is_fixed_approver"
	| "wrong_state"
	| "not_routed"
	| "no_delegation"
	| "free_text_return"
	| "stale_citation"
	| "challenge_missing"
	| "challenger_is_proposer"
	| "challenger_is_approver"
	| "evidence_after_conclusion"
	| "same_route"
	| "approval_expired"
	| "already_issued"
	| "capability_expired"
	| "treasury_rejected"
	| "internal_kind"
	| "blocked"
	| "not_claimed"
	| "not_a_releaser"
	| "blocked_requester"
	| "owner_signature_required"
	| "owner_must_answer"
	| "fixed_approver"
	| "delegation_version_exists"
	| "invalid_delegation"
	| "open_suspense"
	| "invalid_minutes"
	| "invalid_postal_address"
	| "invalid_answer"
	| OwnerCaseRefusal
	| "answer_missing"
	| "no_question"
	| "vault_missing"
	| "vault_unchecked"
	| "not_owner"
	| "unknown_target"
	| "not_stoppable"
	| "stale_policy"
	| "unknown_policy_key"
	| "stale_record"
	| "invalid_passkey"
	| "passkey_removed"
	| Kept
	| "nothing_to_resume"
	| "resume_open"
	| "resume_rejected"
	| "resume_returned"
	| "stop_in_force"
	| "unknown_plan"
	| "board_pending"
	| "no_capability"
	| "plan_required"
	| "digest_mismatch"
	| "plan_exists"
	| "not_filed"
	| "not_approved"
	| "controller_input_missing"
	| ReleaseRefusal
	| "apply_missing"
	// A contact change's apply could not open Compliance's confirmation task (packages/control/tools/contact.ts, L68).
	| "confirmation_refused"
	| "correction_refused"
	// The next tranche of a venture (packages/control/ventures/tranche.ts, L149).
	| TrancheRefusal
	| "tranche_pending"
	| "capital_decision_required"
	| "not_owner_capital"
	| "capital_reason_required"
	// The owner's answer on a market test (packages/control/research/market-test.ts, L164).
	| TestRefusal
	| "unknown_experiment"
	// The owner's answer on an approved request the owner carries out by hand (by-hand.ts, L163).
	| "not_by_hand"
	| "outcome_required"
	| "outcome_reason_required"
	| ApplyRefusal
	| StandingRefusal;

// Treasury's own reason when it rejects a reservation.
export type TreasuryRejection = Extract<TreasuryOutcome, { kind: "rejected" }>["reason"];
// `missing`: what a `vault_missing` refusal lacks, each by its Key Vault name, never a value.
export type Result<T> = { ok: true; value: T } | { ok: false; reason: Refusal; blockers?: Blocker[]; treasury?: TreasuryRejection; missing?: readonly string[] };

class Refused extends Error {
	readonly reason: Refusal;
	readonly blockers: Blocker[] | undefined;
	constructor(reason: Refusal, blockers?: Blocker[]) {
		super(reason);
		this.reason = reason;
		this.blockers = blockers;
	}
}
const refuse = (reason: Refusal, blockers?: Blocker[]): never => {
	throw new Refused(reason, blockers);
};

// The brain's claims, by id (PR-13). A claim it does not know is not current.
export type ClaimSource = (ids: readonly MemoryClaimId[]) => Promise<ReadonlyMap<MemoryClaimId, Claim>>;

export type Config = {
	pool: pg.Pool;
	entity: LegalEntityId;
	// The owner's Ed25519 public key. It and the passkeys it binds, which control records in owner_passkey, verify an
	// owner signature (packages/core/authority/owner-key.ts).
	ownerKey: KeyObject;
	// control's capability signing key, Ed25519.
	signingKey: KeyObject;
	operating: { challenge: ChallengePolicy; auto_approve_action_kinds: readonly string[] };
	claims: ClaimSource;
	// The launch blockers of the business's current offer: compliance's launchBlockers on the venture's declared offer, in
	// its processor connector's environment (packages/control/compliance/gate.ts). A mail.send cannot say whether it is
	// a campaign, so every new message to a customer but G-23's confirmation link asks it, and without it none leaves.
	launch?: (business: BusinessId) => Promise<readonly string[]>;
	// The executor's `/vault/absent` (ExecutorPorts.vaultAbsent): of the secret names asked for a connector's scope, those
	// the vault does not hold for the executor's environment, names only. The clear of a vault exception asks it (L67,
	// L82). Without it that clear refuses `vault_unchecked` (L104); an exception that names no secrets never asks.
	vaultAbsent?: (x: { connector: ConnectorId; names: string[] }) => Promise<{ absent: string[] }>;
};

// The owner's console session, which every event of a console command carries (docs/spec/17-audit-and-transcripts.md):
// the session's public id, never its cookie, the owner's Entra object id and when the owner signed in.
export type OwnerSession = { id: string; oid: string; signed_in_at: Instant };
export type StartCheck = { version: number | null; verifies: boolean; refusals: string[] };
export const withSession = (session: OwnerSession | undefined) => (session ? { session } : {});
const VENDOR_KEY = /^[a-z0-9][a-z0-9-]{0,59}$/;
const DOMAIN = /^(?=.{4,200}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const oneLine = (s: unknown, max: number) => typeof s === "string" && /\S/.test(s) && s.length <= max && !/\p{Cc}/u.test(s);

// A decision on a kind whose approval takes effect inside the decision's own transaction, as the module that owns the
// kind registers it with onDecision. authority runs it after it records the decision, on every path that decides, so the
// decision and its effect commit together or not at all, and a refusal undoes the decision. `title` is the title that
// decided, and `session` the owner's console session when the owner decided.
export type DecisionMade<K extends ActionKind = ActionKind> = { request: ActionRequestId; action: ActionOf<K>; business: BusinessId | null; decision: DecisionId; state: string; approver: RoleId; title: RoleTitle; at: Instant; session?: OwnerSession };
export type Apply<K extends ActionKind = ActionKind> = (c: pg.PoolClient, d: DecisionMade<K>) => Promise<{ ok: true; value: Readonly<Record<string, unknown>> } | { ok: false; reason: Refusal }>;
// The kinds no decision may land on without its apply: deciding one where none is registered is refused. A contact
// change's apply records the pending contact (packages/control/tools/contact.ts).
const APPLIED_KINDS: readonly ActionKind[] = ["staffing.request", "customer.change_contact", "venture.release_tranche"];

// The owner's answer to a proposal of more owner cash. A decline says why, for the CEO.
export type OwnerCapitalAnswer = { outcome: "approved" | "declined"; reason?: string };
// The owner's answer to an approved request they carry out by hand (L163). One not done says why, for its requester.
export type HandAnswer = { outcome: "done" | "not_done"; reason?: string };

type Row = Record<string, unknown>;
type Db = pg.PoolClient;
// The new change plan an infra.change submit brings, which authority stores with its request (G-55).
export type NewPlan = { id: ChangePlanId; digest: string; body: ChangePlanBody };
type Request = { id: ActionRequestId; task: TaskId; requester: RoleId; digest: string; action: Action; state: string; business: BusinessId | null; resubmits: ActionRequestId | null };

const iso = (d: Date | string) => new Date(d).toISOString() as Instant;
// How long a library version's publish may run after its approval. One an owner stop or a hold outlasts expires, and the
// version is approved again.
const PUBLISH_HOURS = 7 * 24;
const plusHours = (at: Instant, h: number) => new Date(Date.parse(at) + h * 3_600_000).toISOString() as Instant;
const LADDER: readonly Approver[] = ["gm", "director", "ceo", "owner"];
// How long the owner has to approve the billing.resume that owner.resume opens. One that runs out before it runs is
// replaced by a fresh one (openResumes, issue).
const RESUME_HOURS = 7 * 24;
// L69: the connectors `c` of business `b` that the executor serves, its SERVES clause (packages/executor/executor.ts),
// which a test holds equal to this one: a live connector, or a launch plan's configure-step connector, approved or
// tested, while its venture incubates. Written out from core's table, not imported, so authority.ts loads without the
// executor package, as the infra and staffing suites' copies of core, db and control need.
export const SERVED = `(c.state = 'live' or (c.state in ('approved', 'tested') and b.state = 'incubating' and c.provider in (${Object.entries(STEP_CONNECTORS)
	.filter(([, r]) => r.step === "configure")
	.map(([p]) => `'${p}'`)
	.join(", ")})))`;
// The triggers of the receipt a runbook's run ends with.
const ENDED = "'effect_confirmed', 'effect_found', 'no_effect_confirmed', 'no_effect_found'";
// A billing.resume that may still run: not dead, and its run has not ended. resolveResume holds one per pause.
const LIVE_RESUME = `select q.id from action_request q where q.action ->> 'kind' = 'billing.resume' and q.action ->> 'pause' = $1
	and q.state not in ('rejected', 'returned', 'expired', 'failed')
	and not exists (select from receipt r where r.action_request = q.id and r.result ->> 'trigger' in (${ENDED}))`;
// A returned billing.resume of a pause that still stands: neither its requester resubmitted it, with a billing.resume
// of the same pause, nor the owner's owner.resume superseded it with a fresh one, whose action.requested names it.
const STANDING_RETURN = `select q.id from action_request q where q.action ->> 'kind' = 'billing.resume' and q.action ->> 'pause' = $1 and q.state = 'returned'
	and not exists (select from action_request x where x.resubmits = q.id and x.requester = q.requester
		and x.action ->> 'kind' = 'billing.resume' and x.action ->> 'pause' = q.action ->> 'pause')
	and not exists (select from event e where e.type = 'action.requested' and e.payload -> 'supersedes' ? q.id)`;

// What a charge of the business has left to refund (docs/spec/05-treasury.md#payment-rails), or null for no such
// charge. Stripe's charge.refunded reports the charge's refunds to date, the system's and any made outside it, such as
// from Stripe's dashboard. So the charge less the larger of that report and the open or done refund requests that may
// have reached Stripe, which count until their webhook arrives, and less those not yet sent, which no report holds. A
// request may have reached Stripe once the executor claimed its capability, which it records with its provider call,
// before control moves the request to executing. The authority checks each refund against this in the transaction that
// records the refund; G-51 refunds what it returns.
export async function refundLeft(c: pg.Pool | pg.PoolClient, entity: LegalEntityId, business: BusinessId, charge: string): Promise<number | null> {
	const r = (
		await c.query(
			`with q as (
				select (q.action ->> 'amount_cents')::bigint as amount,
					q.state not in ('pending_approval', 'approved', 'ready') or exists (select from capability k where k.action_request = q.id and k.claimed_at is not null) as sent
				from action_request q where q.action ->> 'kind' = 'refund' and q.action ->> 'original_charge' = $3
					and q.state in ('pending_approval', 'approved', 'ready', 'executing', 'succeeded', 'ambiguous'))
			select s.amount_cents - greatest(
				coalesce((select max(r.amount_cents) from processor_event r where r.connector = s.connector and r.charge = s.charge and r.type = 'charge.refunded'), 0),
				coalesce((select sum(amount) from q where sent), 0))
				- coalesce((select sum(amount) from q where not sent), 0) as left_cents
			from processor_event s where s.entity = $1 and s.business = $2 and s.charge = $3 and s.type = 'charge.succeeded'`,
			[entity, business, charge],
		)
	).rows[0];
	return r ? Number(r.left_cents) : null;
}

// The owner key and the passkeys it binds, read on the caller's connection at each check. Every signed owner read
// verifies against them: authority's, and G-18's owner-capital limits (packages/control/ventures/limits.ts).
const passkeyDocuments = async (c: pg.ClientBase | pg.Pool, entity: LegalEntityId): Promise<string[]> =>
	(await c.query("select document from owner_passkey where entity = $1 order by seq", [entity])).rows.map((r) => String(r.document));
export async function ownerKeys(c: pg.ClientBase | pg.Pool, key: KeyObject, entity: LegalEntityId): Promise<OwnerKeys> {
	return { key, passkeys: passkeysOf(key, entity, await passkeyDocuments(c, entity)) };
}

export function authority(cfg: Config) {
	const { pool, entity } = cfg;
	const t: Treasury = treasury(pool, entity);
	const applies = new Map<ActionKind, Apply>();
	const owner = (c: Db | pg.Pool) => ownerKeys(c, cfg.ownerKey, entity);

	// One authority transaction. Given the caller's transaction (db), it runs inside it under a savepoint, so a refusal
	// undoes only its own writes and the rest commits or rolls back with the caller's work, as control's tool calls need
	// (packages/control/tools/server.ts, G-70).
	async function run<T>(body: (c: Db) => Promise<T>, db?: Db): Promise<Result<T>> {
		const c = db ?? (await pool.connect());
		const [open, keep, undo] = db ? ["savepoint authority", "release savepoint authority", "rollback to savepoint authority"] : ["begin", "commit", "rollback"];
		try {
			await c.query(open);
			await c.query("select lock_chain_heads()");
			const value = await body(c);
			await c.query(keep);
			return { ok: true, value };
		} catch (e) {
			await c.query(undo);
			if (e instanceof Refused) return e.blockers ? { ok: false, reason: e.reason, blockers: e.blockers } : { ok: false, reason: e.reason };
			throw e;
		} finally {
			if (!db) c.release();
		}
	}

	const one = async (c: Db | pg.Pool, sql: string, values: unknown[]): Promise<Row | undefined> => (await c.query(sql, values)).rows[0];

	async function policyVersion(c: Db): Promise<string> {
		const r = await one(c, "select id from policy_version where entity = $1 order by version desc limit 1", [entity]);
		return r ? String(r.id) : refuse("wrong_entity");
	}

	async function append(c: Db, type: string, business: BusinessId | null, payload: object, role: RoleId | null = null): Promise<string> {
		const id = newId("event");
		await c.query("select append_event($1, $2, $3, $4, $5, $6, $7)", [id, type, entity, business, await policyVersion(c), payload, role]);
		return id;
	}

	async function titleOf(c: Db | pg.Pool, role: RoleId): Promise<{ title: RoleTitle; business: BusinessId | null }> {
		const r = await one(c, "select name, business from role where id = $1", [role]);
		if (!r || !(ROLE_TITLES as readonly unknown[]).includes(r.name)) return refuse("unknown_role");
		return { title: r.name as RoleTitle, business: (r.business as BusinessId | null) ?? null };
	}

	async function activeTitles(c: Db | pg.Pool): Promise<RoleTitle[]> {
		const rows = (await c.query("select distinct name from role")).rows.map((r) => r.name);
		return ROLE_TITLES.filter((x) => x === "owner" || rows.includes(x));
	}

	async function load(c: Db, id: ActionRequestId, lock = true): Promise<Request> {
		const r = await one(c, `select q.*, t.business from action_request q join task t on t.id = q.task where q.id = $1${lock ? " for update of q" : ""}`, [id]);
		if (!r) return refuse("wrong_state");
		return { id, task: r.task as TaskId, requester: r.requester as RoleId, digest: String(r.digest), action: r.action as Action, state: String(r.state), business: (r.business as BusinessId | null) ?? null, resubmits: (r.resubmits as ActionRequestId | null) ?? null };
	}

	async function setState(c: Db, id: ActionRequestId, from: string, to: string): Promise<void> {
		const r = await c.query("update action_request set state = $3 where id = $1 and state = $2", [id, from, to]);
		if (r.rowCount !== 1) refuse("wrong_state");
	}

	// Resolve a draft from the registries no agent can write (docs/spec/07-security.md#untrusted-input).
	async function resolve(d: Draft, at: Instant, plan?: NewPlan, staffing?: StaffingTerms): Promise<Action> {
		// Only an infra change brings a plan (G-55). A plan with any other kind is one no request names.
		if (plan && d.kind !== "infra.change") return refuse("unknown_plan");
		switch (d.kind) {
			case "purchase":
				return resolvePurchase(d, at);
			case "vendor.update_payment_details": {
				const v = await one(pool, "select merchant from vendor where entity = $1 and key = $2", [entity, d.vendor]);
				return v ? { ...d, merchant: String(v.merchant), usable_after_hours: PAYMENT_DETAILS_DELAY_HOURS } : refuse("unknown_vendor");
			}
			case "card.create":
			case "card.raise_limit": {
				// G-57: code caps a card's monthly limit at the sum of the tools, research and pilot envelopes.
				const { state } = await t.snapshot(at);
				const cap = state.envelopes.tools + state.envelopes.research + state.envelopes.pilot;
				return d.monthly_limit_cents > cap ? refuse("card_limit_above_envelopes") : d;
			}
			case "card.unfreeze":
			case "ledger.correction":
			case "venture.wind_down":
				return d;
			case "venture.release_tranche": {
				if ((await one(pool, "select state from business where id = $1 and entity = $2", [d.business, entity]))?.state !== "operating") return refuse("not_current");
				if (await unproven(pool, d.business)) return refuse("test_not_passed");
				const open = await one(pool, "select from action_request where state = 'pending_approval' and action ->> 'kind' = $1 and action ->> 'business' = $2", [d.kind, d.business]);
				return open ? refuse("tranche_pending") : d;
			}
			case "refund":
				return resolveRefund(pool, d);
			case "billing.pause":
				// The stop runbook pauses billing on a live connector of the request's own business, for the stop in force.
				return { ...d, provider: await liveProvider(pool, d), stop: await stopFor(d) };
			case "billing.resume":
				return resolveResume(pool, d);
			case "mail.send":
				return resolveMail(d);
			case "customer.change_contact":
				return resolveContactChange(d, at, null);
			case "infra.change":
				return resolveInfra(d, at, plan);
			case "staffing.request":
				// Only control's staffing module files one, with the terms and decider it computed under the chain heads
				// (packages/control/staffing). A draft an agent submits alone names no filed request.
				return staffing && staffing.request === d.staffing ? { ...d, terms: staffing } : refuse("not_filed");
			case "deploy.release": {
				const revision = revisionOf(d.app, d.commit);
				const f = await releaseFacts(pool, { ...d, revision });
				const why = releaseGate(f);
				if (why) return refuse(why);
				// The image is the one the executor previewed under this revision, never one a draft names (L141).
				const previewed = await one(pool, "select payload ->> 'image' as image from event where type = 'release.previewed' and business = $1 and payload ->> 'revision' = $2 order by seq desc limit 1", [d.business, revision]);
				return previewed ? { ...d, revision, image: String(previewed.image), pipeline: f.ci!.pipeline, preview_check: f.preview!.id } : refuse("no_preview_pass");
			}
			case "gitlab.create_project":
				return resolveProject(d);
			case "library.publish":
				// Only the approval of the version files one (filePublish), decided by the version's reviewer.
				return refuse("not_filed");
			default:
				// connector.grant_scope, connector.set_data_classes, ads.pause and mail.cancel_scheduled resolve against
				// registries no merged pull request builds yet.
				return refuse("registry_unavailable");
		}
	}

	// G-60's facts for a release (PR-12e): the commit's latest pipeline as the executor read it, QA's latest release
	// check of the commit, and the venture's open S1 and S2 tickets. Read at submit, at the GM's approval and again
	// before the capability, so a ticket filed or a check failed in between stops the release. `request` is the release's
	// own request once it has one, whose writes are not another's in flight.
	async function releaseFacts(c: Db | pg.Pool, a: { business: BusinessId; app: string; commit: string; rollback: string | null; revision: string; fixes: readonly string[] }, request: string | null = null): Promise<ReleaseFacts> {
		const serving = await one(
			c,
			`select d.payload ->> 'revision' as revision from event d where d.type = 'release.deployed' and d.business = $1 and d.payload ->> 'app' = $2 and d.payload ->> 'revision' <> $3
			and not exists (select from event b where b.type = 'release.rolled_back' and b.business = $1 and b.payload ->> 'action_request' = d.payload ->> 'action_request') order by d.seq desc limit 1`,
			[a.business, a.app, a.revision],
		);
		const ci = await one(c, "select pipeline, green from ci_result where business = $1 and commit_sha = $2 order by id desc limit 1", [a.business, a.commit]);
		const preview = await one(c, "select id, passed from preview_check where business = $1 and commit_sha = $2 and revision = $3 order by id desc limit 1", [a.business, a.commit, revisionOf(a.app, a.commit)]);
		const open = (
			await c.query(
				`select t.id from ticket t where t.business = $1 and t.severity in ('S1', 'S2') and t.state in ('new', 'triaged', 'in_progress', 'in_review', 'verifying')
				and not (t.id = any($2) and t.state = 'in_review' and exists (select from fix_merge f where f.ticket = t.id and f.business = t.business and f.release_commit = $3 and f.fixed and t.pull_request = '!' || f.merge_request and f.merged_at > t.filed_at)) order by t.id`,
				[a.business, a.fixes, a.commit],
			)
		).rows;
		const predates = (
			await c.query(
				`select distinct t.id from ticket t join fix_merge f on f.ticket = t.id and f.business = t.business where t.business = $1 and t.severity in ('S1', 'S2') and t.state = 'in_review' and t.id = any($2)
				and f.release_commit = $3 and f.fixed and t.pull_request = '!' || f.merge_request and f.merged_at <= t.filed_at order by t.id`,
				[a.business, a.fixes, a.commit],
			)
		).rows;
		const busy = await one(c, "select app_in_flight($1, $2, $3, null) as busy", [a.business, a.app, request]);
		return {
			ci: ci ? { pipeline: Number(ci.pipeline), green: ci.green === true } : null,
			preview: preview ? { id: String(preview.id), passed: preview.passed === true } : null,
			open_s1_s2: open.map((r) => String(r.id)),
			fix_predates: predates.map((r) => String(r.id)),
			rollback: a.rollback,
			revision: a.revision,
			serving: serving ? String(serving.revision) : null,
			in_flight: busy?.busy === true,
		};
	}

	async function liveProvider(c: Db | pg.Pool, d: { business: BusinessId; connector: string }): Promise<string> {
		const r = await one(c, "select c.provider from connector c join business b on b.id = c.business where b.entity = $1 and c.business = $2 and c.id = $3 and c.state = 'live'", [entity, d.business, d.connector]);
		return r ? String(r.provider) : refuse("unknown_connector");
	}

	// The owner stops in force, earliest first.
	const stopsInForce = async (c: Db | pg.Pool) => (await c.query("select * from hold where class = 'stop' and released_at is null order by placed_at, id")).rows.map(holdOf);
	// Those that cover a billing pause. A pause runs while one does, and nothing restores it until none does
	// (docs/spec/07-security.md#the-owner-stop).
	const over = (stops: readonly (Hold | OwnerStop)[], d: { business: BusinessId; connector: ConnectorId }) => stops.filter((s) => covers(s, { entity, business: d.business, kind: "billing.pause", connector: d.connector }));

	// The owner stop a billing pause is made for: the earliest in force that covers it. None for a pause no stop made.
	async function stopFor(d: DraftOf<"billing.pause">): Promise<HoldId | null> {
		return over(await stopsInForce(pool), d)[0]?.id ?? null;
	}

	// The billing a stop paused, to restart (docs/spec/07-security.md#the-owner-stop): the restore each pause write's
	// provider.called row recorded before it was sent, except a write Stripe answered as not landed, in one order. So a
	// write in flight when the owner resumed is restored too. Per target the latest wins: a write is sent again only
	// when the one before did not land, so it holds what the target was before the stop changed it. An earlier resume
	// of the pause whose run ended keeps only the restores its final receipt names as left or unknown. The adapter sends
	// a restore only where the subscription is still as the pause left it. A pause no stop made, one a stop in force
	// still covers, one with a resume that may still run, or one with nothing left to restore, resolves to none. A
	// submit (`asked`) resolves to none once the owner rejected a resume of the pause, and, while a return of one
	// stands, unless it resubmits that one and comes from its requester. control's own opening (no `asked`) checks
	// neither, so the owner's owner.resume always restarts billing.
	async function resolveResume(c: Db | pg.Pool, d: DraftOf<"billing.resume">, asked?: { requester: RoleId; resubmits?: ActionRequestId }): Promise<ActionOf<"billing.resume">> {
		const provider = await liveProvider(c, d);
		const pause = await one(
			c,
			"select action from action_request where id = $1 and action ->> 'kind' = 'billing.pause' and action ->> 'business' = $2 and action ->> 'connector' = $3 and action ->> 'stop' is not null",
			[d.pause, d.business, d.connector],
		);
		if (!pause) return refuse("nothing_to_resume");
		if (over(await stopsInForce(c), d).length) return refuse("stop_in_force");
		if (await one(c, LIVE_RESUME, [d.pause])) return refuse("resume_open");
		if (asked) {
			if (await one(c, "select from action_request where action ->> 'kind' = 'billing.resume' and action ->> 'pause' = $1 and state = 'rejected'", [d.pause])) return refuse("resume_rejected");
			if (await one(c, `${STANDING_RETURN} and (q.id is distinct from $2 or q.requester <> $3)`, [d.pause, asked.resubmits ?? null, asked.requester])) return refuse("resume_returned");
		}
		const target = (x: { operation: string; params: Readonly<Record<string, string>> }) => canonical({ operation: x.operation, params: x.params });
		// What each earlier resume's run restored: its restores, less those its final receipt names. One never sent
		// restored nothing.
		const done = new Set(
			(
				await c.query(
					`select q.action -> 'restores' as restores, r.result from action_request q join receipt r on r.action_request = q.id
					where q.action ->> 'kind' = 'billing.resume' and q.action ->> 'pause' = $1 and r.result ->> 'trigger' in (${ENDED}) and r.result ->> 'answer' <> 'not_sent'`,
					[d.pause],
				)
			).rows.flatMap((e) => {
				const open = new Set([...(e.result.left ?? []), ...(e.result.unknown ?? [])].map(target));
				return (e.restores as StoredRestore[]).map(target).filter((t) => !open.has(t));
			}),
		);
		const rows = (
			await c.query(
				`select distinct on (e.payload -> 'restore' -> 'operation', e.payload -> 'restore' -> 'params') e.payload -> 'restore' as restore from event e
				where e.type = 'provider.called' and e.payload ->> 'action_request' = $1 and e.payload ? 'restore'
				and not exists (select from receipt r where r.action_request = $1 and r.result ->> 'call' = e.id and r.result ->> 'answer' = 'no_effect')
				order by e.payload -> 'restore' -> 'operation', e.payload -> 'restore' -> 'params', e.seq desc`,
				[d.pause],
			)
		)
			.rows.map((r) => r.restore as StoredRestore)
			.filter((x) => !done.has(target(x)));
		if (!rows.length) return refuse("nothing_to_resume");
		const restores = rows.sort((x, y) => (target(x) < target(y) ? -1 : 1));
		return { ...d, provider, void_open_invoices: (pause.action as ActionOf<"billing.pause">).void_open_invoices, restores };
	}

	// A lead is an inbound message of this business, and its one free-text recipient is the sender, never a Reply-To
	// the sender chose. It may receive public and business-internal data only (docs/spec/07-security.md). A customer
	// resolves to the latest contact on file. While that contact is pending, the only message is its confirmation link,
	// the body recordContact stored for it, which goes to the latest confirmed contact, the old address (G-23). A new
	// message needs a SendGrid connector of the business that the executor serves (no_sender, L69): a live one, or, while
	// the venture incubates, its approved or tested one, whose first call is a launch test. L41: a transactional one names an order or
	// charge of that customer, resolved as a refund's original charge is, to the sale's charge (unknown_sale), and only a
	// campaign, or a message that names no purpose, asks the launch gate's pass for the business's offer (launch_gate).
	// A reply answers its lead's own message, so it names no purpose (purpose_on_reply). L47 (G-25): the action stores no
	// address. It binds the row the recipient was read from, the lead's message or the chosen contact's seq, and the
	// SHA-256 of that row's address, which the executor checks against the same row at send time.
	async function resolveMail(d: DraftOf<"mail.send">): Promise<ActionOf<"mail.send">> {
		const open: readonly DataClass[] = ["public", "business_internal"];
		if ("lead" in d.to) {
			if (d.purpose !== undefined) return refuse("purpose_on_reply");
			const m = await one(pool, "select connector, mailbox, graph_id, from_address from mail_message where business = $1 and graph_id = $2 and from_address is not null", [d.business, d.to.lead]);
			if (!m) return refuse("unknown_lead");
			if (!d.data.every((x) => open.includes(x))) return refuse("data_flow");
			return { ...d, recipient_sha256: recipientSha256(String(m.from_address)), in_pattern: true, thread: { connector: m.connector as ConnectorId, mailbox: String(m.mailbox), message: String(m.graph_id) }, contact: null };
		}
		// Latest first, as contact.ts orders them (migration 0028). Written out, not imported, so authority.ts loads without
		// a connector package, as infra's mutation copy of core, db and control needs.
		const first = "order by recorded_at desc, seq desc";
		const latest = "select seq::text as seq, address, state, confirmation_sha256 from customer_contact where business = $1 and customer = $2";
		const c = await one(pool, `${latest} ${first} limit 1`, [d.business, d.to.customer]);
		if (!c) return refuse("unknown_customer");
		if (!d.data.every((x) => x === "customer_personal" || open.includes(x))) return refuse("data_flow");
		const confirmation = c.state !== "confirmed";
		const to = confirmation ? await one(pool, `${latest} and state = 'confirmed' ${first} limit 1`, [d.business, d.to.customer]) : c;
		if (confirmation && (d.body_sha256 !== c.confirmation_sha256 || !to)) return refuse("contact_pending");
		if (!(await one(pool, `select from connector c join business b on b.id = c.business where c.business = $1 and c.provider = $2 and ${SERVED}`, [d.business, NEW_MESSAGE_PROVIDER]))) return refuse("no_sender");
		const about = typeof d.purpose === "object" ? d.purpose.transactional : null;
		const sale = about
			? await one(
					pool,
					`select charge from processor_event where entity = $1 and business = $2 and customer = $3 and type = 'charge.succeeded' and ${"order" in about ? "order_ref" : "charge"} = $4 order by occurred_at, id limit 1`,
					[entity, d.business, d.to.customer, "order" in about ? about.order : about.charge],
				)
			: null;
		if (about && !sale) return refuse("unknown_sale");
		if (!confirmation && !sale && (!cfg.launch || (await cfg.launch(d.business)).length)) return refuse("launch_gate");
		return { ...d, recipient_sha256: recipientSha256(String(to?.address)), in_pattern: true, thread: null, contact: String(to?.seq), ...(sale ? { sale: String(sale.charge) } : {}) };
	}

	// G-23: a contact change names a customer on file and the lead the customer sent from the new address (L60): an
	// inbound message of this business with a sender, read as a reply reads its lead (unknown_lead). Its sender is the new
	// address, so no draft, and no session's transcript, holds one (G-25). An address that is the customer's latest
	// contact would change nothing. The link goes to the latest confirmed contact, the old address. Read in contact.ts's
	// order. L47 and L53: the action stores no address. It binds the lead's message as a reply does, that contact by its
	// row's seq and its address's SHA-256, and the new address by the contact_request row written here, as
	// office_control, by its seq and SHA-256. The approval's apply reads that row (packages/control/tools/contact.ts).
	// L58: the row is written only `into` the transaction that records the request, prepare's `again`, which checks the
	// draft again under the chain heads, so a submit refused after resolve, or one that fails before its request, leaves
	// no row. resolve() checks the draft for routing alone: it writes no row and binds none, and its action is never
	// recorded.
	async function resolveContactChange(d: DraftOf<"customer.change_contact">, at: Instant, into: Db | null): Promise<ActionOf<"customer.change_contact">> {
		const latest = "select seq::text as seq, address from customer_contact where business = $1 and customer = $2";
		const first = "order by recorded_at desc, seq desc limit 1";
		const now = await one(into ?? pool, `${latest} ${first}`, [d.business, d.customer]);
		const confirmed = await one(into ?? pool, `${latest} and state = 'confirmed' ${first}`, [d.business, d.customer]);
		if (!now || !confirmed) return refuse("unknown_customer");
		const m = await one(into ?? pool, "select connector, mailbox, graph_id, from_address from mail_message where business = $1 and graph_id = $2 and from_address is not null", [d.business, d.lead]);
		if (!m) return refuse("unknown_lead");
		const address = String(m.from_address);
		if (now.address === address) return refuse("no_change");
		const asked = into ? await one(into, "insert into contact_request (business, customer, address, recorded_at) values ($1, $2, $3, $4) returning seq::text as seq", [d.business, d.customer, address, at]) : null;
		const thread = { connector: m.connector as ConnectorId, mailbox: String(m.mailbox), message: String(m.graph_id) };
		return { ...d, thread, requested: { seq: String(asked?.seq ?? ""), sha256: recipientSha256(address) }, previous: { contact: String(confirmed.seq), sha256: recipientSha256(String(confirmed.address)) }, in_pattern: true };
	}

	// A14 and A12 (docs/spec/18-venture-infrastructure.md#the-internal-gitlab): the venture's project is named by its
	// business id in lower case, the path the executor's GitLab connector builds, and carries the dependencies the
	// business's decided license_exception cases allow now, which its execution installs with the CI template. control
	// reads them from the case events, in their chain's order, so no agent names its own exceptions, and the digest the GM
	// approves covers them.
	async function resolveProject(d: DraftOf<"gitlab.create_project">): Promise<ActionOf<"gitlab.create_project">> {
		return { ...d, project: d.business.toLowerCase(), exceptions: await licenseExceptions(pool, entity, d.business) };
	}

	// G-13 and G-23: the vendor's dated quote must agree with the purchase's price and term, and the payment details
	// are the latest row already usable.
	async function resolvePurchase(d: DraftOf<"purchase">, at: Instant): Promise<ActionOf<"purchase">> {
		const v = await one(pool, "select merchant from vendor where entity = $1 and key = $2", [entity, d.vendor]);
		if (!v) return refuse("unknown_vendor");
		const q = await one(pool, "select * from vendor_quote where entity = $1 and vendor = $2 and quoted_at <= $3 order by quoted_at desc limit 1", [entity, d.vendor, at]);
		if (!q) return refuse("no_quote");
		if (Number(q.unit_cents) !== d.terms.unit_cents || q.period !== d.terms.period || Number(q.min_term_months) !== d.terms.min_term_months) return refuse("quote_mismatch");
		const p = await one(pool, "select * from payment_details where entity = $1 and vendor = $2 and usable_from <= $3 order by usable_from desc limit 1", [entity, d.vendor, at]);
		if (!p) return refuse("no_payment_details");
		// A purchase pays for the test of its own venture alone, whose results control counts it into (L164).
		if (d.experiment && !(await one(pool, "select from experiment x left join idea i on i.id = x.idea where x.id = $1 and $2 in (x.business, i.business)", [d.experiment, d.business]))) return refuse("unknown_experiment");
		const { policy } = await t.snapshot(at);
		return {
			...d,
			merchant: String(v.merchant),
			checkout_domain: String(p.checkout_domain),
			payment_details: String(p.payment_ref),
			quoted_at: iso(q.quoted_at as Date),
			amount_cents: commitmentCents(d.terms, policy.forecast_horizon_months) as Cents,
			currency: "USD",
		};
	}

	// The charge registry is the processor's own record of its sales, as the executor stored them from verified
	// webhooks. A refund names a charge of its own business, for no more than the charge has left to refund
	// (refundLeft), and its destination is that charge (docs/spec/05-treasury.md#payment-rails).
	async function resolveRefund(c: Db | pg.Pool, d: DraftOf<"refund">): Promise<ActionOf<"refund">> {
		const left = await refundLeft(c, entity, d.business, d.charge);
		if (left === null) return refuse("unknown_charge");
		if (d.amount_cents <= 0 || d.amount_cents > left) return refuse("refund_above_charge");
		return { ...d, original_charge: d.charge, currency: "USD" };
	}

	// G-55: an infra change brings the new plan it names, which only infra's submit builds, so no other caller opens
	// one: a plan of the draft's own business, or of company hosting, that no request named before. Authority parses
	// the plan and checks its digest against the body, so the board votes on the body's own digest. It resolves to that
	// digest, the provider's vendor row, ledger account 5400, and the plan's monthly cost as treasury's terms, whose
	// amount is the recurring cost rule's: the horizon times the monthly cost.
	async function resolveInfra(d: DraftOf<"infra.change">, at: Instant, plan?: NewPlan): Promise<ActionOf<"infra.change">> {
		if (!plan) return refuse("plan_required");
		const parsed = parsePlan(plan.body);
		if (plan.id !== d.plan || !parsed.ok || parsed.value.entity !== entity || parsed.value.business !== d.business) return refuse("unknown_plan");
		// The body is stored as given, so it must be the parsed plan, and the digest the body's own.
		const digest = planDigest(parsed.value);
		if (plan.digest !== digest || planDigest(plan.body) !== digest) return refuse("digest_mismatch");
		const body = plan.body;
		const v = await one(pool, "select merchant from vendor where entity = $1 and key = $2", [entity, body.provider]);
		if (!v) return refuse("unknown_vendor");
		const { policy } = await t.snapshot(at);
		const terms = body.cost.terms;
		return { ...d, plan_digest: digest, vendor: body.provider as string as VendorKey, merchant: String(v.merchant), account: "5400" as LedgerAccount, terms, amount_cents: commitmentCents(terms, policy.forecast_horizon_months) as Cents, currency: "USD" };
	}

	// The new plan an infra change brings, stored as `submitted` with its digest and `change.planned` in the
	// transaction that records its request, so a refused request leaves no plan behind.
	async function storePlan(c: Db, p: NewPlan, requester: RoleId, at: Instant): Promise<void> {
		await c.query("insert into change_plan (id, business, requester, entity, digest, body, submitted_at) values ($1, $2, $3, $4, $5, $6, $7)", [p.id, p.body.business, requester, entity, p.digest, p.body, at]);
		await append(c, "change.planned", p.body.business, { plan: p.id, digest: p.digest, requester, resources: p.body.resources.map((x) => x.id) }, requester);
	}

	// The amount routing and materiality judge.
	const spendOf = (a: Action): Cents | null => (a.kind === "purchase" || a.kind === "refund" || a.kind === "infra.change" || a.kind === "venture.release_tranche" ? a.amount_cents : null);

	async function openException(c: Db, q: Request, act: string, at: Instant): Promise<OwnerExceptionId> {
		const ox = newId("owner_exception");
		await c.query("insert into owner_exception (id, business, deadline, act, action_request) values ($1, $2, $3, $4, $5)", [ox, q.business, plusHours(at, 7 * 24), act, q.id]);
		await append(c, "owner.exception_opened", q.business, { action_request: q.id, owner_exception: ox, act });
		return ox;
	}

	async function addHop(c: Db, q: Request, hop: number, approvers: readonly RoleTitle[], reason: string): Promise<void> {
		await c.query("insert into approval_hop (action_request, hop, approvers, reason) values ($1, $2, $3, $4)", [q.id, hop, approvers, reason]);
		await append(c, "approval.requested", q.business, { action_request: q.id, hop, approvers, reason });
	}

	type Submitted = { request: ActionRequestId; digest: string; state: "pending_approval" | "approved"; approvers: readonly RoleTitle[]; owner_exception: OwnerExceptionId | null; standing: StandingAuthorizationId | null };

	type Submission = { requester: RoleId; task: TaskId; draft: unknown; at: Instant; resubmits?: ActionRequestId };

	// Submit a draft: resolve it, digest it, route it, and record the request, its first hop and their events. An infra
	// change brings the new plan it names, which is stored in the transaction that records the request (G-55).
	async function submit(r: Submission, plan?: NewPlan, staffing?: StaffingTerms): Promise<Result<Submitted>> {
		const ready = await prepare(r, plan, staffing);
		return ready.ok ? ready.value() : ready;
	}

	// A submit's reads and routing, which hold no lock, and then its record, in a transaction of its own or in the
	// caller's (db). control resolves a tool call's request first and records it inside the call's transaction, after
	// the call's own agent.tool_called row, so neither commits without the other (G-70).
	async function prepare(r: Submission, plan?: NewPlan, staffing?: StaffingTerms): Promise<Result<(db?: Db) => Promise<Result<Submitted>>>> {
		const parsed = parseDraft(r.draft);
		if (!parsed.ok) return { ok: false, reason: "invalid_draft" };
		const d = parsed.value;
		if (d.entity !== entity) return { ok: false, reason: "wrong_entity" };
		// The digest covers action.business, and routing, holds and the capability judge by it, so it is the task's, and
		// the task's business is this entity's.
		const task = await one(pool, "select t.business, b.entity from task t left join business b on b.id = t.business where t.id = $1", [r.task]);
		if (!task || task.business !== d.business) return { ok: false, reason: "wrong_business" };
		if (task.entity !== null && task.entity !== entity) return { ok: false, reason: "wrong_entity" };
		let action: Action;
		let requester: RoleTitle;
		let active: RoleTitle[];
		let spend: Approver | null = null;
		try {
			// A GM or worker acts for its own business alone (docs/spec/04-authority.md), so routing by title never takes
			// another business's GM for this one's.
			const who = await titleOf(pool, r.requester);
			if (who.business !== null && d.business !== null && who.business !== d.business) return { ok: false, reason: "requester_in_other_business" };
			requester = who.title;
			if (!(REQUESTERS[d.kind] ?? [requester]).includes(requester)) return { ok: false, reason: "not_requester" };
			action = await resolve(d, r.at, plan, staffing);
			active = await activeTitles(pool);
			// A refund routes by its amount on the same ladder. It reserves nothing: its sale's holdback already covers it.
			if (action.kind === "purchase" || action.kind === "refund" || action.kind === "infra.change")
				spend = await t.route({
					amount: action.amount_cents,
					business: action.business as never,
					vendor: action.kind === "refund" ? (`refund/${action.original_charge}` as VendorKey) : action.vendor,
					at: r.at,
					...(LADDER.includes(requester as Approver) ? { requester: requester as Approver } : {}),
					// Company hosting, which names no business, routes from the CEO up (G-55).
					active: APPROVERS.filter((a) => active.includes(a as RoleTitle) && (action.business !== null || (a !== "gm" && a !== "director"))),
				});
		} catch (e) {
			if (e instanceof Refused) return { ok: false, reason: e.reason };
			throw e;
		}
		const routed = route({ kind: action.kind, requester, active, spend, inPattern: "in_pattern" in action ? action.in_pattern : false, staff: action.kind === "staffing.request" ? action.terms.decider : null });
		if (routed.route === "refused") return { ok: false, reason: routed.reason };
		// A billing.resume and a refund resolve again in the transaction that records them, which lock_chain_heads() runs
		// one at a time with every other authority transaction, so two resumes of one pause never open at once and two
		// refunds of one charge never commit more than it has left. A refund that resolves at all resolves to the same
		// action, so its routing stands. A contact change resolves again there too, and writes its contact_request row in
		// that transaction (L58). Only the fields a submitter may set reach record(): a caller's object can carry others,
		// such as `supersedes`, which only owner.resume sets.
		const asked = { requester: r.requester, task: r.task, at: r.at, ...(r.resubmits ? { resubmits: r.resubmits } : {}) };
		const again = async (c: Db): Promise<Action> =>
			d.kind === "billing.resume" ? resolveResume(c, d, asked) : d.kind === "refund" ? resolveRefund(c, d) : d.kind === "customer.change_contact" ? resolveContactChange(d, r.at, c) : action;
		return {
			ok: true,
			value: (db?: Db) =>
				run(async (c) => {
					// Judged under the chain heads, so of two submits of one new plan the second is refused, not a duplicate key.
					if (d.kind === "infra.change" && plan) {
						if (await one(c, "select from change_plan where id = $1", [plan.id])) return refuse("plan_exists");
						await storePlan(c, plan, r.requester, r.at);
					}
					return record(c, { ...asked, action: await again(c), routed });
				}, db),
		};
	}

	// Record a resolved, routed request: the request, its first hop and their events.
	async function record(c: Db, r: { requester: RoleId; task: TaskId; action: Action; routed: Exclude<ReturnType<typeof route>, { route: "refused" }>; at: Instant; resubmits?: ActionRequestId; supersedes?: readonly ActionRequestId[] }): Promise<Submitted> {
		const { action, routed } = r;
		const digest = digestOf(action);
		const auto = cfg.operating.auto_approve_action_kinds.includes(action.kind) && checkAutoApprove([action.kind]).length === 0;
		const id = newId("action_request");
		const state = auto ? "approved" : "pending_approval";
		await c.query("insert into action_request (id, task, requester, digest, action, state, resubmits) values ($1, $2, $3, $4, $5, $6, $7)", [id, r.task, r.requester, digest, action, state, r.resubmits ?? null]);
		const q = await load(c, id);
		const supersedes = r.supersedes?.length ? { supersedes: r.supersedes, reason: "owner_resume" } : {};
		await append(c, "action.requested", q.business, { action_request: id, kind: action.kind, digest, requester: r.requester, ...supersedes }, r.requester);
		if (auto) return { request: id, digest, state, approvers: [], owner_exception: null, standing: null };
		const approvers: readonly RoleTitle[] = routed.route === "approvers" ? routed.titles : ["owner"];
		await addHop(c, q, 1, approvers, "routed");
		const ox = routed.route === "owner_exception" ? await openException(c, q, `approve ${action.kind}: ${NO_APPROVER}`, r.at) : null;
		const standing = routed.route === "approvers" && approvers.length === 1 && approvers[0] === "owner" ? await approveUnderStanding(c, q, r.at) : null;
		return { request: id, digest, state: standing ? "approved" : state, approvers, owner_exception: ox, standing };
	}

	const standingOf = (row: Row): StandingAuthorization => ({ ...(row as StandingAuthorization), signed_at: iso(row.signed_at as Date), expires_at: iso(row.expires_at as Date) });

	// A request routed to the owner that a live standing authorization covers is approved under it: the decision names
	// the owner who signed it and cites its sta_ id. The chain-head lock run() holds serializes the period cap's sum.
	async function approveUnderStanding(c: Db, q: Request, at: Instant): Promise<StandingAuthorizationId | null> {
		if (!isCoverable(q.action.kind)) return null;
		// Each authorization with what the requests approved under it in its period commit.
		const rows = (
			await c.query(
				`select s.*, (select coalesce(sum((r.action ->> 'amount_cents')::bigint), 0) from decision d join action_request r on r.id = d.action_request
				where d.standing_authorization = s.id and d.decided_at >= $4::timestamptz - make_interval(days => (s.caps ->> 'period_days')::integer))::bigint as used
				from standing_authorization s where s.entity = $1 and s.kind = $2 and s.business = $3 order by s.expires_at, s.id collate "C"`,
				[entity, q.action.kind, q.business, at],
			)
		).rows;
		for (const row of rows) {
			const { used, ...sta } = row;
			const s = standingOf(sta);
			if (coverMiss(s, q.action, at, Number(used)) !== null) continue;
			const id = newId("decision");
			const expires = new Date(Math.min(Date.parse(s.expires_at), Date.parse(q.action.expires_at))).toISOString();
			await c.query(
				`insert into decision (id, action_request, requester, digest, approver, outcome, decided_at, expires_at, policy_version, standing_authorization)
				values ($1, $2, $3, $4, $5, 'approved', $6, $7, $8, $9)`,
				[id, q.id, q.requester, q.digest, s.owner, at, expires, await policyVersion(c), s.id],
			);
			await append(c, "approval.decided", q.business, { action_request: q.id, decision: id, outcome: "approved", digest: q.digest, standing_authorization: s.id });
			await setState(c, q.id, "pending_approval", "approved");
			return s.id;
		}
		return null;
	}

	// The owner signs a standing authorization: a kind the registry lets one cover, a business of this entity, caps and
	// an expiry of at most 90 days.
	async function signStanding(signed: string, session?: OwnerSession): Promise<Result<StandingAuthorizationId>> {
		return run(async (c) => {
			const doc = verifyDocument(signed, await owner(c), STANDING_KEYS);
			if (!doc.ok) return refuse("owner_signature_required");
			const p = parseStanding(doc.value);
			if (!p.ok) return refuse(p.reason);
			const s = p.value;
			if (s.entity !== entity) return refuse("wrong_entity");
			if ((await titleOf(c, s.owner)).title !== "owner") return refuse("owner_signature_required");
			if ((await one(c, "select entity from business where id = $1", [s.business]))?.entity !== entity) return refuse("wrong_entity");
			const id = newId("standing_authorization") as StandingAuthorizationId;
			const terms = [entity, s.owner, s.kind, s.business, s.counterparty, JSON.stringify(s.caps), JSON.stringify(s.conditions), s.signed_at, s.expires_at];
			const added = await one(
				c,
				"insert into standing_authorization (entity, owner, kind, business, counterparty, caps, conditions, signed_at, expires_at, id, signature) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) on conflict on constraint standing_terms do nothing returning id",
				[...terms, id, JSON.parse(signed).signature],
			);
			// A replay of the same signed terms changes nothing and returns the authorization they already made.
			if (!added) {
				const prior = await one(c, "select id from standing_authorization where (entity, owner, kind, business, counterparty, caps, conditions, signed_at, expires_at) = ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)", terms);
				return (prior as Row).id as StandingAuthorizationId;
			}
			await append(c, "standing_authorization.signed", s.business, { standing_authorization: id, kind: s.kind, counterparty: s.counterparty, caps: s.caps, expires_at: s.expires_at, ...withSession(session) }, s.owner);
			return id;
		});
	}

	async function decisionsOf(c: Db, q: Request): Promise<Decision[]> {
		const rows = (await c.query("select d.*, r.name as title, array(select claim from decision_citation x where x.decision = d.id order by claim) as citations from decision d join role r on r.id = d.approver where d.action_request = $1 order by d.decided_at, d.id", [q.id])).rows;
		return rows.map((d) => {
			const base = { id: d.id, request: q.id, requester: d.requester, digest: d.digest, policy_version: d.policy_version, decided_at: iso(d.decided_at), challenger: d.challenger, citations: d.citations };
			const by = d.standing_authorization ? { via: "standing" as const, role: d.approver, standing: d.standing_authorization } : { via: "role" as const, role: d.approver, title: d.title };
			const outcome: DecisionOutcome = d.outcome === "approved" ? { outcome: "approved", expires_at: iso(d.expires_at) } : d.outcome === "returned" ? { outcome: "returned", fields: d.fields } : { outcome: "rejected", reason: d.reason ?? "" };
			return { ...base, by, ...outcome } as Decision;
		});
	}

	async function latestHop(c: Db, q: Request): Promise<{ hop: number; approvers: RoleTitle[] }> {
		const h = await one(c, "select hop, approvers from approval_hop where action_request = $1 order by hop desc limit 1", [q.id]);
		return h ? { hop: Number(h.hop), approvers: h.approvers as RoleTitle[] } : refuse("not_routed");
	}

	// The role's title, when the latest hop routed the request to it and the role is not another business's. A staffing
	// request routed to a director is that venture's pool director's alone, as control filed it.
	async function routedTitle(c: Db, q: Request, role: RoleId): Promise<RoleTitle> {
		const { title, business } = await titleOf(c, role);
		if (business !== null && business !== q.business) return refuse("not_routed");
		if (q.action.kind === "staffing.request" && title === "director" && q.action.terms.director !== role) return refuse("not_routed");
		return (await latestHop(c, q)).approvers.includes(title) ? title : refuse("not_routed");
	}

	async function delegationActive(c: Db | pg.Pool, role: RoleId, title: RoleTitle, kind: ActionKind): Promise<boolean> {
		if (title === "owner") return true;
		const r = await one(c, "select revoked from delegation where role = $1 and kind = $2 order by version desc limit 1", [role, ACTION_KINDS[kind].permission]);
		return r !== undefined && r.revoked === false;
	}

	async function checkCitations(ids: readonly MemoryClaimId[], at: Instant): Promise<void> {
		if (!ids.length) return;
		const claims = await cfg.claims(ids);
		if (ids.some((id) => !isCurrentClaim(claims.get(id), at))) refuse("stale_citation");
	}

	async function earlierReturns(c: Db, q: Request): Promise<ReturnableField[][]> {
		const r = await c.query(
			`with recursive chain(id) as (select resubmits from action_request where id = $1 union all select q.resubmits from action_request q join chain on q.id = chain.id where q.resubmits is not null)
			select d.fields from decision d join chain on d.action_request = chain.id where d.outcome = 'returned'`,
			[q.id],
		);
		return r.rows.map((x) => x.fields);
	}

	// Escalate the request one hop: to the next approver, or to an owner exception at the hop cap or the owner. The owner
	// answers instead.
	async function escalateIn(c: Db, q: Request, from: RoleTitle, reason: "returned_again" | "escalated", at: Instant) {
		const { hop } = await latestHop(c, q);
		const next = escalate(q.action.kind, hop, from, (await titleOf(c, q.requester)).title, await activeTitles(c));
		if (next.route === "approvers") {
			await addHop(c, q, hop + 1, next.titles, reason);
			return { escalated: next.titles, owner_exception: null };
		}
		if (next.route === "owner_exception") {
			await addHop(c, q, hop + 1, ["owner"], reason);
			return { escalated: ["owner"] as RoleTitle[], owner_exception: await openException(c, q, `decide ${q.action.kind} ${q.id}: ${next.reason}`, at) };
		}
		return refuse(next.reason);
	}

	// `applied`: what the kind's registered apply did, when one ran.
	type Decided = { decision: DecisionId | null; state: string; escalated: readonly RoleTitle[] | null; owner_exception: OwnerExceptionId | null; applied?: Readonly<Record<string, unknown>> };

	// The publish of an approved design or code version, filed and decided in the transaction that approves it (db): the
	// version's review is the approval, so its reviewer decides, under a live `infra` delegation of its own, and the
	// request is approved or the version is not (docs/spec/19-company-library.md#design-and-code). control resolves the
	// slug and the commit from the version's own row. The request belongs to the task that made the version, so its
	// business is that task's.
	async function filePublish(r: { item: LibraryItemId; version: string; reviewer: RoleId; at: Instant }, db: Db): Promise<Result<ActionRequestId>> {
		return run(async (c) => {
			const v = await one(
				c,
				`select i.name as slug, v.commit_sha, v.author, t.id as task, t.business from library_version v join library_item i on i.id = v.item join task t on t.id = v.provenance ->> 'task'
				where v.item = $1 and v.version = $2 and i.entity = $3 and v.status = 'approved' and v.commit_sha is not null`,
				[r.item, r.version, entity],
			);
			if (!v) return refuse("not_approved");
			const expires_at = plusHours(r.at, PUBLISH_HOURS);
			const action: ActionOf<"library.publish"> = { kind: "library.publish", entity, business: (v.business as BusinessId | null) ?? null, item: r.item, version: r.version, slug: String(v.slug), commit: String(v.commit_sha), expires_at };
			const { title } = await titleOf(c, r.reviewer);
			const { request, state } = await record(c, { requester: v.author as RoleId, task: v.task as TaskId, action, routed: { route: "approvers", titles: [title] }, at: r.at });
			if (state === "pending_approval") await decideIn(c, { request, approver: r.reviewer, outcome: { outcome: "approved", expires_at }, at: r.at });
			return request;
		}, db);
	}

	// A routed approver decides. A material decision needs its challenge, every cited claim must be current, and a
	// second return for the same field escalates instead, or, for a kind with fixed approvers, rejects the request.
	// Given the caller's transaction (db), the decision commits with the caller's work or not at all.
	type Deciding = { request: ActionRequestId; approver: RoleId; outcome: DecisionOutcome; challenger?: RoleId; citations?: readonly MemoryClaimId[]; at: Instant; session?: OwnerSession };
	const decide = (r: Deciding, db?: Db): Promise<Result<Decided>> => run((c) => decideIn(c, r), db);
	async function decideIn(c: Db, r: Deciding): Promise<Decided> {
		const q = await load(c, r.request);
		if (q.state !== "pending_approval") return refuse("wrong_state");
		const apply = applies.get(q.action.kind);
		if (!apply && APPLIED_KINDS.includes(q.action.kind)) return refuse("apply_missing");
		const title = await routedTitle(c, q, r.approver);
		if (!(await delegationActive(c, r.approver, title, q.action.kind))) return refuse("no_delegation");
		// A CEO staffing decision cites the Controller's input, and so does the owner's policy change (06, G-38). A
		// trigger on decision refuses the same row.
		if (q.action.kind === "staffing.request" && (title === "ceo" || title === "owner") && !(await one(c, "select from staffing_input where staffing_request = $1", [q.action.staffing])))
			return refuse("controller_input_missing");
		// G-60: the GM approves a release only while its checks hold. A trigger on decision refuses the same row.
		if (q.action.kind === "deploy.release" && r.outcome.outcome === "approved") {
			const why = releaseGate(await releaseFacts(c, q.action, q.id));
			if (why) return refuse(why);
		}
		let o = r.outcome;
		if (o.outcome === "returned") {
			const allowed: readonly string[] = RETURNABLE_FIELDS[q.action.kind];
			if (!o.fields.every((f) => allowed.includes(f))) return refuse("free_text_return");
			const next = returnOrEscalate(q.action.kind, await earlierReturns(c, q), o.fields);
			if (next.kind === "escalate") return { decision: null, state: q.state, ...(await escalateIn(c, q, title, "returned_again", r.at)) };
			if (next.kind === "reject") o = { outcome: "rejected", reason: next.reason };
		}
		if (o.outcome === "approved") {
			const { state } = await stateOn(c, entity, r.at);
			if (requiresChallenge({ kind: q.action.kind, amount_cents: spendOf(q.action), limit_basis_cents: state.limitBasis }, cfg.operating.challenge)) {
				const ch = r.challenger ? await one(c, "select * from challenge where action_request = $1 and challenger = $2", [q.id, r.challenger]) : undefined;
				const challenge: Challenge | null = ch ? { ...(ch as Challenge), evidence_at: iso(ch.evidence_at as Date), conclusion_at: iso(ch.conclusion_at as Date) } : null;
				const why = challengeRefusal(challenge, q.requester, r.approver);
				if (why) return refuse(why);
			}
			await checkCitations(r.citations ?? [], r.at);
		}
		const id = newId("decision");
		await c.query(
			`insert into decision (id, action_request, requester, digest, approver, outcome, decided_at, expires_at, fields, reason, policy_version, challenger)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
			[id, q.id, q.requester, q.digest, r.approver, o.outcome, r.at, o.outcome === "approved" ? o.expires_at : null, o.outcome === "returned" ? o.fields : null, o.outcome === "rejected" ? o.reason : null, await policyVersion(c), r.challenger ?? null],
		);
		for (const claim of r.citations ?? []) await c.query("insert into decision_citation (decision, claim) values ($1, $2)", [id, claim]);
		await append(c, "approval.decided", q.business, { action_request: q.id, decision: id, outcome: o.outcome, digest: q.digest, ...(o.outcome === "returned" ? { fields: o.fields } : {}), ...withSession(r.session) }, r.approver);
		const s = approvalState((await latestHop(c, q)).approvers, q.digest as never, await decisionsOf(c, q));
		const to = s.state === "pending" ? "pending_approval" : s.state;
		if (to !== q.state) await setState(c, q.id, q.state, to);
		const applied = apply ? await apply(c, { request: q.id, action: q.action, business: q.business, decision: id, state: to, approver: r.approver, title, at: r.at, ...withSession(r.session) }) : null;
		if (applied && !applied.ok) return refuse(applied.reason);
		return { decision: id, state: to, escalated: null, owner_exception: null, ...(applied ? { applied: applied.value } : {}) };
	}

	// The module that owns a kind registers what its decision does in the decision's transaction (DecisionMade), once: a
	// second registration would replace the first without a word, so it throws.
	function onDecision<K extends ActionKind>(kind: K, apply: Apply<K>): void {
		if (applies.has(kind)) throw new Error(`authority: ${kind} already has an apply registered`);
		applies.set(kind, apply as unknown as Apply);
	}

	// The approver passes the decision up a level instead of deciding.
	async function escalateRequest(r: { request: ActionRequestId; by: RoleId; at: Instant }, db?: Db) {
		return run(async (c) => {
			const q = await load(c, r.request);
			if (q.state !== "pending_approval") return refuse("wrong_state");
			return escalateIn(c, q, await routedTitle(c, q, r.by), "escalated", r.at);
		}, db);
	}

	async function recordChallenge(r: { request: ActionRequestId; challenge: Challenge }): Promise<Result<null>> {
		return run(async (c) => {
			const q = await load(c, r.request, false);
			const x = r.challenge;
			await c.query(
				"insert into challenge (action_request, challenger, evidence_at, conclusion_at, challenger_route, proposer_route, routes_available, changed_outcome) values ($1, $2, $3, $4, $5, $6, $7, $8)",
				[q.id, x.challenger, x.evidence_at, x.conclusion_at, x.challenger_route, x.proposer_route, x.routes_available, x.changed_outcome],
			);
			await append(c, "challenge.recorded", q.business, { action_request: q.id, challenger: x.challenger, changed_outcome: x.changed_outcome }, x.challenger);
			return null;
		});
	}

	async function approvalsOf(c: Db, q: Request): Promise<(Decision & { outcome: "approved" })[]> {
		return (await decisionsOf(c, q)).filter((d): d is Decision & { outcome: "approved" } => d.outcome === "approved" && d.digest === q.digest);
	}

	// approved -> ready: treasury reserves a purchase's money, and a kind with no spend is ready at once. A retry after
	// a crash finds the treasury key spent and the reservation in place.
	async function reserve(r: { request: ActionRequestId; at: Instant }): Promise<Result<{ state: string; reservation: ReservationId | null }>> {
		const c0 = await pool.connect();
		let q: Request;
		let approvals: Decision[];
		try {
			q = await load(c0, r.request, false);
			approvals = await approvalsOf(c0, q);
		} finally {
			c0.release();
		}
		if (q.state !== "approved") return { ok: false, reason: "wrong_state" };
		if (ACTION_KINDS[q.action.kind].effect === "internal") return { ok: false, reason: "internal_kind" };
		const expired = approvals.some((d) => d.outcome === "approved" && Date.parse(d.expires_at) <= Date.parse(r.at));
		if (expired) {
			const done = await run(async (c) => {
				await setState(c, q.id, "approved", "expired");
				await append(c, "action.transitioned", q.business, { action_request: q.id, from: "approved", to: "expired", trigger: "approval_expired" });
				if (q.action.kind === "billing.resume") await openResume(c, q.action.pause, r.at);
				return null;
			});
			return done.ok ? { ok: false, reason: "approval_expired" } : done;
		}
		let reservation: ReservationId | null = null;
		const a = q.action;
		// G-55: treasury reserves a plan's cost only once the board approved that plan's digest, by two of three
		// seats or on the CEO's S1 path. The spend approval routed by the amount does not stand in for it.
		if (a.kind === "infra.change" && !(await one(pool, "select from change_plan where id = $1 and digest = $2 and state = 'approved'", [a.plan, a.plan_digest]))) return { ok: false, reason: "board_pending" };
		// A plan that costs nothing, such as one that removes or stops a resource, reserves nothing, as a kind with no
		// spend: treasury refuses a zero amount.
		if (a.kind === "purchase" || (a.kind === "infra.change" && a.amount_cents > 0)) {
			const by = approvals[0]?.by;
			const approver = by ? treasuryApprover(by) : null;
			if (!approver) return { ok: false, reason: "not_routed" };
			const experiment = a.kind === "purchase" && a.experiment ? { experiment: a.experiment } : {};
			const common = { key: `${q.id}/reserve`, actionRequest: q.id, business: a.business, vendor: a.vendor, category: a.category, ceilings: a.ceilings, approver, at: r.at, ...experiment };
			const outcome =
				a.terms.period === "once"
					? await t.reserve({ ...common, reservation: (reservation = newId("reservation") as ReservationId), terms: { ...a.terms, period: "once" } })
					: await t.subscribe({ ...common, subscription: newId("subscription"), owner: q.requester, terms: { ...a.terms, period: "month" } });
			const held = await one(pool, "select id from reservation where action_request = $1 order by month nulls first limit 1", [q.id]);
			if (outcome.kind === "rejected" || !held) {
				const done = await run(async (c) => setState(c, q.id, "approved", "rejected"));
				return done.ok ? { ok: false, reason: "treasury_rejected", ...(outcome.kind === "rejected" ? { treasury: outcome.reason } : {}) } : done;
			}
			reservation = a.terms.period === "once" ? (held.id as ReservationId) : null;
		}
		return run(async (c) => {
			await setState(c, q.id, "approved", "ready");
			if (q.action.kind !== "purchase") await append(c, "action.transitioned", q.business, { action_request: q.id, from: "approved", to: "ready", trigger: "reserved" });
			return { state: "ready", reservation };
		});
	}

	const holdOf = (h: Row): Hold | OwnerStop => {
		const ref = h.scope_ref as never;
		const s: Scope =
			h.scope === "action_class"
				? { scope: "action_class", business: ref, kind: h.kind as ActionKind }
				: h.scope === "connector"
					? { scope: "connector", connector: ref }
					: h.scope === "business"
						? { scope: "business", business: ref, except: h.except_kinds as ActionKind[] }
						: h.scope === "entity"
							? { scope: "entity", entity: ref }
							: { scope: "portfolio" };
		const placed_at = iso(h.placed_at as Date);
		return h.class === "stop" ? ({ ...s, id: h.id, class: "stop", placed_at } as OwnerStop) : ({ ...s, id: h.id, class: h.class, blocks: h.action_request, placed_at } as Hold);
	};

	const subjectOf = (a: Action) => ({ entity, business: a.business, kind: a.kind, connector: "connector" in a ? a.connector : null, ...("stop" in a ? { stop: a.stop } : {}) });

	async function guards(c: Db, approvals: readonly Decision[], kind: ActionKind): Promise<Guards> {
		const all = (await c.query("select * from hold where released_at is null")).rows.map(holdOf);
		const revoked = new Set<RoleId>();
		for (const d of approvals) if (!(await delegationActive(c, d.by.role, d.by.via === "role" ? d.by.title : "owner", kind))) revoked.add(d.by.role);
		return { holds: all.filter((h): h is Hold => h.class !== "stop"), stops: all.filter((h): h is OwnerStop => h.class === "stop"), revoked };
	}

	// What stops an infra change's apply now, as blockedBy() judges a capability (G-20): the owner's stops and the holds
	// over the plan's business, a spend approval of its request past its expiry or whose approver's `spend` delegation
	// is revoked, and the grant's issuer once its `infra` delegation is revoked. It runs in a transaction, so the write
	// freeze stops it too. infra's apply checks it before each applier call (G-55).
	async function blockers(x: { request: ActionRequestId; issuer: RoleId }, at: Instant): Promise<Result<Blocker[]>> {
		return run(async (c) => {
			const q = await load(c, x.request, false);
			const approvals = await approvalsOf(c, q);
			const subject = { ...subjectOf(q.action), expires_at: q.action.expires_at, approvals: approvals.map((d) => ({ decision: d.id, role: d.by.role, expires_at: d.expires_at })) };
			const out = blockedBy(subject, await guards(c, approvals, q.action.kind), at);
			const issuer = await one(c, "select revoked from delegation where role = $1 and kind = 'infra' order by version desc limit 1", [x.issuer]);
			return issuer?.revoked === false ? out : [...out, { blocker: "delegation_revoked" as const, role: x.issuer }];
		});
	}

	type Issued = { capability: CapabilityId; payload: CapabilityPayload; signature: string };

	// ready: control signs a capability for at most 10 minutes, after blockedBy() and the citations pass (G-20, G-29).
	// A request has one capability, and a retry gets it back while it is unclaimed and unexpired. Once it expires
	// unclaimed, the request moves to expired, then treasury releases each reservation in its own transaction under its
	// own key, so a retry after a crash releases what is left (docs/spec/03-domain-model.md).
	async function issue(r: { request: ActionRequestId; at: Instant }): Promise<Result<Issued>> {
		const out = await run(async (c): Promise<Issued | "expired" | { replaced: Blocker[] }> => {
			const q = await load(c, r.request);
			// An infra change runs under its plan's infra grant, never a capability, and its plan frees its cost
			// (packages/control/infra).
			if (q.action.kind === "infra.change") return refuse("no_capability");
			if (q.state !== "ready" && q.state !== "expired") return refuse("wrong_state");
			if (ACTION_KINDS[q.action.kind].effect === "internal") return refuse("internal_kind");
			const prior = await one(c, "select payload, signature, claimed_at, expires_at from capability where action_request = $1", [q.id]);
			if (prior && prior.claimed_at !== null) return refuse("already_issued");
			if (prior && (prior.expires_at as Date).getTime() <= Date.parse(r.at)) {
				if (q.state === "ready") {
					await setState(c, q.id, "ready", "expired");
					await append(c, "action.transitioned", q.business, { action_request: q.id, from: "ready", to: "expired", trigger: "capability_expired" });
				}
				return "expired";
			}
			if (q.state !== "ready") return refuse("wrong_state");
			const approvals = await approvalsOf(c, q);
			const subject = {
				...subjectOf(q.action),
				expires_at: q.action.expires_at,
				approvals: approvals.map((d) => ({ decision: d.id, role: d.by.role, expires_at: d.expires_at })),
			};
			const blockers = blockedBy(subject, await guards(c, approvals, q.action.kind), r.at);
			// A billing.resume that only ran out of time is replaced, so the owner always has one that can run.
			const timedOut = blockers.length > 0 && blockers.every((b) => b.blocker === "action_expired" || b.blocker === "approval_expired");
			if (q.action.kind === "billing.resume" && timedOut && (await expireResume(c, q.id, r.at))) {
				await openResume(c, q.action.pause, r.at);
				return { replaced: blockers };
			}
			if (blockers.length) return refuse("blocked", blockers);
			if (q.action.kind === "deploy.release") {
				const why = releaseGate(await releaseFacts(c, q.action, q.id));
				if (why) return refuse(why);
			}
			await checkCitations([...new Set(approvals.flatMap((d) => d.citations))], r.at);
			if (prior) {
				const payload = prior.payload as CapabilityPayload;
				return { capability: payload.capability, payload, signature: String(prior.signature) };
			}
			const reservation = q.action.kind === "purchase" && q.action.terms.period === "once" ? ((await one(c, "select id from reservation where action_request = $1", [q.id]))?.id as ReservationId) : null;
			const expiry = Math.min(Date.parse(r.at) + CAPABILITY_MAX_MINUTES * 60_000, ...approvals.map((d) => Date.parse(d.expires_at)), Date.parse(q.action.expires_at));
			const payload: CapabilityPayload = {
				capability: newId("capability"),
				request: q.id,
				digest: q.digest as never,
				kind: q.action.kind,
				entity,
				business: q.action.business,
				reservation,
				nonce: randomBytes(16).toString("hex"),
				idempotency_key: reservation ?? q.id,
				issued_at: r.at,
				expires_at: new Date(expiry).toISOString() as Instant,
			};
			const signed = signCapability(payload, cfg.signingKey);
			await c.query("insert into capability (id, action_request, nonce, issued_at, expires_at, payload, signature) values ($1, $2, $3, $4, $5, $6, $7)", [payload.capability, q.id, payload.nonce, payload.issued_at, payload.expires_at, payload, signed.signature]);
			await append(c, "capability.issued", q.business, { action_request: q.id, capability: payload.capability, expires_at: payload.expires_at });
			return { capability: payload.capability, ...signed };
		});
		if (out.ok && typeof out.value === "object" && "replaced" in out.value) return { ok: false, reason: "blocked", blockers: out.value.replaced };
		if (!out.ok || out.value !== "expired") return out as Result<Issued>;
		const open = (await pool.query("select id from reservation where action_request = $1 and state = 'open'", [r.request])).rows;
		for (const { id } of open) {
			const o = await t.release({ key: `${r.request}/expired/${id}`, reservation: id, at: r.at });
			if (o.kind === "rejected") return { ok: false, reason: "treasury_rejected", treasury: o.reason };
		}
		return { ok: false, reason: "capability_expired" };
	}

	// ready, for a kind no connector carries out (L163): the owner does it by hand. Where another kind gets a capability,
	// this opens one item for it on the Weekly batch, refused by the same blockers. While a hold or a stop covers the
	// request its item is withdrawn, and a new one opens once nothing blocks it. The approval counts as the item opens, and
	// the owner then has HAND_DAYS to answer. The request expires once they pass, once its window or approval passes before
	// an item could open, or once nobody wants its purchase: a role cancelled the subscription it would buy, or the launch
	// plan it is a step of is coming down. advance releases a one-off purchase's reservation, and the daily review a
	// subscription's months.
	async function askOwner(r: { request: ActionRequestId; at: Instant }): Promise<Result<{ owner_exception: OwnerExceptionId }>> {
		const out = await run(async (c): Promise<{ owner_exception: OwnerExceptionId } | "expired" | { held: Blocker[] }> => {
			const q = await load(c, r.request);
			if (!byHand(q.action.kind)) return refuse("not_by_hand");
			if (q.state !== "ready") return refuse("wrong_state");
			const x = { request: q.id, at: r.at, append: (type: string, payload: object) => append(c, type, q.business, payload) };
			const step = await openStep(c, q.id);
			const approvals = await approvalsOf(c, q);
			const subject = { ...subjectOf(q.action), expires_at: q.action.expires_at, approvals: approvals.map((d) => ({ decision: d.id, role: d.by.role, expires_at: d.expires_at })) };
			const blockers = blockedBy(subject, await guards(c, approvals, q.action.kind), r.at);
			const timed = (b: Blocker) => b.blocker === "action_expired" || b.blocker === "approval_expired";
			const unwanted = await one(c, "select from reservation r join subscription s on s.id = r.subscription where r.action_request = $1 and s.state in ('cancelled', 'ended') union all select from provisioning_plan where id = $2 and state <> 'running' limit 1", [q.id, q.action.kind === "purchase" ? (q.action.provisioning?.plan ?? null) : null]);
			if (unwanted || (step ? step.deadline.getTime() <= Date.parse(r.at) : blockers.some(timed))) {
				if (step) await withdrawStep(c, { ...x, step });
				await setState(c, q.id, "ready", "expired");
				await append(c, "action.transitioned", q.business, { action_request: q.id, from: "ready", to: "expired", trigger: "window_passed" });
				return "expired";
			}
			const held = blockers.filter((b) => !timed(b));
			if (held.length) {
				if (step) await withdrawStep(c, { ...x, step });
				return { held };
			}
			if (step) return { owner_exception: step.id };
			await checkCitations([...new Set(approvals.flatMap((d) => d.citations))], r.at);
			return { owner_exception: await askByHand(c, { ...x, action: q.action }) };
		});
		if (!out.ok) return out;
		if (out.value === "expired") return { ok: false, reason: "approval_expired" };
		return "held" in out.value ? { ok: false, reason: "blocked", blockers: out.value.held } : { ok: true, value: out.value };
	}

	// The owner's answer to a request they were asked to carry out: done ends it succeeded, and not done ends it failed
	// with why. Either stands though a hold or a stop came since, because it says what happened at the provider. A card's
	// new limit is recorded as the owner's entry of it is (G-17).
	async function answerByHand(c: Db, r: { exception: OwnerExceptionId; request: ActionRequestId; answer: HandAnswer; session?: OwnerSession }): Promise<Refusal | null> {
		const { request, answer: a } = r;
		const reason = String(a.reason ?? "").trim();
		if (a.outcome !== "done" && a.outcome !== "not_done") return "outcome_required";
		if ((a.outcome === "not_done" && !reason) || reason.length > 500) return "outcome_reason_required";
		const q = await load(c, request);
		const to = a.outcome === "done" ? "succeeded" : "failed";
		await setState(c, q.id, "ready", to);
		await append(c, "action.transitioned", q.business, { action_request: q.id, from: "ready", to, trigger: a.outcome === "done" ? "owner_did" : "owner_did_not", ...(reason ? { reason } : {}) });
		if (a.outcome === "done" && (q.action.kind === "card.create" || q.action.kind === "card.raise_limit")) await append(c, "card.limit_recorded", null, { owner_exception: r.exception, limit_cents: q.action.monthly_limit_cents, ...withSession(r.session) });
		return null;
	}

	// ready -> executing, once the executor has claimed the capability in the transaction that recorded provider.called.
	async function claimed(r: { request: ActionRequestId }): Promise<Result<null>> {
		return run(async (c) => {
			const q = await load(c, r.request);
			const k = await one(c, "select claimed_at from capability where action_request = $1", [q.id]);
			if (!k?.claimed_at) return refuse("not_claimed");
			await setState(c, q.id, "ready", "executing");
			return null;
		});
	}

	// A purchase that expired before the owner made it frees its money as a failed one does (L163).
	const unbought = (q: Request): boolean => q.state === "expired" && q.action.kind === "purchase";

	// executing -> the states the executor's outcome events report, in order (PR-08): ambiguous on a lost answer, then
	// succeeded or failed. A failed purchase releases its reservation. The executor reports failed only once a lookup
	// shows the request can no longer land (G-16), so nothing that may still land is released. A rerun applies nothing
	// new and finds the release spent.
	async function finish(r: { request: ActionRequestId; at: Instant }): Promise<Result<{ state: string }>> {
		const done = await run(async (c) => {
			const q = await load(c, r.request);
			if (!["executing", "ambiguous", "succeeded", "failed"].includes(q.state) && !unbought(q)) return refuse("wrong_state");
			const triggers = (await c.query("select payload ->> 'trigger' as trigger from event where type in ('action.executed', 'action.ambiguous') and payload ->> 'action_request' = $1 order by seq", [q.id])).rows;
			let state = q.state;
			for (const { trigger } of triggers) {
				const row = actionRequestLifecycle.rows.find((x) => x.event === trigger && x.from === state);
				if (!row) continue;
				await setState(c, q.id, state, row.to);
				await append(c, "action.transitioned", q.business, { action_request: q.id, from: state, to: row.to, trigger });
				state = row.to;
			}
			const reservation = state === "failed" || state === "expired" ? ((await one(c, "select id from reservation where action_request = $1 and state = 'open' and subscription is null", [q.id]))?.id as ReservationId | undefined) : undefined;
			return { state, reservation };
		});
		if (!done.ok) return done;
		if (done.value.reservation) {
			const o = await t.release({ key: `${r.request}/release`, reservation: done.value.reservation, at: r.at });
			if (o.kind === "rejected") return { ok: false, reason: "treasury_rejected", treasury: o.reason };
		}
		return { ok: true, value: { state: done.value.state } };
	}

	// The lifecycle past ready, which control's minute tick drives (L46): `claimed` for each ready request whose
	// capability the executor claimed, then `finish` for each executing or ambiguous request with outcome events, and for
	// each failed one, or purchase that expired unbought, whose reservation is still open. The executor writes events only.
	// Each pass reads the state that exists, so a rerun applies nothing new, and a request cut off after its claim stays
	// executing until the executor's recovery records its outcome. A request another pass moved first answers wrong_state, which is no fault. Any other
	// refusal is reported after the pass has tried every request.
	async function advance(at: Instant): Promise<void> {
		const claimedNow = await pool.query(
			`select q.id from action_request q join capability k on k.action_request = q.id
			where q.action ->> 'entity' = $1 and q.state = 'ready' and k.claimed_at is not null order by q.id`,
			[entity],
		);
		const outcomes = async () =>
			(
				await pool.query(
					`select q.id from action_request q where q.action ->> 'entity' = $1
					and (q.state in ('executing', 'ambiguous') and exists (select from event e where e.type in ('action.executed', 'action.ambiguous') and e.payload ->> 'action_request' = q.id)
						or (q.state = 'failed' or q.state = 'expired' and q.action ->> 'kind' = 'purchase') and exists (select from reservation r where r.action_request = q.id and r.state = 'open' and r.subscription is null))
					order by q.id`,
					[entity],
				)
			).rows;
		const refused: string[] = [];
		const note = (id: string, r: Result<unknown>) => void (!r.ok && r.reason !== "wrong_state" && refused.push(`${id}: ${r.reason}`));
		for (const { id } of claimedNow.rows) note(id, await claimed({ request: id }));
		for (const { id } of await outcomes()) note(id, await finish({ request: id, at }));
		if (refused.length) throw new Error(`the request lifecycle refused ${refused.join(", ")}`);
	}

	const scopeRef = (s: Scope): string | null => (s.scope === "action_class" || s.scope === "business" ? s.business : s.scope === "connector" ? s.connector : s.scope === "entity" ? s.entity : null);

	async function insertHold(c: Db, s: Scope, cls: string, by: RoleId, blocks: ActionRequestId | null, at: Instant): Promise<HoldId> {
		const id = newId("hold");
		await c.query("insert into hold (id, scope, scope_ref, class, placed_by, kind, except_kinds, action_request, placed_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
			id,
			s.scope,
			scopeRef(s),
			cls,
			by,
			s.scope === "action_class" ? s.kind : null,
			s.scope === "business" ? s.except : [],
			blocks,
			at,
		]);
		return id;
	}

	// In a transaction of its own, or in the caller's (db), as the watchdog pass places its treasury hold.
	async function placeHold(r: { scope: Scope; class: Hold["class"]; by: RoleId; blocks?: ActionRequestId; at: Instant }, db?: Db): Promise<Result<HoldId>> {
		return run(async (c) => {
			const id = await insertHold(c, r.scope, r.class, r.by, r.blocks ?? null, r.at);
			await append(c, "hold.placed", null, { hold: id, scope: r.scope, class: r.class }, r.by);
			return id;
		}, db);
	}

	// Only a releaser of the hold's class, and never a role whose open request the hold covers (SOD-03). In a transaction
	// of its own, or in the caller's (db), as an agent's `decide` on the hold runs in its tool call's transaction.
	async function releaseHold(r: { hold: HoldId; by: RoleId; at: Instant; session?: OwnerSession }, db?: Db): Promise<Result<null>> {
		return run(async (c) => {
			const h = await one(c, "select * from hold where id = $1 and released_at is null for update", [r.hold]);
			if (!h) return refuse("wrong_state");
			const by = { role: r.by, ...(await titleOf(c, r.by)) };
			const hold = holdOf(h);
			const open = (await c.query("select requester, action from action_request where state in ('pending_approval', 'approved', 'ready')")).rows;
			const blocked = open.filter((o) => covers(hold, subjectOf(o.action))).map((o) => o.requester as RoleId);
			if (h.action_request) blocked.push((await load(c, h.action_request as ActionRequestId, false)).requester);
			const why = releaseRefusal({ class: h.class as Hold["class"] }, by, blocked);
			if (why) return refuse(why);
			// G-10: owner.resume waits until reconciliation shows no open difference. The read runs on this transaction's
			// own connection, under the chain heads it holds, so no suspense.opened can commit between the check and the
			// release.
			if (h.class === "stop" && (await stateOn(c, entity, r.at)).state.suspense.size > 0) return refuse("open_suspense");
			await c.query("update hold set released_at = $2, released_by = $3 where id = $1", [r.hold, r.at, r.by]);
			await append(c, h.class === "stop" ? "owner.resume" : "hold.released", null, { hold: r.hold, ...withSession(r.session) }, r.by);
			if (h.class === "stop") {
				await openResumes(c, hold, r.at);
				if (h.scope === "entity" || h.scope === "portfolio") await settleStopSteps(c, stopSteps(c, r.by, r.at));
			}
			return null;
		}, db);
	}

	// Whether a stop names something that exists here: this entity, one of its businesses, a kind the registry defines.
	async function targetExists(c: Db, s: StopScope): Promise<boolean> {
		if (s.scope === "portfolio") return true;
		if (s.scope === "entity") return s.entity === entity;
		if (s.scope === "action_class" && !Object.hasOwn(ACTION_KINDS, s.kind)) return false;
		return (await one(c, "select entity from business where id = $1", [s.business]))?.entity === entity;
	}

	// owner.resume makes sure the owner has a billing.resume for each billing pause a stop made that the lifted stop
	// covered and that no stop in force still covers, so nobody has to remember it: it opens one where none may still
	// run, for what is still paused, and replaces one whose window or approval ran out before it ran, such as one a
	// later stop held. It does so also after the owner rejected or returned one of the pause's resumes, so the owner's
	// lever always works: the fresh one supersedes a return that still stands. The pause's requester asks, and the owner
	// approves.
	async function openResumes(c: Db, lifted: Hold | OwnerStop, at: Instant): Promise<void> {
		const pauses = (
			await c.query(
				`select q.id, q.action from action_request q
				where q.action ->> 'kind' = 'billing.pause' and q.action ->> 'entity' = $1 and q.action ->> 'stop' is not null
				order by q.id`,
				[entity],
			)
		).rows;
		for (const p of pauses) {
			const a = p.action as ActionOf<"billing.pause">;
			// resolveResume opens none while a stop in force still covers the pause.
			if (!covers(lifted, { entity, business: a.business, kind: a.kind, connector: a.connector })) continue;
			const live = await one(c, LIVE_RESUME, [p.id]);
			if (live && !(await expireResume(c, live.id as ActionRequestId, at))) continue;
			await openResume(c, p.id as ActionRequestId, at);
		}
	}

	// A billing.resume that has not run and whose window or approval has passed at `at` moves to expired.
	async function expireResume(c: Db, id: ActionRequestId, at: Instant): Promise<boolean> {
		const q = await load(c, id);
		if (!["pending_approval", "approved", "ready"].includes(q.state) || (await one(c, "select from capability where action_request = $1 and claimed_at is not null", [id]))) return false;
		const now = Date.parse(at);
		const window = Date.parse(q.action.expires_at) <= now;
		if (!window && !(await approvalsOf(c, q)).some((d) => Date.parse(d.expires_at) <= now)) return false;
		let from = q.state;
		// A resume moves no money, so an approved one is ready, and one whose window passed expires as such.
		if (from === "approved" && window) {
			await setState(c, id, from, "ready");
			await append(c, "action.transitioned", q.business, { action_request: id, from, to: "ready", trigger: "reserved" });
			from = "ready";
		}
		const trigger = from === "pending_approval" ? "decision_deadline_passed" : from === "approved" ? "approval_expired" : "window_passed";
		await setState(c, id, from, "expired");
		await append(c, "action.transitioned", q.business, { action_request: id, from, to: "expired", trigger });
		return true;
	}

	// A fresh billing.resume for a pause, with a new window, unless it resolves to none. It names each return of the
	// pause that still stands, which it supersedes.
	async function openResume(c: Db, pause: ActionRequestId, at: Instant): Promise<void> {
		const p = await one(c, "select requester, task, action from action_request where id = $1", [pause]);
		if (!p) return;
		const a = p.action as ActionOf<"billing.pause">;
		const draft: DraftOf<"billing.resume"> = { kind: "billing.resume", entity, business: a.business, connector: a.connector, pause, expires_at: plusHours(at, RESUME_HOURS) };
		let action: ActionOf<"billing.resume">;
		try {
			action = await resolveResume(c, draft);
		} catch (e) {
			if (e instanceof Refused) return;
			throw e;
		}
		const requester = p.requester as RoleId;
		const routed = route({ kind: draft.kind, requester: (await titleOf(c, requester)).title, active: await activeTitles(c), spend: null, inPattern: false });
		if (routed.route === "refused") return;
		const supersedes = (await c.query(STANDING_RETURN, [pause])).rows.map((r) => r.id as ActionRequestId);
		await record(c, { requester, task: p.task as TaskId, action, routed, at, supersedes });
	}

	const stopSteps = (c: Db, owner: RoleId, at: Instant) => ({ entity, at, append: (type: string, payload: object) => append(c, type, null, payload, owner) });

	// The owner stop: records owner.stop, and from then on no capability in scope is issued. A stop of the entity or the
	// portfolio also asks the owner for the steps no process can take (stop-steps.ts).
	async function stop(r: { scope: StopScope; owner: RoleId; at: Instant; session?: OwnerSession }): Promise<Result<HoldId>> {
		return run(async (c) => {
			if ((await titleOf(c, r.owner)).title !== "owner") return refuse("not_a_releaser");
			if (!(await targetExists(c, r.scope))) return refuse("unknown_target");
			// A stop-runbook kind is how a stop acts, so no stop blocks it (hold.ts blockedBy).
			if (r.scope.scope === "action_class" && ACTION_KINDS[r.scope.kind].stopRunbook) return refuse("not_stoppable");
			const id = await insertHold(c, r.scope, "stop", r.owner, null, r.at);
			await append(c, "owner.stop", null, { hold: id, scope: r.scope, ...withSession(r.session) }, r.owner);
			if (r.scope.scope === "entity" || r.scope.scope === "portfolio") await askStopSteps(c, stopSteps(c, r.owner, r.at));
			return id;
		});
	}

	// 05-treasury: a policy change cancels no reservation, and the owner may release by hand an open one-off one the
	// policy in force would not approve. Treasury checks that again and records the release with the owner's session.
	async function releaseReservation(r: { reservation: ReservationId; owner: RoleId; at: Instant; session?: OwnerSession }): Promise<Result<null>> {
		if ((await titleOf(pool, r.owner).catch((e) => (e instanceof Refused ? null : Promise.reject(e))))?.title !== "owner") return { ok: false, reason: "not_owner" };
		const o = await t.releaseByHand({ key: `owner/${r.reservation}`, reservation: r.reservation, at: r.at, extra: withSession(r.session) });
		if ("kept" in o) return { ok: false, reason: o.kept };
		return o.kind === "rejected" ? { ok: false, reason: "treasury_rejected", treasury: o.reason } : { ok: true, value: null };
	}

	// The owner clears an owner exception with the minutes the console's timer measured
	// (docs/spec/14-operating-loop.md#owner-minutes-are-a-cost). Clearing the virtual mailbox's exception records the
	// entity's postal address, one line, in the same transaction (docs/spec/08-connectors.md#microsoft-365-mail). Clearing
	// a question no role could answer records the owner's answer in it (docs/spec/04-authority.md#escalating-a-question),
	// and clearing a referred compliance case records the human decision on it
	// (docs/spec/11-legal-compliance.md#one-role-several-playbooks).
	async function clearException(r: { exception: OwnerExceptionId; owner: RoleId; minutes: number; at: Instant; session?: OwnerSession; postal_address?: string; answer?: string; card_limit_cents?: number; case_decision?: OwnerCase; owner_capital?: OwnerCapitalAnswer; by_hand?: HandAnswer; market_test?: TestAnswer }): Promise<Result<null>> {
		if (!Number.isSafeInteger(r.minutes) || r.minutes < 1) return { ok: false, reason: "invalid_minutes" };
		const postal = r.postal_address === undefined ? null : typeof r.postal_address === "string" ? r.postal_address.trim() : "";
		if (postal !== null && (postal.length < 1 || postal.length > 300 || /\p{Cc}/u.test(postal))) return { ok: false, reason: "invalid_postal_address" };
		if (r.answer !== undefined && (typeof r.answer !== "string" || !/\S/.test(r.answer) || r.answer.length > 8_000)) return { ok: false, reason: "invalid_answer" };
		if (r.card_limit_cents !== undefined && (!Number.isSafeInteger(r.card_limit_cents) || r.card_limit_cents < 0)) return { ok: false, reason: "invalid_card_limit" };
		// A connector's vault exception (L61 C) names the secrets the operator puts in the vault. The executor's vault names
		// those it does not hold, and the clear refuses while any is absent, naming them (L67, L82). The ask is an HTTP call,
		// so it runs before the clear's transaction. An authority with no port to ask cannot check, so it clears nothing (L104).
		const v = await one(pool, "select payload ->> 'connector' as connector, payload -> 'secrets' as secrets from event where entity = $1 and type = 'owner.exception_opened' and payload ->> 'owner_exception' = $2 and payload ? 'secrets'", [entity, r.exception]);
		if (v) {
			if (!cfg.vaultAbsent) return { ok: false, reason: "vault_unchecked" };
			const { absent } = await cfg.vaultAbsent({ connector: v.connector as ConnectorId, names: v.secrets as string[] });
			if (absent.length) return { ok: false, reason: "vault_missing", missing: absent.map((ref) => secretName(v.connector as string, ref)) };
		}
		return run(async (c) => {
			if ((await titleOf(c, r.owner)).title !== "owner") return refuse("not_owner");
			const x = await one(c, "select business from owner_exception where id = $1 and cleared_at is null for update", [r.exception]);
			if (!x) return refuse("wrong_state");
			const unanswered = await ownerAnswers(c, { exception: r.exception, owner: r.owner, answer: r.answer, at: r.at });
			if (unanswered) return refuse(unanswered);
			// The case's review date is a day the loop reads in its own time zone, which this decision does not need.
			const undecided = await ownerDecidesCase(c as pg.PoolClient, { entity, policyVersion: await policyVersion(c), role: r.owner, tz: "UTC" }, { exception: r.exception, decision: r.case_decision, at: r.at });
			if (undecided) return refuse(undecided);
			// G-17: the exception that asks for the card's monthly limit clears only with it.
			const card = Boolean(await one(c, "select from event where entity = $1 and type = 'owner.exception_opened' and payload ->> 'owner_exception' = $2 and payload ? 'card_backstop_cents'", [entity, r.exception]));
			if (card !== (r.card_limit_cents !== undefined)) return refuse(card ? "card_limit_required" : "not_the_card");
			// The CEO's proposal of more owner cash clears only with the owner's answer (G-18, L149). An approval raises the
			// venture's tranche in this transaction, by the amount the owner read.
			const capital = await one(c, "select payload -> 'owner_capital' as p from event where entity = $1 and type = 'owner.exception_opened' and payload ->> 'owner_exception' = $2 and payload ? 'owner_capital'", [entity, r.exception]);
			if (!capital !== (r.owner_capital === undefined)) return refuse(capital ? "capital_decision_required" : "not_owner_capital");
			if (r.owner_capital) {
				const why = String(r.owner_capital.reason ?? "").trim();
				if (!["approved", "declined"].includes(r.owner_capital.outcome)) return refuse("capital_decision_required");
				if ((r.owner_capital.outcome === "declined" && !why) || why.length > 500) return refuse("capital_reason_required");
				const p = capital!.p as { forecast: ForecastId; commitment_cents: number };
				if (r.owner_capital.outcome === "approved") {
					const raised = await releaseTranche(c, { entity, business: x.business as BusinessId, forecast: p.forecast, amount: p.commitment_cents, by: r.owner, at: r.at });
					if (!raised.ok) return refuse(raised.reason);
				}
			}
			const untested = await answerTest(c, { exception: r.exception, answer: r.market_test, owner: r.owner, at: r.at });
			if (untested) return refuse(untested);
			// A request the owner carries out by hand clears only with whether it was done (L163).
			const request = await requestOf(c, r.exception);
			if (!request !== (r.by_hand === undefined)) return refuse(request ? "outcome_required" : "not_by_hand");
			if (request && r.by_hand) {
				const why = await answerByHand(c, { exception: r.exception, request, answer: r.by_hand, ...withSession(r.session) });
				if (why) return refuse(why);
			}
			await c.query("update owner_exception set cleared_at = $2 where id = $1", [r.exception, r.at]);
			if (postal !== null) await c.query("insert into entity_postal_address (entity, postal_address, recorded_at, recorded_by) values ($1, $2, $3, $4)", [entity, postal, r.at, r.owner]);
			const cleared = await append(c, "owner.exception_cleared", (x.business as BusinessId | null) ?? null, { owner_exception: r.exception, minutes: r.minutes, ...(postal !== null ? { postal_address: postal } : {}), ...(r.owner_capital ? { owner_capital: { outcome: r.owner_capital.outcome, reason: String(r.owner_capital.reason ?? "").trim() || null } } : {}), ...(r.market_test ? { market_test: { outcome: r.market_test.outcome, reason: String(r.market_test.reason ?? "").trim() || null } } : {}), ...withSession(r.session) }, r.owner);
			if (card) await append(c, "card.limit_recorded", null, { owner_exception: r.exception, limit_cents: r.card_limit_cents, ...withSession(r.session) });
			// The clear of a connector's vault exception (L61 C) records the owner's bootstrap (L74): a tested connector goes
			// live in this transaction, whether its provider needs the bootstrap or its sandbox tests came first (L146). An
			// approved one goes live once it is tested (packages/control/provisioning/connectors.ts). Any other exception
			// moves nothing.
			const k = await one(
				c,
				"select k.id, k.business, k.provider from event o join connector k on k.id = o.payload ->> 'connector' where o.entity = $1 and o.type = 'owner.exception_opened' and o.payload ->> 'owner_exception' = $2 and k.state = 'tested' for update of k",
				[entity, r.exception],
			);
			if (k) {
				await c.query("update connector set state = 'live' where id = $1", [k.id]);
				await append(c, "connector.transitioned", k.business as BusinessId, { connector: k.id, provider: k.provider, from: "tested", to: "live", evidence: cleared });
			}
			return null;
		});
	}

	// Only the owner changes a delegation or the policy: each is a new row the owner signed (SOD-13). One signature may
	// cover several delegations, which take effect together or not at all.
	async function delegate(signed: string, session?: OwnerSession): Promise<Result<null>> {
		return run(async (c) => {
			const keys = await owner(c);
			const single = verifyDocument(signed, keys, DELEGATION_KEYS);
			const set = single.ok ? null : verifyDocument(signed, keys, DELEGATIONS_KEYS);
			if (!single.ok && !set?.ok) return refuse("owner_signature_required");
			const list = parseDelegations(single.ok ? [single.value] : set?.ok ? set.value.delegations : null);
			if (!list) return refuse("invalid_delegation");
			if (list.some((d) => d.scope.entity !== entity) || (set?.ok && set.value.entity !== entity)) return refuse("wrong_entity");
			const signature: string = JSON.parse(signed).signature;
			for (const d of list) {
				const { title, business } = await titleOf(c, d.role);
				if (title === "owner") return refuse("invalid_delegation");
				if (business !== null && (await one(c, "select entity from business where id = $1", [business]))?.entity !== entity) return refuse("wrong_entity");
				const id = newId("delegation");
				const added = await one(
					c,
					"insert into delegation (id, role, kind, scope, limits, version, signature, revoked, document) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (role, kind, version) do nothing returning id",
					[id, d.role, d.kind, d.scope, d.limits, d.version, signature, d.revoked, signed],
				);
				// A replay of the same signed document changes nothing. Another document at a version already signed is refused.
				if (added) await append(c, "delegation.signed", business, { delegation: id, role: d.role, kind: d.kind, version: d.version, revoked: d.revoked, ...withSession(session) });
				else if ((await one(c, "select signature from delegation where role = $1 and kind = $2 and version = $3", [d.role, d.kind, d.version]))?.signature !== signature) return refuse("delegation_version_exists");
			}
			return null;
		});
	}

	async function publishPolicy(signed: string, session?: OwnerSession): Promise<Result<string>> {
		return run(async (c) => {
			const p = verifySignedPolicy(signed, await owner(c));
			if (!p.ok) return refuse(p.errors[0] === SIGNED_POLICY_REFUSALS.unknown_key ? "unknown_policy_key" : "owner_signature_required");
			const id = newId("policy_version");
			const signature = JSON.parse(signed).signature;
			const latest = await one(c, "select coalesce(max(version), 0) + 1 as v, bool_or(signature = $2) as replayed, max(effective_at) as at from policy_version where entity = $1", [entity, signature]);
			// A version takes effect after the latest one, and carries no earlier version's signature, so a replayed
			// earlier version cannot roll the policy back. The signature check covers versions recorded before 0012,
			// which have no effective time.
			if (latest?.replayed || (latest?.at && Date.parse(p.value.effective_at) <= (latest.at as Date).getTime())) return refuse("stale_policy");
			const v = Number(latest?.v);
			await c.query("insert into policy_version (id, entity, version, document, signature, effective_at) values ($1, $2, $3, $4, $5, $6)", [id, entity, v, p.value.policy, signature, p.value.effective_at]);
			await append(c, "policy.published", null, { policy_version: id, version: v, ...withSession(session) });
			return id;
		});
	}

	async function signOwnerDecisions(signed: string, session?: OwnerSession): Promise<Result<number>> {
		return run(async (c) => {
			const d = verifyOwnerDecisions(signed, await owner(c));
			if (!d.ok) return refuse("owner_signature_required");
			const latest = await one(c, "select version, document from owner_decision_record where entity = $1 order by version desc limit 1", [entity]);
			// As with a policy version, a replayed earlier record cannot roll the decisions back.
			if (latest && Date.parse(d.value.effective_at) <= Date.parse(JSON.parse(String(latest.document)).effective_at)) return refuse("stale_record");
			const v = Number(latest?.version ?? 0) + 1;
			await c.query("insert into owner_decision_record (entity, version, document) values ($1, $2, $3)", [entity, v, signed]);
			await append(c, "owner.decisions_signed", null, { version: v, ...withSession(session) });
			return v;
		});
	}

	// G-31's check of the latest owner decision record: its version, whether its signature verifies under the owner
	// key and the passkeys enrolled now, and why production may not start. The console's decisions page shows it.
	async function startCheck(today: IsoDay): Promise<StartCheck> {
		const r = await one(pool, "select version, document from owner_decision_record where entity = $1 order by version desc limit 1", [entity]);
		const signed = r ? verifyOwnerDecisions(String(r.document), await owner(pool)) : null;
		return { version: r ? Number(r.version) : null, verifies: signed?.ok ?? false, refusals: startRefusals(signed?.ok ? signed.value.decisions : {}, today) };
	}

	// The credential ids of the owner's passkeys that verify now, oldest first: the console's passkey page lists these,
	// never the owner_passkey rows, so a row nobody signed adds or hides nothing there.
	async function passkeys(): Promise<string[]> {
		return (await owner(pool)).passkeys.map((p) => p.credentialId);
	}

	// G-31: why control may not start. Outside production nothing blocks it.
	async function startRefusalsFor(env: string, today: IsoDay): Promise<string[]> {
		return env === "production" ? (await startCheck(today)).refusals : [];
	}

	// A passkey takes effect once the owner key or an enrolled passkey signs its record: the operator's step signs the
	// first with the owner key, and the owner's current passkey signs each later one in the console
	// (docs/spec/07-security.md#the-owners-signature). A replay returns the passkey; a removed one never returns. A record
	// signed for another entity is refused.
	async function enrollPasskey(signed: string, session?: OwnerSession): Promise<Result<string>> {
		return run(async (c) => {
			const documents = await passkeyDocuments(c, entity);
			const enrolled = passkeysOf(cfg.ownerKey, entity, documents);
			const doc = verifyDocument(signed, { key: cfg.ownerKey, passkeys: enrolled }, ENROLLMENT_KEYS);
			if (!doc.ok) return refuse("owner_signature_required");
			if (doc.value.entity !== entity) return refuse("wrong_entity");
			const p = parsePasskey(doc.value);
			if (!p.ok) return refuse("invalid_passkey");
			const id = p.value.credentialId;
			// Only the rows that verify decide, so a row nobody signed neither refuses this enrollment nor stands in for it.
			// A signed enrollment that would not take effect names a passkey that a signed removal withdrew.
			if (enrolled.some((k) => k.credentialId === id)) return id;
			if (!passkeysOf(cfg.ownerKey, entity, [...documents, signed]).some((k) => k.credentialId === id)) return refuse("passkey_removed");
			await c.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, 'enrolled', $3)", [entity, id, signed]);
			await append(c, "owner.passkey_enrolled", null, { credential_id: id, ...withSession(session) });
			return id;
		});
	}

	// The owner removes a lost or compromised passkey with the owner key or any enrolled passkey. From then on it
	// verifies nothing, including the records it signed before. A removal signed for another entity is refused.
	async function removePasskey(signed: string, session?: OwnerSession): Promise<Result<null>> {
		return run(async (c) => {
			const keys = await owner(c);
			const doc = verifyDocument(signed, keys, REMOVAL_KEYS);
			if (!doc.ok) return refuse("owner_signature_required");
			if (doc.value.entity !== entity) return refuse("wrong_entity");
			const id = String(doc.value.credential_id);
			if (!keys.passkeys.some((p) => p.credentialId === id)) return refuse("wrong_state");
			await c.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, 'removed', $3)", [entity, id, signed]);
			await append(c, "owner.passkey_removed", null, { credential_id: id, ...withSession(session) });
			return null;
		});
	}

	// The vendor registry: the owner's account creation, the dated quote, and approved payment details (G-13, G-23). The
	// owner records an account they made with its first payment details, or gives those of one a verified step already
	// entered without them (provisioning's recordVendor). Later details take an approved vendor.update_payment_details.
	async function registerVendor(r: { vendor: VendorKey; merchant: string; checkout_domain: string; payment_ref: string; at: Instant; session?: OwnerSession }): Promise<Result<null>> {
		if (!VENDOR_KEY.test(r.vendor) || !oneLine(r.merchant, 200) || !DOMAIN.test(r.checkout_domain) || !oneLine(r.payment_ref, 80)) return { ok: false, reason: "invalid_vendor" };
		// A card number never enters the system (docs/spec/05-treasury.md#payment-rails): the reference only names the method.
		if (/\d(?:[ -]?\d){11}/.test(r.payment_ref)) return { ok: false, reason: "card_number" };
		return run(async (c) => {
			if (await one(c, "select from payment_details where entity = $1 and vendor = $2 limit 1", [entity, r.vendor])) return refuse("vendor_exists");
			await c.query("insert into vendor (entity, key, merchant) values ($1, $2, $3) on conflict do nothing", [entity, r.vendor, r.merchant]);
			await c.query("insert into payment_details (entity, vendor, checkout_domain, payment_ref, usable_from) values ($1, $2, $3, $4, $5)", [entity, r.vendor, r.checkout_domain, r.payment_ref, r.at]);
			await append(c, "vendor.recorded", null, { vendor: r.vendor, merchant: r.merchant, usable_from: r.at, ...withSession(r.session) });
			return null;
		});
	}

	async function recordQuote(r: { vendor: VendorKey; quoted_at: Instant; period: "once" | "month"; unit_cents: number; min_term_months: number; source: string; session?: OwnerSession }): Promise<Result<null>> {
		const whole = (n: number, max: number) => Number.isSafeInteger(n) && n >= 0 && n <= max;
		if (!["once", "month"].includes(r.period) || !whole(r.unit_cents, 100_000_000) || !whole(r.min_term_months, 120) || (r.period === "once" && r.min_term_months !== 0) || !oneLine(r.source, 500)) return { ok: false, reason: "invalid_quote" };
		return run(async (c) => {
			if (!(await one(c, "select from vendor where entity = $1 and key = $2", [entity, r.vendor]))) return refuse("unknown_vendor");
			await c.query("insert into vendor_quote (entity, vendor, quoted_at, period, unit_cents, min_term_months, source) values ($1, $2, $3, $4, $5, $6, $7)", [entity, r.vendor, r.quoted_at, r.period, r.unit_cents, r.min_term_months, r.source]);
			await append(c, "vendor.recorded", null, { vendor: r.vendor, quoted_at: r.quoted_at, unit_cents: r.unit_cents, period: r.period, min_term_months: r.min_term_months, source: r.source, ...withSession(r.session) });
			return null;
		});
	}

	// The owner approved vendor.update_payment_details: the new details are usable 72 hours after the approval.
	// The decision's effect applies it on the decision's connection (effects.ts).
	async function applyPaymentDetails(r: { request: ActionRequestId }, db?: Db): Promise<Result<Instant>> {
		return run(async (c) => {
			const q = await load(c, r.request);
			if (q.state !== "approved" || q.action.kind !== "vendor.update_payment_details") return refuse("wrong_state");
			const [d] = await approvalsOf(c, q);
			if (!d) return refuse("wrong_state");
			const from = plusHours(d.decided_at, PAYMENT_DETAILS_DELAY_HOURS);
			const a = q.action;
			await c.query("insert into payment_details (entity, vendor, checkout_domain, payment_ref, usable_from, decision) values ($1, $2, $3, $4, $5, $6)", [entity, a.vendor, a.checkout_domain, a.payment_ref, from, d.id]);
			await append(c, "vendor.recorded", null, { vendor: a.vendor, decision: d.id, usable_from: from });
			return from;
		}, db);
	}

	return {
		resolve: (d: Draft, at: Instant) => resolve(d, at).then((value): Result<Action> => ({ ok: true, value }), (e): Result<Action> | Promise<never> => (e instanceof Refused ? { ok: false, reason: e.reason } : Promise.reject(e))),
		submit,
		prepare,
		decide,
		filePublish,
		escalate: escalateRequest,
		onDecision,
		recordChallenge,
		reserve,
		issue,
		askOwner,
		blockers,
		claimed,
		finish,
		advance,
		placeHold,
		releaseHold,
		stop,
		clearException,
		releaseReservation,
		delegate,
		signStanding,
		publishPolicy,
		signOwnerDecisions,
		enrollPasskey,
		removePasskey,
		startRefusals: startRefusalsFor,
		startCheck,
		passkeys,
		registerVendor,
		recordQuote,
		vendors: (at: Instant) => vendorRows(pool, entity, at),
		applyPaymentDetails,
	};
}

export type Authority = ReturnType<typeof authority>;
