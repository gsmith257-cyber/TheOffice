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
import type { Action } from "../core/authority/action.ts";
import { type CapabilityPayload, type CapabilityRefusal, type SignedCapability, verifyCapability } from "../core/authority/capability.ts";
import { canonical, digestOf } from "../core/authority/digest.ts";
import { type Blocker, blockedBy, covers, type Guards, type Hold, type OwnerStop, type Scope, type Subject } from "../core/authority/hold.ts";
import { ACTION_KINDS, type ActionKind, type RoleTitle } from "../core/authority/kinds.ts";
import { type Environment, liveProblems, type Manifest, parseManifest } from "../core/connector/manifest.ts";
import { type BusinessId, type CapabilityId, type ConnectorId, type DecisionId, type ExternalTransactionId, type LegalEntityId, newId, type ReceiptId, type RoleId } from "../core/ids.ts";
import type { ActionRequestEvent } from "../core/lifecycle/action-request.ts";
import type { Instant } from "../core/treasury/keys.ts";
import type { RecheckResult } from "../core/treasury/treasury.ts";
import { treasury } from "../control/treasury/treasury.ts";
import { type Adapter, type Call, type Clock, Disallowed, type Effect, NoResponse, type Request, requestFor, requestDigest, type Transport } from "./connector.ts";
import { type Credential, credentialProblem } from "./credential.ts";

export type Config = {
	pool: pg.Pool;
	entity: LegalEntityId;
	environment: Environment;
	// control's capability key, public half.
	controlKey: KeyObject;
	// One adapter per provider, from signed connector bundles.
	adapters: ReadonlyMap<string, Adapter>;
	// The business's vault scope, or the treasury vault scope for a `treasury/` reference. A secret stays in this
	// process's memory.
	vault: (connector: ConnectorId, ref: string) => Promise<Credential>;
	transport: Transport;
	clock: Clock;
	// The pause between lookups while a lost request may still land, and how many unanswered lookups after the
	// landing bound leave the call to reconciliation.
	lookupEveryMs?: number;
	lookupsAfterBound?: number;
};

export type Refusal = CapabilityRefusal | "wrong_entity" | "unknown_capability" | "payload_mismatch" | "digest_mismatch" | "no_connector" | "not_ready" | "already_claimed" | "recheck_failed" | "blocked" | "suppressed";

// The outcome the executor reports. A call stays ambiguous when the owner stop halts its lookups, which makes it
// residual exposure, or when the provider stops answering them after the landing bound. Reconciliation against the
// provider's effects feed then settles it (docs/spec/17-audit-and-transcripts.md).
export type Outcome =
	| { state: "succeeded"; receipt: ReceiptId; transaction: ExternalTransactionId }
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
	// "prepared": an earlier call of a write that takes several, answered. "accepted": the provider took the call and
	// said nothing of its effect, so a lookup decides it.
	answer: "effect" | "no_effect" | "prepared" | "accepted" | "no_response" | "not_sent";
	effect: Effect | null;
	trigger: ActionRequestEvent | null;
};

type Live = { id: ConnectorId; business: BusinessId; provider: string; manifest: Manifest; adapter: Adapter; secrets: Map<string, string> };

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

const DONE: readonly ActionRequestEvent[] = ["effect_confirmed", "no_effect_confirmed", "effect_found", "no_effect_found"];
type Row = Record<string, unknown>;

// Treasury's recheck on the claim's own connection, so it reads the state the claim commits against: the claim holds
// the chain heads, which every treasury transaction takes first. Treasury's snapshot opens and ends a read-only
// transaction around its reads, and here the claim's transaction is that transaction, so those statements do nothing.
function within(c: pg.PoolClient): pg.Pool {
	const query = (text: string, values?: unknown[]) => (/^\s*(begin|commit|rollback)\b/i.test(text) ? Promise.resolve({ rows: [], rowCount: 0 }) : c.query(text, values));
	return { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;
}

export function executor(cfg: Config) {
	const { pool, entity, clock } = cfg;
	const live = new Map<ConnectorId, Live>();
	const iso = (ms: number) => new Date(ms).toISOString() as Instant;

	// G-24: load only live connectors whose manifest is valid and may be live here, with credentials for this
	// environment (G-26). The rest are refused, each with its reasons.
	async function load(): Promise<{ loaded: ConnectorId[]; refused: { connector: ConnectorId; problems: string[] }[] }> {
		const rows = (await pool.query("select c.id, c.business, c.provider from connector c join business b on b.id = c.business where b.entity = $1 and c.state = 'live' order by c.id", [entity])).rows;
		const refused: { connector: ConnectorId; problems: string[] }[] = [];
		live.clear();
		for (const r of rows) {
			const id = r.id as ConnectorId;
			const adapter = cfg.adapters.get(String(r.provider));
			const parsed = adapter ? parseManifest(adapter.manifest) : { ok: false as const, errors: [`no signed adapter for ${r.provider}`] };
			const problems = parsed.ok ? liveProblems(parsed.value, cfg.environment) : parsed.errors;
			if (parsed.ok && parsed.value.provider !== r.provider) problems.push(`the manifest is for ${parsed.value.provider}, not ${r.provider}`);
			const secrets = new Map<string, string>();
			if (parsed.ok && !problems.length)
				for (const ref of parsed.value.auth.secrets) {
					const c = await cfg.vault(id, ref);
					const p = credentialProblem(c, cfg.environment);
					if (p) problems.push(p);
					else secrets.set(ref, c.secret);
				}
			if (problems.length || !parsed.ok || !adapter) refused.push({ connector: id, problems });
			else live.set(id, { id, business: r.business as BusinessId, provider: String(r.provider), manifest: parsed.value, adapter, secrets });
		}
		return { loaded: [...live.keys()], refused };
	}

	// The connector an action runs through: the one it names, or for a purchase the business's live connector for the
	// vendor. The executor resolves no destination: the adapter sends the action's own fields.
	function connectorFor(a: Action): Live | undefined {
		if ("connector" in a) return live.get(a.connector);
		// A reply goes out through the connector its thread came in through, which must be the business's own.
		if (a.kind === "mail.send") {
			const c = a.thread ? live.get(a.thread.connector) : undefined;
			return c?.business === a.business ? c : undefined;
		}
		if (a.kind === "purchase") return [...live.values()].find((c) => c.business === a.business && c.provider === a.vendor);
		return undefined;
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
			entity,
			business: a.business,
			kind: a.kind,
			connector: conn.id,
			expires_at: a.expires_at,
			approvals: rows.map((d) => ({ decision: d.id as DecisionId, role: d.approver as RoleId, expires_at: iso(Date.parse(String(d.expires_at))) })),
		};
		return { subject, revoked };
	}

	const stopsOn = (all: readonly (Hold | OwnerStop)[], s: Pick<Subject, "entity" | "business" | "kind" | "connector">): Blocker[] =>
		ACTION_KINDS[s.kind].stopRunbook ? [] : all.filter((h): h is OwnerStop => h.class === "stop" && covers(h, s)).map((h) => ({ blocker: "owner_stop", hold: h.id }));

	// The request a call sends, with the credential from memory.
	function request(conn: Live, call: Call): Request {
		const ref = conn.manifest.auth.secrets[0];
		return requestFor(conn.manifest, call, (ref && conn.secrets.get(ref)) ?? "");
	}

	type Running = { p: CapabilityPayload; a: Action; conn: Live };

	// provider.called for one call, committed before it is sent. The write's transaction also checks blockedBy() and
	// claims the capability's nonce, so a capability runs once.
	async function called(run: Running, call: Call, req: Request, claim: boolean): Promise<string> {
		return tx(async (c) => {
			const { p, a, conn } = run;
			const id = await append(c, "provider.called", a, {
				action_request: p.request,
				capability: p.capability,
				nonce: p.nonce,
				connector: conn.id,
				operation: call.operation,
				request_sha256: requestDigest(req),
			});
			const all = await holds(c);
			const now = iso(clock.now());
			if (claim) {
				const { subject, revoked } = await subjectOf(c, p, a, conn);
				const guards: Guards = { holds: all.filter((h): h is Hold => h.class !== "stop"), stops: all.filter((h): h is OwnerStop => h.class === "stop"), revoked };
				const blockers = blockedBy(subject, guards, now);
				if (blockers.length) refuse("blocked", blockers);
				// G-50: a recipient who unsubscribed after the approval is refused here, before the provider call. Every
				// recipient and every suppression row is an address as the database stored it, its own lower() in any locale,
				// so the comparison is exact.
				if (a.kind === "mail.send" && (await c.query("select from mail_suppression where business = $1 and address = any($2)", [a.business, a.recipients])).rowCount) refuse("suppressed");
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
				const stops = stopsOn(all, { entity, business: a.business, kind: a.kind, connector: conn.id });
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

	const finished = (o: { receipt: ReceiptId; transaction: ExternalTransactionId | null }, found: boolean): Outcome =>
		found && o.transaction ? { state: "succeeded", receipt: o.receipt, transaction: o.transaction } : { state: "failed", receipt: o.receipt };

	async function execute(signed: SignedCapability): Promise<Result> {
		try {
			return { ok: true, value: await run(signed) };
		} catch (e) {
			if (e instanceof Refused) return e.result;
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
		const a = row.action as Action;
		if (digestOf(a) !== p.digest || row.digest !== p.digest || a.kind !== p.kind || a.entity !== p.entity || a.business !== p.business) return refuse("digest_mismatch");
		const conn = connectorFor(a);
		if (!conn) return refuse("no_connector");
		if (row.claimed_at !== null) return refuse("already_claimed");
		if (row.state !== "ready") return refuse("not_ready");
		const running = { p, a, conn };
		const bound = conn.manifest.retry.max_landing_seconds * 1000;
		let call = await conn.adapter.write(a, p.idempotency_key);
		let req = request(conn, call);
		let callId: string | null = await called(running, call, req, true);
		// Each call of the write in turn. Only the last can have its effect, so a write stopped before its last call has
		// none.
		for (;;) {
			const sentAt = clock.now();
			const base = { call: callId, connector: conn.id, operation: call.operation, sent_at: iso(sentAt) };
			const none = async (answer: ReceiptResult["answer"]) => {
				await discard(running);
				return finished(await receipt(running, { ...base, answer, effect: null, trigger: "no_effect_confirmed" }), false);
			};
			// A capability that expired while it was claimed sends nothing more, so a later lookup can bound the landing time
			// by the capability's expiry.
			if (callId === null || sentAt >= Date.parse(p.expires_at)) return none("not_sent");
			const got = await send(req);
			if (!got) {
				await receipt(running, { ...base, answer: "no_response", effect: null, trigger: "result_unknown" });
				return resolve(running, sentAt + bound);
			}
			let next: Call | null;
			try {
				next = (await conn.adapter.next?.(call, got.answer, a)) ?? null;
				if (next) req = request(conn, next);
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
			await receipt(running, { ...base, answer: "prepared", effect: null, trigger: null });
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

	// Before a write's end without effect is recorded, what it left at the provider under its key, such as a reply draft,
	// is listed and removed: each call with its provider.called row first and a receipt that decides nothing. So a crash
	// here repeats the cleanup on recovery. An owner stop keeps these calls too, and a call that fails or gets no answer
	// ends the cleanup.
	async function discard(run: Running): Promise<void> {
		const d = run.conn.adapter.discard;
		if (!d) return;
		const once = async (call: Call): Promise<{ answer: unknown } | null> => {
			const req = request(run.conn, call);
			let callId: string;
			try {
				callId = await called(run, call, req, false);
			} catch (e) {
				if (e instanceof Refused && e.result.reason === "blocked") return null;
				throw e;
			}
			const base = { call: callId, connector: run.conn.id, operation: call.operation, sent_at: iso(clock.now()), effect: null, trigger: null };
			const got = await send(req).catch(() => null);
			await receipt(run, { ...base, answer: got ? "no_effect" : "no_response" });
			return got;
		};
		const listed = await once(d.list(run.p.idempotency_key, run.a));
		for (const call of listed ? d.remove(listed.answer, run.a) : []) if (!(await once(call))) return;
	}

	// Look the effect up by the idempotency key until it is found, or until a lookup sent after the landing bound finds
	// nothing. Under an owner stop the lookups stop too, and the call stays ambiguous as residual exposure.
	async function resolve(run: Running, deadline: number): Promise<Outcome> {
		const { conn, p } = run;
		const every = cfg.lookupEveryMs ?? 15_000;
		let unanswered = 0;
		for (;;) {
			const call = conn.adapter.lookup(p.idempotency_key, run.a);
			const req = request(conn, call);
			let callId: string;
			try {
				callId = await called(run, call, req, false);
			} catch (e) {
				if (e instanceof Refused && e.result.reason === "blocked") return { state: "ambiguous", why: "owner_stop" };
				throw e;
			}
			const sentAt = clock.now();
			const base = { call: callId, connector: conn.id, operation: call.operation, sent_at: iso(sentAt) };
			const got = await send(req);
			if (got) {
				const read = conn.adapter.read(call, got.answer);
				const effect = read === "unknown" ? null : read;
				if (effect) return finished(await receipt(run, { ...base, answer: "effect", effect, trigger: "effect_found" }), true);
				if (sentAt >= deadline) {
					await discard(run);
					return finished(await receipt(run, { ...base, answer: "no_effect", effect: null, trigger: "no_effect_found" }), false);
				}
				await receipt(run, { ...base, answer: "no_effect", effect: null, trigger: null });
			} else {
				await receipt(run, { ...base, answer: "no_response", effect: null, trigger: null });
				if (sentAt >= deadline && ++unanswered >= (cfg.lookupsAfterBound ?? 3)) return { state: "ambiguous", why: "no_answer" };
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
		for (const r of rows) {
			const p = r.payload as CapabilityPayload;
			const a = r.action as Action;
			const conn = connectorFor(a);
			if (!conn) continue;
			const run = { p, a, conn };
			// The process died with the write in flight: its result is unknown until a lookup finds it. The receipt names
			// the action's kind, since the write's call may no longer build, such as a reply whose approved body has gone.
			if (!r.unknown) await receipt(run, { call: null, connector: conn.id, operation: a.kind, sent_at: iso(Date.parse(String(r.claimed_at))), answer: "no_response", effect: null, trigger: "result_unknown" });
			out.push({ capability: p.capability, outcome: await resolve(run, Date.parse(p.expires_at) + conn.manifest.retry.max_landing_seconds * 1000) });
		}
		return out;
	}

	return { load, execute, recover };
}

export type Executor = ReturnType<typeof executor>;
