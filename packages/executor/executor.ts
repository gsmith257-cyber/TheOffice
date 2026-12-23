// The executor (build plan PR-08). It runs one approved action per capability, as office_executor:
//
//   verify   the capability's Ed25519 signature, lifetime and expiry, that control stored this payload, and that the
//            stored action still hashes to the digest it names (docs/spec/07-security.md#capabilities)
//   claim    one transaction appends provider.called, runs blockedBy() on the guards it reads, runs treasury's
//            recheck of the reservation (docs/spec/05-treasury.md#recheck-before-execution), and sets the
//            capability's claimed_at once. Only then does the request leave (G-20, G-70).
//   send     the write, with the capability's idempotency key, through the manifest's allowlist
//   record   a receipt for every call, and action.executed or action.ambiguous with it
//   resolve  after a lost answer: look the effect up by its key until it is found, or until the provider's landing
//            bound has passed and it can no longer land (G-16). The write is never sent again.
//
// Every provider call, the lookups included, has its provider.called row committed first, and the owner stop is
// checked again before each one. Each transaction takes the chain heads before it writes a row, in the order control
// and treasury take them (docs/spec/17-audit-and-transcripts.md): it appends its event first, or, for a lookup's
// receipt that decides nothing and so has no event, calls lock_chain_heads().
import type { KeyObject } from "node:crypto";
import type pg from "pg";
import { type Action, type Addressed, recipientSha256 } from "../core/authority/action.ts";
import { type CapabilityPayload, type CapabilityRefusal, type SignedCapability, verifyCapability } from "../core/authority/capability.ts";
import { canonical, digestOf } from "../core/authority/digest.ts";
import { type Blocker, blockedBy, type Guards, type Hold, type OwnerStop, type Scope, type Subject } from "../core/authority/hold.ts";
import { ACTION_KINDS, type ActionKind, type RoleTitle } from "../core/authority/kinds.ts";
import { DIRECTORY, type DirectoryRow, recorded } from "../core/connector/directory.ts";
import { STEP_CONNECTORS } from "../core/connector/lifecycle.ts";
import { disputeWindowProblem, type Environment, liveProblems, type Manifest, NEW_MESSAGE_PROVIDER, NO_EFFECTS_FEED, parseManifest } from "../core/connector/manifest.ts";
import { type BusinessId, type CapabilityId, type ConnectorId, type DecisionId, type ExternalTransactionId, type LegalEntityId, newId, type ReceiptId, type RoleId } from "../core/ids.ts";
import type { ActionRequestEvent } from "../core/lifecycle/action-request.ts";
import type { Instant } from "../core/treasury/keys.ts";
import type { RecheckResult } from "../core/treasury/treasury.ts";
import { treasury } from "../control/treasury/treasury.ts";
import { type Adapter, type Call, type Clock, Disallowed, type Effect, errorStatus, type FeedEffect, NoResponse, type Request, requestFor, requestDigest, type Step, type Transport } from "./connector.ts";
import { credentialProblem } from "./credential.ts";
import { type Vault, VaultMissing } from "./vault.ts";

export type Config = {
	pool: pg.Pool;
	entity: LegalEntityId;
	environment: Environment;
	// control's capability key, public half.
	controlKey: KeyObject;
	// One adapter per provider, from signed connector bundles.
	adapters: ReadonlyMap<string, Adapter>;
	// The connector's vault scope (vault.ts). A secret stays in this process's memory.
	vault: Vault;
	transport: Transport;
	clock: Clock;
	// The pause between lookups while a lost request may still land, and how many unanswered lookups after the
	// landing bound leave the call to reconciliation.
	lookupEveryMs?: number;
	lookupsAfterBound?: number;
};

// `disallowed`: the adapter or the manifest's allowlist refused the request before it existed, so nothing was claimed
// or sent, such as a refund that names anything but its original charge (G-57).
// `suppressed`: a mail recipient unsubscribed after the approval (G-50).
// `recipient_missing`, `recipient_mismatch`: the row a mail.send binds is gone, or its address no longer hashes to the
// action's recipient_sha256 (L47), so nothing is sent.
export type Refusal = CapabilityRefusal | "wrong_entity" | "unknown_capability" | "payload_mismatch" | "digest_mismatch" | "no_connector" | "not_ready" | "already_claimed" | "recheck_failed" | "blocked" | "disallowed" | "suppressed" | "recipient_missing" | "recipient_mismatch";

// The outcome the executor reports. `applied` is a stop runbook action whose last plan was empty. A call stays ambiguous when the owner stop halts its lookups, which makes it
// residual exposure, or when the provider stops answering them after the landing bound. Reconciliation against the
// provider's effects feed then settles it (docs/spec/17-audit-and-transcripts.md).
export type Outcome =
	| { state: "succeeded"; receipt: ReceiptId; transaction: ExternalTransactionId }
	| { state: "applied"; receipt: ReceiptId; writes: number; left?: readonly Call[]; unknown?: readonly Call[] }
	| { state: "failed"; receipt: ReceiptId }
	| { state: "ambiguous"; why: "owner_stop" | "no_answer" };

export type Result = { ok: true; value: Outcome } | { ok: false; reason: Refusal; blockers?: Blocker[]; recheck?: RecheckResult };

// A receipt's result: which call, what was sent, and what came back. Typed fields only (G-25).
export type ReceiptResult = {
	// The call's provider.called event. Null on the receipt recover() writes for a write whose process died with it, and
	// for a later call of a write that an owner stop or the capability's expiry kept from being sent.
	call: string | null;
	connector: ConnectorId;
	operation: string;
	sent_at: Instant;
	// `answered`: a runbook read's answer, which the next round's plan judges. A runbook write's receipt says `effect` when
	// the adapter reads its answer as landed and `no_effect` when not, with no effect stored: it moved no money.
	// "prepared": an earlier call of a write that takes several, answered. "accepted": the provider took the call and
	// said nothing of its effect, so a lookup decides it. "refused": the provider sent an error answer, whose HTTP status
	// is `status`.
	answer: "effect" | "no_effect" | "prepared" | "accepted" | "no_response" | "not_sent" | "answered" | "refused";
	status?: number;
	effect: Effect | null;
	trigger: ActionRequestEvent | null;
	// The writes a runbook's last plan held that did not land when it ended: those not sent, those the provider refused,
	// and those the adapter would not send.
	left?: readonly Call[];
	// Its writes whose answer was lost and that no later plan settled: they may have landed.
	unknown?: readonly Call[];
	// The id of the item a call's answer named before the write's key was on it, such as a reply draft, which the
	// executor deletes by that id if the write ends without its effect.
	made?: string;
	// On a final receipt without effect: what the write may have left at the provider. `left`, the cleanup calls that
	// did not complete; `unnamed`, the items whose id never reached the executor, such as a draft whose createReply
	// answer was lost. Control opens a task for a person (docs/spec/07-security.md#microsoft-365-isolation).
	residue?: Residue;
};

export type Residue = { left: readonly Call[]; unnamed: number };

type Live = { id: ConnectorId; business: BusinessId; provider: string; state: string; manifest: Manifest; adapter: Adapter; secrets: Map<string, string> };

// The connector lifecycle (docs/spec/03-domain-model.md#connector-lifecycle): the providers whose venture connector a
// launch plan's configure step writes `approved`. Until it is live, such a connector serves only its own venture's
// calls, and only while that venture incubates: those calls are its launch tests, which make it `tested`.
export const LAUNCH_TEST_PROVIDERS: readonly string[] = Object.entries(STEP_CONNECTORS)
	.filter(([, r]) => r.step === "configure")
	.map(([p]) => p);
// Whether the executor may call through connector `c` of business `b` now: c is live, or it is a launch plan's partner
// connector in approved or tested and its venture is still incubating. Every other call needs a live connector.
export const SERVES = `(c.state = 'live' or (c.state in ('approved', 'tested') and b.state = 'incubating' and c.provider in (${LAUNCH_TEST_PROVIDERS.map((p) => `'${p}'`).join(", ")})))`;
// The owner's latest word on connector `c`'s account, or on the login it is under, is that it cannot be recovered.
const LOST = `exists (select from (select distinct on (d.business) d.recoverable from account_directory d
	where d.entity = b.entity and d.provider = c.provider and (d.business is null or d.business = c.business) order by d.business, d.seq desc) said where not said.recoverable)`;

class Refused extends Error {
	readonly result: Result & { ok: false };
	constructor(result: Result & { ok: false }) {
		super(result.reason);
		this.result = result;
	}
}
const refuse = (reason: Refusal, blockers?: Blocker[]): never => {
	throw new Refused(blockers ? { ok: false, reason, blockers } : { ok: false, reason });
};
// 0025's hold_checkout refused a provider.called row flagged as a hosted checkout: an S1 holds the business's checkout.
const checkoutRefused = (e: unknown) => (e as { code?: string }).code === "23514" && String((e as Error).message).startsWith("checkout is held");

// A runbook call's answer was lost, or its capability expired once claimed.
class Lost extends Error {}
class Expired extends Error {}

const DONE: readonly ActionRequestEvent[] = ["effect_confirmed", "no_effect_confirmed", "effect_found", "no_effect_found"];
type Row = Record<string, unknown>;

// Treasury's recheck on the claim's own connection, so it reads the state the claim commits against: the claim holds
// the chain heads, which every treasury transaction takes first. Treasury's snapshot opens and ends a read-only
// transaction around its reads, and here the claim's transaction is that transaction, so those statements do nothing.
function within(c: pg.PoolClient): pg.Pool {
	const query = (text: string, values?: unknown[]) => (/^\s*(begin|commit|rollback)\b/i.test(text) ? Promise.resolve({ rows: [], rowCount: 0 }) : c.query(text, values));
	return { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;
}

// The live connectors the executor does not load, by provider, with why. A venture's runner connector only holds its
// runner token in the business's vault scope, for its Container Apps job. The runner poll reads these rows itself
// (infra/runners.ts venturesOf). It registers through the internal GitLab, a company tool, and its job is an Azure
// resource, so no call goes through it: it has no operation, egress host or effects feed for a manifest to name. The
// list lives in packages/core, which the audit job's reconcile reads too.
export const NOT_LOADED: Readonly<Record<string, string>> = NO_EFFECTS_FEED;

export function executor(cfg: Config) {
	const { pool, entity, clock } = cfg;
	const live = new Map<ConnectorId, Live>();
	const iso = (ms: number) => new Date(ms).toISOString() as Instant;

	// G-24: load only the connectors the executor may call through (SERVES) whose manifest is valid and may be live here,
	// with credentials for this environment (G-26). The rest are refused, each with its reasons. The new set replaces the
	// old one at once, so a call during a load sees one or the other.
	async function load(): Promise<{ loaded: ConnectorId[]; refused: { connector: ConnectorId; problems: string[] }[] }> {
		const sql = `select c.id, c.business, c.provider, c.state from connector c join business b on b.id = c.business where b.entity = $1 and ${SERVES} and c.provider <> all($2) order by c.id`;
		const rows = (await pool.query(sql, [entity, Object.keys(NOT_LOADED)])).rows;
		const said: DirectoryRow[] = (await pool.query(DIRECTORY, [entity])).rows;
		const refused: { connector: ConnectorId; problems: string[] }[] = [];
		const next = new Map<ConnectorId, Live>();
		for (const r of rows) {
			const id = r.id as ConnectorId;
			const adapter = cfg.adapters.get(String(r.provider));
			const parsed = adapter ? parseManifest(recorded(adapter.manifest, said, r.business)) : { ok: false as const, errors: [`no signed adapter for ${r.provider}`] };
			const problems = parsed.ok ? liveProblems(parsed.value, cfg.environment) : parsed.errors;
			if (parsed.ok && parsed.value.provider !== r.provider) problems.push(`the manifest is for ${parsed.value.provider}, not ${r.provider}`);
			const dispute = parsed.ok && parsed.value.rail === "processor_refund" ? disputeWindowProblem(await disputeDays(), parsed.value) : null;
			if (dispute) problems.push(dispute);
			const secrets = new Map<string, string>();
			if (parsed.ok && !problems.length)
				for (const ref of parsed.value.auth.secrets) {
					// A secret the vault does not hold for this connector refuses this connector alone, so one venture whose
					// secrets the operator has not put in yet stops no other connector from loading (L61 D). Any other refusal,
					// such as a secret tagged for another environment, still throws and stops the start (G-26). The reason
					// names the reference, never a secret.
					const c = await cfg.vault(id, ref).catch((e: unknown) => {
						if (e instanceof VaultMissing) return e;
						throw e;
					});
					const p = c instanceof VaultMissing ? c.message : credentialProblem(c, cfg.environment);
					if (p) problems.push(p);
					else if (!(c instanceof VaultMissing)) secrets.set(ref, c.secret);
				}
			if (problems.length || !parsed.ok || !adapter) refused.push({ connector: id, problems });
			else next.set(id, { id, business: r.business as BusinessId, provider: String(r.provider), state: String(r.state), manifest: parsed.value, adapter, secrets });
		}
		live.clear();
		for (const [id, c] of next) live.set(id, c);
		return { loaded: [...live.keys()], refused };
	}

	// The connector a call goes through, loading the connectors again once when none is loaded, since control writes a
	// venture's connector rows while the executor runs. A loaded connector serves the call only while SERVES still holds,
	// read now, and the owner has not said since that its account is lost (LOST).
	async function serving(find: () => Live | undefined): Promise<Live> {
		const conn = find() ?? (await load(), find());
		if (!conn) return refuse("no_connector");
		const now = (await pool.query(`select ${SERVES} and not ${LOST} as serves from connector c join business b on b.id = c.business where c.id = $1`, [conn.id])).rows[0];
		return now?.serves === true ? conn : refuse("no_connector");
	}

	// The connector an action runs through: the one it names, for a purchase the business's live connector for the
	// vendor, and for a refund the business's live connector on the processor's refund rail. The executor resolves no
	// destination: the adapter sends the action's own fields.
	function connectorFor(a: Action): Live | undefined {
		if ("connector" in a) return live.get(a.connector);
		// A reply goes out through the connector its thread came in through, which must be the business's own, and a new
		// message through the business's live connector of the new-message provider.
		if (a.kind === "mail.send") {
			if (!a.thread) return [...live.values()].find((c) => c.business === a.business && c.provider === NEW_MESSAGE_PROVIDER);
			const c = live.get(a.thread.connector);
			return c?.business === a.business ? c : undefined;
		}
		if (a.kind === "purchase") return [...live.values()].find((c) => c.business === a.business && c.provider === a.vendor);
		if (a.kind === "refund") return [...live.values()].find((c) => c.business === a.business && c.manifest.rail === "processor_refund");
		return undefined;
	}

	// The entity's current policy's dispute_days, which a processor's dispute window bounds (G-14).
	async function disputeDays(): Promise<number> {
		return Number((await pool.query("select document -> 'holdbacks' ->> 'dispute_days' as days from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.days ?? 0);
	}

	async function policyVersion(c: pg.PoolClient): Promise<string> {
		return String((await c.query("select id from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.id);
	}

	async function append(c: pg.PoolClient, type: string, a: Action, payload: object): Promise<string> {
		const id = newId("event");
		await c.query("select append_event($1, $2, $3, $4, $5, $6)", [id, type, entity, a.business, await policyVersion(c), payload]);
		return id;
	}

	async function tx<T>(body: (c: pg.PoolClient) => Promise<T>): Promise<T> {
		const c = await pool.connect();
		try {
			await c.query("begin");
			const v = await body(c);
			await c.query("commit");
			return v;
		} catch (e) {
			await c.query("rollback");
			throw e;
		} finally {
			c.release();
		}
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
		const placed_at = iso(Date.parse(String(h.placed_at)));
		return h.class === "stop" ? ({ ...s, id: h.id, class: "stop", placed_at } as OwnerStop) : ({ ...s, id: h.id, class: h.class, blocks: h.action_request, placed_at } as Hold);
	};

	async function holds(c: pg.PoolClient): Promise<(Hold | OwnerStop)[]> {
		return (await c.query("select * from hold where released_at is null")).rows.map(holdOf);
	}
	const guardsOf = (all: readonly (Hold | OwnerStop)[], revoked: ReadonlySet<RoleId>): Guards => ({
		holds: all.filter((h): h is Hold => h.class !== "stop"),
		stops: all.filter((h): h is OwnerStop => h.class === "stop"),
		revoked,
	});

	// What blockedBy() checks: the action on the connector it runs through, and each approval of its digest.
	async function subjectOf(c: pg.PoolClient, p: CapabilityPayload, a: Action, conn: Live): Promise<{ subject: Subject; revoked: Set<RoleId> }> {
		const rows = (
			await c.query(
				`select d.id, d.approver, d.expires_at, r.name as title from decision d join role r on r.id = d.approver
				where d.action_request = $1 and d.digest = $2 and d.outcome = 'approved'`,
				[p.request, p.digest],
			)
		).rows;
		const revoked = new Set<RoleId>();
		for (const d of rows) {
			if ((d.title as RoleTitle) === "owner") continue;
			const g = (await c.query("select revoked from delegation where role = $1 and kind = $2 order by version desc limit 1", [d.approver, ACTION_KINDS[a.kind].permission])).rows[0];
			if (!g || g.revoked !== false) revoked.add(d.approver as RoleId);
		}
		const subject: Subject = {
			...callSubject(a, conn),
			expires_at: a.expires_at,
			approvals: rows.map((d) => ({ decision: d.id as DecisionId, role: d.approver as RoleId, expires_at: iso(Date.parse(String(d.expires_at))) })),
		};
		return { subject, revoked };
	}

	// What blockedBy() checks before a later call of a claimed action: the stops, the stop a stop runbook action acts for
	// included.
	const callSubject = (a: Action, conn: Live): Subject => ({
		entity,
		business: a.business,
		kind: a.kind,
		connector: conn.id,
		expires_at: null,
		approvals: [],
		...("stop" in a ? { stop: a.stop } : {}),
	});

	// The request a call sends, with the credential from memory, after the adapter's own check of it for the action it
	// runs for (null for a call no capability covers).
	async function request(conn: Live, call: Call, action: Action | null): Promise<Request> {
		const ref = conn.manifest.auth.secrets[0];
		const req = requestFor(conn.manifest, call, (ref && conn.secrets.get(ref)) ?? "");
		await conn.adapter.check?.(req, action);
		return req;
	}

	type Running = { p: CapabilityPayload; a: Action; conn: Live };

	// provider.called for one call, committed before it is sent, with a runbook write's restore. The write's transaction
	// also checks blockedBy() and claims the capability's nonce, so a capability runs once.
	async function called(run: Running, call: Step, req: Request, claim: boolean): Promise<string> {
		return tx(async (c) => {
			const { p, a, conn } = run;
			// An operation the manifest flags as a hosted checkout says so in its row, as recordCall's rows do, so 0025's
			// hold_checkout refuses the row while an S1 holds the business's checkout, and the call answers blocked.
			const checkout = conn.manifest.operations[call.operation]?.checkout === true;
			const id = await append(c, "provider.called", a, {
				action_request: p.request,
				capability: p.capability,
				nonce: p.nonce,
				connector: conn.id,
				operation: call.operation,
				request_sha256: requestDigest(req),
				...(call.restore ? { restore: call.restore } : {}),
				...(checkout ? { checkout: true } : {}),
			}).catch((e: unknown) => (checkout && checkoutRefused(e) ? refuse("blocked", [{ blocker: "checkout_held", business: conn.business }]) : Promise.reject(e)));
			const all = await holds(c);
			const now = iso(clock.now());
			if (claim) {
				const { subject, revoked } = await subjectOf(c, p, a, conn);
				const blockers = blockedBy(subject, guardsOf(all, revoked), now);
				if (blockers.length) refuse("blocked", blockers);
				// G-50: a recipient who unsubscribed after the approval is refused here, before the provider call. Every
				// recipient and every suppression row is an address as the database stored it, its own lower() in any locale,
				// so the comparison is exact.
				if (a.kind === "mail.send" && (await c.query("select from mail_suppression where business = $1 and address = $2", [a.business, (a as Addressed).address])).rowCount) refuse("suppressed");
				if (p.reservation) {
					const r = await treasury(within(c), entity).recheck(p.reservation, now);
					if (r !== "ok") throw new Refused({ ok: false, reason: "recheck_failed", recheck: r });
				}
				// The claim loses to control's expiry and to treasury's release, which take the chain heads first as this
				// transaction did in append_event(). The expiry is the database's clock at this statement, not the
				// transaction's start.
				const k = await c.query(
					`update capability k set claimed_at = $3 from action_request q
					where k.id = $1 and k.nonce = $2 and k.claimed_at is null and q.id = k.action_request and q.state = 'ready'
					and k.expires_at > clock_timestamp()`,
					[p.capability, p.nonce, now],
				);
				if (k.rowCount !== 1) {
					const why = (
						await c.query(
							`select k.claimed_at is not null as claimed, q.state, k.expires_at <= clock_timestamp() as expired from capability k join action_request q on q.id = k.action_request where k.id = $1`,
							[p.capability],
						)
					).rows[0];
					if (why?.claimed) refuse("already_claimed");
					if (why?.state !== "ready") refuse("not_ready");
					if (why?.expired) refuse("expired");
					refuse("unknown_capability");
				}
			} else {
				const stops = blockedBy(callSubject(a, conn), guardsOf(all.filter((h) => h.class === "stop"), new Set()), now);
				if (stops.length) refuse("blocked", stops);
			}
			return id;
		});
	}

	// A receipt for one call, with the external transaction its effect is and the outcome event, in one transaction.
	async function receipt(run: Running, r: ReceiptResult): Promise<{ receipt: ReceiptId; transaction: ExternalTransactionId | null }> {
		const { p, a, conn } = run;
		const id = newId("receipt") as ReceiptId;
		const txn = r.effect && r.answer === "effect" ? (newId("external_transaction") as ExternalTransactionId) : null;
		await tx(async (c) => {
			if (r.trigger) {
				const type = r.trigger === "result_unknown" ? "action.ambiguous" : "action.executed";
				await append(c, type, a, { action_request: p.request, capability: p.capability, receipt: id, trigger: r.trigger, ...(txn ? { transaction: txn } : {}) });
			} else await c.query("select lock_chain_heads()");
			await c.query("insert into receipt (id, action_request, capability, result, recorded_at) values ($1, $2, $3, $4, $5)", [id, p.request, p.capability, r, iso(clock.now())]);
			if (txn && r.effect)
				await c.query("insert into external_transaction (id, entity, provider, provider_ref, amount_cents, posted_at) values ($1, $2, $3, $4, $5, $6)", [
					txn,
					entity,
					conn.provider,
					r.effect.provider_ref,
					-r.effect.amount_cents,
					r.sent_at,
				]);
		});
		return { receipt: id, transaction: txn };
	}

	async function send(req: Request): Promise<{ answer: unknown } | null> {
		try {
			return { answer: await cfg.transport.send(req) };
		} catch (e) {
			if (e instanceof NoResponse) return null;
			throw e;
		}
	}

	// A call's answer, the status of the provider's error answer as `refused`, or null when the answer was lost. Anything
	// else thrown, such as a crash, propagates.
	async function attempt(req: Request): Promise<{ answer: unknown } | { refused: number } | null> {
		try {
			return await send(req);
		} catch (e) {
			const status = errorStatus(e);
			if (status === null) throw e;
			return { refused: status };
		}
	}

	const finished = (o: { receipt: ReceiptId; transaction: ExternalTransactionId | null }, found: boolean): Outcome =>
		found && o.transaction ? { state: "succeeded", receipt: o.receipt, transaction: o.transaction } : { state: "failed", receipt: o.receipt };

	// A call no capability covers: a read, such as a payout's items for a webhook the executor verified, or a write the
	// adapter declares needs none, such as a hosted checkout session, which moves no money. Its provider.called row,
	// with no action request, commits first, and in that transaction blockedBy() refuses it under every hold and stop
	// that covers it, as it does a capability (G-20), so no such call leaves after the stop
	// (docs/spec/07-security.md#the-owner-stop). An operation the manifest flags as a hosted checkout says so in its
	// row, and 0025's hold_checkout refuses that row while an S1 holds the business's checkout. The executor reads no
	// tickets, so that refusal, in this transaction, is its read of the hold: it rolls back to before the row and
	// answers blocked with checkout_held through blockedBy(), with every other blocker in force.
	async function recordCall(id: ConnectorId, c: Call): Promise<Request> {
		const conn = await serving(() => live.get(id));
		const op = conn.manifest.operations[c.operation];
		const effect = op?.effect ?? "write";
		if (effect === "write" && !conn.adapter.writesWithoutCapability?.includes(c.operation)) throw new Disallowed(`${conn.provider}: ${c.operation} needs a capability`);
		const checkout = op?.checkout === true;
		const req = await request(conn, c, null);
		await tx(async (db) => {
			// A checkout row also keeps its call's key in plain, such as Stripe's `checkout/<order>`, so the audit job can
			// explain a charge whose feed names the order by the checkout that opened it.
			const payload = { connector: conn.id, operation: c.operation, request_sha256: requestDigest(req), ...(checkout ? { checkout: true, ...(req.key === null ? {} : { key: req.key }) } : {}) };
			if (checkout) await db.query("savepoint checkout_hold");
			const held = await db.query("select append_event($1, 'provider.called', $2, $3, $4, $5)", [newId("event"), entity, conn.business, await policyVersion(db), payload]).then(
				() => false,
				async (e: unknown) => {
					if (!checkout || !checkoutRefused(e)) throw e;
					await db.query("rollback to savepoint checkout_hold");
					return true;
				},
			);
			const subject: Subject = { entity, business: conn.business, kind: effect, connector: conn.id, expires_at: null, approvals: [], checkout };
			const guards = guardsOf(await holds(db), new Set());
			const blockers = blockedBy(subject, held && conn.business ? { ...guards, checkoutHeld: new Set([conn.business]) } : guards, iso(clock.now()));
			// A held checkout has no row, so it never leaves, whatever the blockers say.
			if (blockers.length || held) refuse("blocked", blockers);
		});
		return req;
	}

	const answerOf = (e: unknown): Answer => {
		if (e instanceof Refused) return e.result;
		if (e instanceof Disallowed) return { ok: false, reason: "disallowed" };
		throw e;
	};

	async function call(id: ConnectorId, c: Call): Promise<Answer> {
		try {
			const got = await send(await recordCall(id, c));
			return got ? { ok: true, answer: got.answer } : { ok: false, reason: "no_response" };
		} catch (e) {
			return answerOf(e);
		}
	}

	// The daily window read of a connector's effects feed (G-71), through its adapter on the operation its manifest names
	// in `effects_feed`. Each page goes through `call`, so its provider.called row commits first under the holds and
	// stops, as every read's does. What the pages list in [since, until) is recorded in one `effects.read` event, which
	// the audit job matches against the trail without a provider call of its own.
	async function readEffects(id: ConnectorId, since: Instant, until: Instant): Promise<{ ok: true; effects: number } | (Answer & { ok: false })> {
		const conn = live.get(id);
		const feed = conn?.adapter.effects;
		if (!conn || !feed || !("operation" in conn.manifest.effects_feed)) return { ok: false, reason: "no_connector" };
		const effects: FeedEffect[] = [];
		const [from, to] = [Date.parse(since), Date.parse(until)];
		for (let c: Call | null = feed.window(since, until, id); c; ) {
			if (c.operation !== conn.manifest.effects_feed.operation) return { ok: false, reason: "disallowed" };
			const a = await call(id, c);
			if (!a.ok) return a;
			const page = feed.read(c, a.answer);
			// Times compare as instants, whatever offset or precision the adapter writes, and are stored in UTC. One that
			// does not parse is kept as written: the audit job lists it in every window this read covers, and records
			// `effect.unexplained` for it unless the trail holds its story.
			for (const e of page.effects) {
				const t = Date.parse(e.at);
				if (Number.isNaN(t)) effects.push(e);
				else if (t >= from && t < to) effects.push({ ...e, at: new Date(t).toISOString() });
			}
			c = page.next;
		}
		await pool.query("select append_event($1, 'effects.read', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [
			newId("event"),
			entity,
			conn.business,
			{ connector: conn.id, provider: conn.provider, since, until, effects },
		]);
		return { ok: true, effects: effects.length };
	}

	// The same call in the two steps a connector's inbound code takes, such as the mail connector's delta rounds and
	// subscription writes (G-70): `record` commits the call's provider.called row and checks the holds and stops, and
	// `send` sends only a call whose record committed, once. A refused record throws Unsent with the reason, so nothing
	// is sent; a provider's error answer throws as the transport threw it, and a lost answer throws NoResponse.
	function graph(id: ConnectorId): { record: (c: Call) => Promise<void>; send: (c: Call) => Promise<unknown> } {
		const recorded = new WeakMap<Call, Request>();
		return {
			async record(c) {
				try {
					recorded.set(c, await recordCall(id, c));
				} catch (e) {
					const a = answerOf(e);
					throw new Unsent(a.ok ? "no_response" : a.reason, a.ok ? undefined : a.blockers);
				}
			},
			async send(c) {
				const req = recorded.get(c);
				if (!req) throw new Unsent("not_recorded");
				recorded.delete(c);
				const got = await send(req);
				if (!got) throw new NoResponse();
				return got.answer;
			},
		};
	}

	// L47 (G-25): a mail.send stores no address. The executor reads it from the one row the action binds, its lead's
	// mail_message or the customer_contact row of its seq, and hands it to the adapter only when it hashes to the
	// approved recipient_sha256. A missing row or another address refuses before any provider call. Neither table ever
	// loses or rewrites a row, so a contact change after the approval leaves the approved address bound.
	async function addressed(a: Action): Promise<Action> {
		if (a.kind !== "mail.send") return a;
		const row = a.thread
			? await pool.query("select from_address as address from mail_message where business = $1 and connector = $2 and mailbox = $3 and graph_id = $4", [a.business, a.thread.connector, a.thread.mailbox, a.thread.message])
			: "customer" in a.to && a.contact !== null
				? await pool.query("select address from customer_contact where business = $1 and customer = $2 and seq = $3", [a.business, a.to.customer, a.contact])
				: null;
		const address: unknown = row?.rows[0]?.address;
		if (typeof address !== "string") return refuse("recipient_missing");
		if (recipientSha256(address) !== a.recipient_sha256) return refuse("recipient_mismatch");
		const sendable: Addressed = { ...a, address };
		return sendable;
	}

	async function execute(signed: SignedCapability): Promise<Result> {
		try {
			return { ok: true, value: await run(signed) };
		} catch (e) {
			if (e instanceof Refused) return e.result;
			if (e instanceof Disallowed) return { ok: false, reason: "disallowed" };
			throw e;
		}
	}

	async function run(signed: SignedCapability): Promise<Outcome> {
		const v = verifyCapability(signed, cfg.controlKey, iso(clock.now()));
		if (!v.ok) return refuse(v.reason ?? "bad_signature");
		const p = v.value;
		if (p.entity !== entity) return refuse("wrong_entity");
		const row = (
			await pool.query("select q.action, q.digest, q.state, k.payload, k.claimed_at from capability k join action_request q on q.id = k.action_request where k.id = $1 and q.id = $2", [p.capability, p.request])
		).rows[0];
		if (!row) return refuse("unknown_capability");
		if (canonical(row.payload) !== canonical(p)) return refuse("payload_mismatch");
		const stored = row.action as Action;
		if (digestOf(stored) !== p.digest || row.digest !== p.digest || stored.kind !== p.kind || stored.entity !== p.entity || stored.business !== p.business) return refuse("digest_mismatch");
		const conn = await serving(() => connectorFor(stored));
		if (row.claimed_at !== null) return refuse("already_claimed");
		if (row.state !== "ready") return refuse("not_ready");
		const a = await addressed(stored);
		const running = { p, a, conn };
		if (ACTION_KINDS[a.kind].runbook) return runbook(running, { claimed: false, ambiguous: false, deadline: 0 });
		const bound = conn.manifest.retry.max_landing_seconds * 1000;
		let call = await conn.adapter.write(a, p.idempotency_key);
		let req = await request(conn, call, a);
		let callId: string | null = await called(running, call, req, true);
		// The write's first call, and what the making call left as this process saw its answer: the id it named, or
		// `unnamed` when it named none.
		const seen = { first: call.operation, made: null as string | null, unnamed: 0 };
		let sent = false;
		// Each call of the write in turn. Only the last can have its effect, so a write stopped before its last call has
		// none.
		for (;;) {
			const sentAt = clock.now();
			const base = { call: callId, connector: conn.id, operation: call.operation, sent_at: iso(sentAt) };
			// The write ends without its effect. What it may have left is removed first, unless none of its calls left.
			const none = async (answer: ReceiptResult["answer"], status?: number, left = sent) => {
				const residue = left ? await discard(running, seen) : {};
				return finished(await receipt(running, { ...base, answer, ...(status ? { status } : {}), effect: null, trigger: "no_effect_confirmed", ...residue }), false);
			};
			// A capability that expired while it was claimed sends nothing more, so a later lookup can bound the landing time
			// by the capability's expiry.
			if (callId === null || sentAt >= Date.parse(p.expires_at)) return none("not_sent");
			const earlier = sent;
			sent = true;
			const got = await attempt(req);
			// A 4xx error answer refuses the call, which did nothing, so only the calls before it can have left something.
			// Any other, like a lost answer, says nothing of whether the call took effect, so the write is looked up by its
			// key (G-16), as the processor's transport reads a 5xx.
			if (got && "refused" in got && got.refused >= 400 && got.refused < 500) return none("refused", got.refused, earlier);
			if (!got || "refused" in got) {
				await receipt(running, { ...base, answer: got ? "refused" : "no_response", ...(got ? { status: got.refused } : {}), effect: null, trigger: "result_unknown" });
				return resolve(running, sentAt + bound);
			}
			const maker = conn.adapter.discard?.made;
			const id = maker?.operation === call.operation ? maker.id(got.answer) : null;
			if (maker?.operation === call.operation) Object.assign(seen, { made: id, unnamed: id ? 0 : 1 });
			let next: Call | null;
			try {
				next = (await conn.adapter.next?.(call, got.answer, a)) ?? null;
				if (next) req = await request(conn, next, a);
			} catch (e) {
				if (e instanceof Disallowed) return none("prepared");
				throw e;
			}
			if (!next) {
				const effect = conn.adapter.read(call, got.answer);
				if (effect === "unknown") {
					await receipt(running, { ...base, answer: "accepted", effect: null, trigger: "result_unknown" });
					return resolve(running, sentAt + bound);
				}
				return finished(await receipt(running, { ...base, answer: effect ? "effect" : "no_effect", effect, trigger: effect ? "effect_confirmed" : "no_effect_confirmed" }), effect !== null);
			}
			await receipt(running, { ...base, answer: "prepared", effect: null, trigger: null, ...(id ? { made: id } : {}) });
			call = next;
			// The next call has its own provider.called, and an owner stop placed since the claim keeps it from leaving.
			try {
				callId = await called(running, call, req, false);
			} catch (e) {
				if (!(e instanceof Refused && e.result.reason === "blocked")) throw e;
				callId = null;
			}
		}
	}

	// Before a write's end without effect is recorded, what it left at the provider is removed: the items that carry its
	// key, which a read lists, then the item the write's making call named before the key was on it, by that id, as
	// `seen` holds it when this process saw that answer, or else as its receipt records it. Nothing is searched for by any
	// other property. Each call has its provider.called row first and a receipt that decides nothing, so a crash here
	// repeats the cleanup on recovery. An owner stop keeps these calls too. A remove that is refused or gets no answer
	// ends the cleanup, except one the provider answers 404, whose item is gone; a lookup that does not complete still
	// lets the removes by id go. What may remain goes on the final
	// receipt: the calls that did not complete, and the item no answer named, when the making call may have made one.
	// With `remove` false, while the write may still have landed, nothing is sent, and every call is named as left.
	async function discard(run: Running, seen?: { first: string; made: string | null; unnamed: number }, remove = true): Promise<{ residue?: Residue }> {
		const d = run.conn.adapter.discard;
		if (!d) return {};
		const { p, a } = run;
		const ids = new Set<string>();
		let unnamed = 0;
		if (d.made) {
			// The making call must be the write's first, which claims the capability, and is sent once, as no call is ever
			// sent again: only then does its one receipt, or the lack of one, say what it made.
			const rows = (await pool.query("select result ->> 'made' as made from receipt where capability = $1 and result ->> 'operation' = $2", [p.capability, d.made.operation])).rows;
			if ((seen && seen.first !== d.made.operation) || rows.length > 1) throw new Error(`${run.conn.provider}: discard.made names ${d.made.operation}, which must be the write's first call, sent once`);
			// Recovering, or resolving a lost answer, only the making call's receipt can name what it made.
			const made = seen ? seen.made : (rows[0]?.made ?? null);
			if (made) ids.add(String(made));
			unnamed = seen ? seen.unnamed : made ? 0 : 1;
		}
		const once = async (call: Call, removes = false): Promise<{ answer: unknown } | null> => {
			const req = await request(run.conn, call, run.a);
			let callId: string;
			try {
				callId = await called(run, call, req, false);
			} catch (e) {
				if (e instanceof Refused && e.result.reason === "blocked") return null;
				throw e;
			}
			const base = { call: callId, connector: run.conn.id, operation: call.operation, sent_at: iso(clock.now()), effect: null, trigger: null };
			const got = await attempt(req);
			const refused = got && "refused" in got ? got.refused : null;
			await receipt(run, { ...base, answer: !got ? "no_response" : refused !== null ? "refused" : "no_effect", ...(refused !== null ? { status: refused } : {}) });
			if (refused === null) return got as { answer: unknown } | null;
			return removes && refused === 404 ? { answer: null } : null;
		};
		const residue = (left: Call[]) => (left.length || unnamed ? { residue: { left, unnamed } } : {});
		// A lookup that did not complete finds no keyed item, so it stays on the residue, and the removes by id still go.
		const lookup = d.list(p.idempotency_key, a);
		const maker = d.made;
		const byId = (planned: Set<string>) => (maker ? [...ids].map((id) => maker.remove(id, a)).filter((c) => !planned.has(canonical(c))) : []);
		if (!remove) return residue([lookup, ...byId(new Set())]);
		const listed = await once(lookup);
		const keyed = listed ? d.remove(listed.answer, a, p.idempotency_key) : [];
		const plan = [...keyed, ...byId(new Set(keyed.map(canonical)))];
		const unlisted = listed ? [] : [lookup];
		for (const [i, call] of plan.entries()) if (!(await once(call, true))) return residue([...unlisted, ...plan.slice(i)]);
		return residue(unlisted);
	}

	// A runbook action runs in rounds of its adapter's plan. The first call claims the capability, and every call,
	// read or write, has its provider.called row first and a receipt after. A round whose plan has nothing to send
	// confirms the effect, with the writes the adapter marked `left`. A lost answer makes the action ambiguous, and the
	// next round starts only once that call can no longer land, so its fresh reads see it if it did and nothing is sent
	// twice (G-16). The owner stop does not halt a stop runbook kind, but the lift of the last stop covering it does, and
	// a stop placed since the claim halts any other runbook kind. When halted, or when its plan still has writes after
	// `lookupsAfterBound` answered rounds, it ends applied if a write it sent may have landed and failed if none can.
	// Either way its outcome and final receipt name the last plan's writes that did not land as `left`, and those whose
	// answer was lost as `unknown`. A write landed when the adapter reads its answer as landed, or, for one whose answer
	// was lost, when a later plan no longer holds it; a write the provider refused has not landed, whatever the plan
	// holds. It stays ambiguous after `lookupsAfterBound` rounds with a lost answer. Its receipts show which calls
	// landed, and each write's provider.called row carries the write's restore.
	// recover() starts it claimed and ambiguous, after the capability's expiry plus the landing bound.
	async function runbook(run: Running, from: { claimed: boolean; ambiguous: boolean; deadline: number }): Promise<Outcome> {
		const { a, p, conn } = run;
		const adapter = conn.adapter;
		if (!adapter.runbook) throw new Disallowed(`${conn.provider}: ${a.kind} is several calls, and the adapter has no runbook for it`);
		const limit = cfg.lookupsAfterBound ?? 3;
		let { claimed, ambiguous, deadline } = from;
		if (deadline > clock.now()) await clock.sleep(deadline - clock.now());
		let full = 0;
		let unanswered = 0;
		let writes = 0;
		let last: Omit<ReceiptResult, "answer" | "effect" | "trigger"> | null = null;
		// The writes the provider answered as landed, and those whose answer was lost.
		const landed = new Set<string | null>();
		const lost = new Set<string | null>();
		const unsent = (steps: readonly Step[]): Call[] => steps.map(({ restore, left, ...c }) => c);
		// The current plan's writes, and those the adapter would not send.
		let plan: readonly Step[] = [];
		let skipped: Call[] = [];
		const final = (r: Pick<ReceiptResult, "answer" | "trigger" | "left" | "unknown">) => receipt(run, { ...(last ?? { call: null, connector: conn.id, operation: a.kind, sent_at: iso(clock.now()) }), effect: null, ...r });
		// The run ends applied or failed, naming the last plan's writes that did not land, and those it cannot tell.
		const end = async (applied: boolean): Promise<Outcome> => {
			const left = [...unsent(plan.filter((c) => !landed.has(c.key) && !lost.has(c.key))), ...skipped];
			const unknown = unsent(plan.filter((c) => lost.has(c.key)));
			const named = { ...(left.length ? { left } : {}), ...(unknown.length ? { unknown } : {}) };
			if (!applied) return { state: "failed", receipt: (await final({ answer: "no_effect", trigger: ambiguous ? "no_effect_found" : "no_effect_confirmed", ...named })).receipt };
			return { state: "applied", receipt: (await final({ answer: "effect", trigger: ambiguous ? "effect_found" : "effect_confirmed", ...named })).receipt, writes, ...named };
		};
		const one = async (call: Step): Promise<unknown> => {
			const req = await request(conn, call, a);
			const first = !claimed;
			const id = await called(run, call, req, first);
			claimed = true;
			const sentAt = clock.now();
			last = { call: id, connector: conn.id, operation: call.operation, sent_at: iso(sentAt) };
			if (first && sentAt >= Date.parse(p.expires_at)) throw new Expired();
			const got = await send(req);
			const write = conn.manifest.operations[call.operation]?.effect === "write";
			if (got) {
				const effect = write && adapter.read(call, got.answer) !== null;
				if (effect) landed.add(call.key);
				await receipt(run, { ...last, answer: !write ? "answered" : effect ? "effect" : "no_effect", effect: null, trigger: null });
				return got.answer;
			}
			if (write) lost.add(call.key);
			await receipt(run, { ...last, answer: "no_response", effect: null, trigger: ambiguous ? null : "result_unknown" });
			ambiguous = true;
			deadline = sentAt + conn.manifest.retry.max_landing_seconds * 1000;
			throw new Lost();
		};
		for (;;) {
			try {
				const steps = await adapter.runbook(a, p.idempotency_key, one, clock.now());
				const next = steps.filter((s) => !s.left);
				// A write whose answer was lost landed if this plan no longer holds it, and did not if it does.
				for (const k of lost) if (!next.some((c) => c.key === k)) landed.add(k);
				lost.clear();
				plan = next;
				skipped = unsent(steps.filter((s) => s.left));
				if (!plan.length) return end(true);
				if (++full > limit) return end(landed.size > 0);
				for (const call of plan) {
					await one(call);
					writes++;
				}
			} catch (e) {
				if (e instanceof Expired) return { state: "failed", receipt: (await final({ answer: "not_sent", trigger: "no_effect_confirmed" })).receipt };
				// A stop placed since the claim, or the lift of the last stop covering a stop runbook action, ends it. A write
				// whose answer was lost may have landed.
				if (e instanceof Refused && e.result.reason === "blocked" && claimed) return end(landed.size > 0 || lost.size > 0);
				if (!(e instanceof Lost)) throw e;
				if (++unanswered >= limit) return { state: "ambiguous", why: "no_answer" };
				await clock.sleep(Math.max(1, deadline - clock.now()));
			}
		}
	}

	// Look the effect up by the idempotency key until it is found, or until a lookup sent after the landing bound finds
	// nothing. Under an owner stop the lookups stop too, and the call stays ambiguous as residual exposure.
	async function resolve(run: Running, deadline: number): Promise<Outcome> {
		const { conn, p } = run;
		const every = cfg.lookupEveryMs ?? 15_000;
		let unanswered = 0;
		for (;;) {
			const call = conn.adapter.lookup(p.idempotency_key, run.a);
			const req = await request(conn, call, run.a);
			let callId: string;
			try {
				callId = await called(run, call, req, false);
			} catch (e) {
				if (e instanceof Refused && e.result.reason === "blocked") return { state: "ambiguous", why: "owner_stop" };
				throw e;
			}
			const sentAt = clock.now();
			const base = { call: callId, connector: conn.id, operation: call.operation, sent_at: iso(sentAt) };
			const got = await attempt(req);
			if (got && "answer" in got) {
				const read = conn.adapter.read(call, got.answer);
				const effect = read === "unknown" ? null : read;
				if (effect) return finished(await receipt(run, { ...base, answer: "effect", effect, trigger: "effect_found" }), true);
				if (sentAt >= deadline) {
					const residue = await discard(run);
					return finished(await receipt(run, { ...base, answer: "no_effect", effect: null, trigger: "no_effect_found", ...residue }), false);
				}
				await receipt(run, { ...base, answer: "no_effect", effect: null, trigger: null });
			} else {
				// A lookup Graph refuses or never answers is looked up again. When none answers, the write stays ambiguous: its
				// effect may have landed, so nothing is removed, and this receipt names what it may have left for a person.
				const last = sentAt >= deadline && ++unanswered >= (cfg.lookupsAfterBound ?? 3);
				const residue = last ? await discard(run, undefined, false) : {};
				await receipt(run, { ...base, answer: got ? "refused" : "no_response", ...(got ? { status: got.refused } : {}), effect: null, trigger: null, ...residue });
				if (last) return { state: "ambiguous", why: "no_answer" };
			}
			await clock.sleep(Math.min(every, Math.max(1, deadline - clock.now())));
		}
	}

	// After a restart: every capability this executor claimed with no final receipt is resolved by lookup. A write
	// was sent no later than the capability's expiry, so the landing bound runs from there. Nothing is resent.
	async function recover(): Promise<{ capability: CapabilityId; outcome: Outcome }[]> {
		const rows = (
			await pool.query(
				`select k.payload, k.claimed_at, q.action, exists (select from receipt r where r.capability = k.id and r.result ->> 'trigger' = 'result_unknown') as unknown
				from capability k join action_request q on q.id = k.action_request
				where k.claimed_at is not null and k.payload ->> 'entity' = $1
				and not exists (select from receipt r where r.capability = k.id and r.result ->> 'trigger' = any($2))
				order by k.id`,
				[entity, DONE],
			)
		).rows;
		const out: { capability: CapabilityId; outcome: Outcome }[] = [];
		// One capability that throws stops none after it: each is recovered, and those that threw are reported together
		// at the end, still open for the next recover().
		const threw: Error[] = [];
		for (const r of rows) {
			const p = r.payload as CapabilityPayload;
			const a = r.action as Action;
			const conn = connectorFor(a);
			if (!conn) continue;
			const run = { p, a, conn };
			try {
				// The process died with the write in flight: its result is unknown until a lookup finds it. The receipt names
				// the action's kind, since the write's call may no longer build, such as a reply whose approved body has gone.
				if (!r.unknown) await receipt(run, { call: null, connector: conn.id, operation: a.kind, sent_at: iso(Date.parse(String(r.claimed_at))), answer: "no_response", effect: null, trigger: "result_unknown" });
				const deadline = Date.parse(p.expires_at) + conn.manifest.retry.max_landing_seconds * 1000;
				out.push({ capability: p.capability, outcome: await (ACTION_KINDS[a.kind].runbook ? runbook(run, { claimed: true, ambiguous: true, deadline }) : resolve(run, deadline)) });
			} catch (err) {
				threw.push(new Error(`${p.capability}: ${err instanceof Error ? err.message : String(err)}`, { cause: err }));
			}
		}
		if (threw.length) throw new Unrecovered(threw, out);
		return out;
	}

	return { load, execute, recover, call, graph, readEffects };
}

export type Executor = ReturnType<typeof executor>;

// recover() when some capabilities threw: each error, and the outcomes of the capabilities that did recover.
export class Unrecovered extends AggregateError {
	readonly recovered: { capability: CapabilityId; outcome: Outcome }[];
	constructor(errors: Error[], recovered: { capability: CapabilityId; outcome: Outcome }[]) {
		super(errors, `recover: ${errors.map((e) => e.message).join("; ")}`);
		this.recovered = recovered;
	}
}

// An inbound call the executor did not send: `reason` says why, with the holds and stops that blocked it.
export class Unsent extends Error {
	readonly reason: Refusal | "no_response" | "not_recorded";
	readonly blockers: Blocker[] | undefined;
	constructor(reason: Refusal | "no_response" | "not_recorded", blockers?: Blocker[]) {
		super(reason);
		this.reason = reason;
		this.blockers = blockers;
	}
}

// The answer to a call no capability covers, or why it was not sent. `no_response`: it was sent and its answer lost.
export type Answer = { ok: true; answer: unknown } | { ok: false; reason: Refusal | "no_response"; blockers?: Blocker[] };
