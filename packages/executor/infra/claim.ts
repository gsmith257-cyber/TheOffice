// The calls of one approved action that the executor runs outside executor.ts, once per capability (G-70): each call's
// provider.called row names the action request and commits before the call, under the chain heads. The first row
// claims the capability's nonce in the same transaction, with executor.ts's claim statement, so a replay sends nothing.
// An owner stop over the business or the kind refuses every row. The run ends with a receipt and action.executed,
// which authority's finish reads. infra/project.ts records that receipt for a call that fails after its claim too, so
// its request ends with an outcome (L49). A run that stops before it can record one, such as a crashed executor, stays
// executing, for the watchdog. infra/project.ts (gitlab.create_project) and library/publish.ts (library.publish) run
// this way.
import type pg from "pg";
import type { ActionKind } from "../../core/authority/kinds.ts";
import { blockedBy, type Subject } from "../../core/authority/hold.ts";
import { type BusinessId, type LegalEntityId, newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { stopOf } from "../deploy/record.ts";

export type ClaimRefusal = "owner_stop" | "already_claimed" | "not_ready" | "expired" | "unknown_capability";

export class Unclaimed extends Error {
	readonly reason: ClaimRefusal;
	constructor(reason: ClaimRefusal) {
		super(reason);
		this.reason = reason;
	}
}

export function capabilityCalls(cfg: { pool: pg.Pool; entity: LegalEntityId; now: () => number }) {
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

	// A call's provider.called row. With `claim`, it also claims the capability; on a refusal nothing commits and the
	// call throws Unclaimed.
	const called = (x: { kind: ActionKind; business: BusinessId | null; request: string; operation: string; call_sha256: string; claim: { capability: string; nonce: string } | null }) =>
		tx(async (c) => {
			const stops = (await c.query("select * from hold where class = 'stop' and released_at is null")).rows.map(stopOf);
			const subject: Subject = { entity: cfg.entity, business: x.business, kind: x.kind, connector: null, expires_at: null, approvals: [] };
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

	// The run's outcome, as executor.ts records a call's: its receipt and action.executed. `result.trigger` is
	// effect_confirmed for a run that did what the action asked, and no_effect_confirmed for one refused with no effect.
	const executed = (x: { business: BusinessId | null; request: string; capability: string; result: { trigger: "effect_confirmed" | "no_effect_confirmed" } & Record<string, unknown> }) =>
		tx(async (c) => {
			const receipt = newId("receipt");
			await c.query("insert into receipt (id, action_request, capability, result, recorded_at) values ($1, $2, $3, $4, $5)", [receipt, x.request, x.capability, x.result, iso()]);
			await c.query(`select append_event($2, 'action.executed', $1, $3, ${policy}, $4)`, [cfg.entity, newId("event"), x.business, { action_request: x.request, capability: x.capability, receipt, trigger: x.result.trigger }]);
		});

	return { called, executed };
}
