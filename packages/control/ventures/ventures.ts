// control's side of the venture lifecycle (build plan PR-15b), as office_control: gates G-42, G-43 and G-44, and G-18's
// owner-capital predicate. Every guard reads a record, never an agent's claim. Each move commits with its
// venture_transition row and its venture.transitioned event in one transaction (G-70), and migration 0033's trigger
// refuses a state change without them.
import type { KeyObject } from "node:crypto";
import type pg from "pg";
import { type CeilingKey, type EventKey, type Instant } from "../../core/treasury/keys.ts";
import { type ActionRequestId, type BusinessId, type LegalEntityId, newId, type OwnerExceptionId, type RoleId } from "../../core/ids.ts";
import { readMetric, type Scope } from "../../core/metrics/registry.ts";
import { type CapitalFacts, type CapitalRefusal, type Comparison, type Limit, LIMIT_FIELDS, type LimitField, mayProposeOwnerCapital } from "../../core/ventures/capital.ts";
import { type CloseRecords, closeProblems } from "../../core/ventures/close.ts";
import { decide, type Guard, type MoveRefusal, rowOf, type Signed, type Title, type VentureEvent, type VentureState } from "../../core/ventures/lifecycle.ts";
import { cutWindows, evaluateVentureTriggers, inBand, parseFeed, type VenturePolicy, type Verdict, type Window } from "../../core/ventures/triggers.ts";
import { capitalOption } from "../research/capital.ts";
import { unproven } from "../research/market-test.ts";
import { archive } from "../research/research.ts";
import { ownerKeys } from "../authority/authority.ts";
import { limitsInForce } from "./limits.ts";
import { openMoney } from "./open-money.ts";
import { closeSources } from "./sources.ts";
import { released } from "./tranche.ts";
import { directorOfSql } from "../tasks/tasks.ts";
import { within } from "../treasury/treasury.ts";

export type Refusal = { ok: false; reason: MoveRefusal | "unknown_business" | "unknown_role" | "ceiling_refused" | "not_permitted" | "not_current" | "already_proposed" | "tranche_released" | "test_not_passed"; connectors?: string[] };
class Refused extends Error {
	readonly refusal: Refusal;
	constructor(reason: Refusal["reason"], connectors?: string[]) {
		super(reason);
		this.refusal = { ok: false, reason, ...(connectors ? { connectors } : {}) };
	}
}

// The wind-down event of each state that has one. A watch venture winds down because no testable cause was found.
const WINDS_DOWN: Readonly<Record<string, VentureEvent>> = { incubating: "pilot_failed", operating: "thesis_falsified", watch: "no_testable_cause", turnaround: "turnaround_failed" };

// L74: the connectors a launch plan's step made, each approved with its step's done event as the evidence, that are not
// live yet. After the launch the executor serves only a live one, so the venture cannot launch while one waits. A revoked
// one stops counting once the business has a live connector of its provider, its replacement (L75, L80).
const PLAN_CONNECTORS_NOT_LIVE = `select distinct k.id from connector k
	join event t on t.business = k.business and t.type = 'connector.transitioned' and t.payload ->> 'connector' = k.id and t.payload ->> 'to' = 'approved'
	join event d on d.id = t.payload ->> 'evidence' and d.type = 'provisioning.step_done'
	where k.business = $1 and k.state <> 'live'
	and not (k.state = 'revoked' and exists (select from connector l where l.business = k.business and l.provider = k.provider and l.state = 'live')) order by k.id`;

// Each close record's source, one function each, which sources.ts reads from its record. Null means no record, which
// refuses as `record_missing`.
export type VentureSources = {
	// How many of checkout, fulfillment, support and refund are untested.
	launchUntested(c: pg.ClientBase, business: BusinessId): Promise<number | null>;
	liveCheckouts(c: pg.ClientBase, business: BusinessId): Promise<number | null>;
	liveCampaigns(c: pg.ClientBase, business: BusinessId): Promise<number | null>;
	liveSubscriptions(c: pg.ClientBase, business: BusinessId): Promise<number | null>;
	customersWithoutNotice(c: pg.ClientBase, business: BusinessId): Promise<number | null>;
	payingCustomers(c: pg.ClientBase, business: BusinessId): Promise<number | null>;
};
// What the owner reads and decides on, carried by the exception's event: the proposal and what it was compared with.
export type OwnerCapitalAsk = Comparison & {
	proposal: number;
	forecast: string;
	commitment_cents: number;
	downside_limit_cents: number;
	concentration_limit_bps: number;
	venture_committed_cents: number;
	portfolio_committed_cents: number;
	purpose: string;
	stop_condition: string;
};
const iso = (d: Date | string) => new Date(d).toISOString();
const LIVE_REQUEST = "('approved', 'ready', 'executing', 'succeeded')";

// A hold over the portfolio, the entity, or the business once it exists.
const held = async (c: pg.ClientBase, entity: LegalEntityId, business: BusinessId | null) =>
	(await c.query("select from hold where released_at is null and (scope = 'portfolio' or (scope = 'entity' and scope_ref = $1) or (scope = 'business' and scope_ref = $2))", [entity, business])).rowCount! > 0;

async function record(c: pg.ClientBase, x: { entity: LegalEntityId; business: BusinessId; from: VentureState | "none"; event: VentureEvent; to: VentureState; by: RoleId | null; verifiedBy?: RoleId; evaluatedAt?: string; request?: ActionRequestId; recovery?: string; at: string }) {
	await c.query(
		"insert into venture_transition (business, from_state, event, to_state, decided_by, verified_by, evaluated_at, request, recovery, at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
		[x.business, x.from, x.event, x.to, x.by, x.verifiedBy ?? null, x.evaluatedAt ?? null, x.request ?? null, x.recovery ?? null, x.at],
	);
	await c.query("update business set state = $2 where id = $1", [x.business, x.to]);
	await c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, null)", [
		newId("event"),
		"venture.transitioned",
		x.entity,
		x.business,
		{ business: x.business, from: x.from, event: x.event, to: x.to, by: x.by, verified_by: x.verifiedBy ?? null, evaluated_at: x.evaluatedAt ?? null, request: x.request ?? null, recovery: x.recovery ?? null },
		x.by,
	]);
}

// The lifecycle's first row: the CEO signs a funded pitch, and the venture opens in the initial state with its `funded`
// transition. research's move into Incubate (packages/control/research/incubate.ts) calls this in its own transaction,
// which also names the venture on the idea, and migration 0041 refuses any other business control inserts. A venture has
// one GM from its first moment (docs/spec/04-authority.md#roles-at-launch): the role its launch plan, its inbox and its
// workers answer to.
export async function openVenture(c: pg.ClientBase, x: { entity: LegalEntityId; name: string; by: RoleId; at: string }): Promise<{ ok: true; business: BusinessId; gm: RoleId } | { ok: false; reason: MoveRefusal }> {
	const title = (await c.query("select name from role where id = $1 and business is null", [x.by])).rows[0]?.name;
	const d = decide("none", "funded", { by: title ? [title] : [], held: await held(c, x.entity, null), guards: {} });
	if (!d.ok) return d;
	const business = newId("business") as BusinessId;
	await c.query("insert into business (id, entity, name) values ($1, $2, $3)", [business, x.entity, x.name]);
	await record(c, { entity: x.entity, business, from: "none", event: "funded", to: d.to, by: x.by, at: x.at });
	const gm = newId("role") as RoleId;
	await c.query("insert into role (id, business, name) values ($1, $2, 'gm')", [gm, business]);
	await c.query("insert into environment (id, business, kind) values ($1, $3, 'dev'), ($2, $3, 'prod')", [newId("environment"), newId("environment"), business]);
	return { ok: true, business, gm };
}

// ownerKey: the owner's public key, which G-18's limits in force are verified under. ownerCapital needs it.
// now: control's clock, which dates a G-18 proposal; the system clock unless given.
export function ventures(cfg: {
	pool: pg.Pool;
	policy: VenturePolicy;
	sources?: Partial<VentureSources>;
	ownerKey?: KeyObject;
	now?: () => Instant;
	// Runs inside a move to winding_down's transaction; a throw refuses the move.
	onWindingDown?: (c: pg.ClientBase, x: { entity: LegalEntityId; business: BusinessId; at: string }) => Promise<void>;
}) {
	const { pool, policy } = cfg;
	const now = cfg.now ?? (() => new Date().toISOString() as Instant);
	const sources: VentureSources = { ...closeSources(pool), ...cfg.sources };

	async function tx<T>(body: (c: pg.PoolClient) => Promise<T>): Promise<T | Refusal> {
		const c = await pool.connect();
		try {
			await c.query("begin");
			const v = await body(c);
			await c.query("commit");
			return v;
		} catch (e) {
			await c.query("rollback").catch(() => {});
			if (e instanceof Refused) return e.refusal;
			throw e;
		} finally {
			c.release();
		}
	}
	const count = async (c: pg.ClientBase, sql: string, params: unknown[]) => Number((await c.query(sql, params)).rows[0].n);

	// A move locks its venture `for no key update`, which still orders two moves of one venture, and never `for update`:
	// every event that names the business takes `for key share` on its row in its foreign-key check, after
	// append_event() took the chain heads, so a `for update` held here while the move waits for the heads deadlocks
	// with it (docs/spec/17-audit-and-transcripts.md#how-the-trail-resists-tampering).
	async function venture(c: pg.ClientBase, entity: LegalEntityId, business: BusinessId): Promise<VentureState> {
		const b = (await c.query("select state from business where id = $1 and entity = $2 and not research for no key update", [business, entity])).rows[0];
		if (!b) throw new Refused("unknown_business");
		return b.state;
	}
	// A role's titles for a move on this venture. A business role acts only for its own venture. The venture's director
	// is the director whose staffing pool holds it, by tasks.ts's lookup that supervisorOf runs, and the CEO stands in
	// only while the venture is in the CEO pool (docs/spec/04-authority.md).
	async function titles(c: pg.ClientBase, entity: LegalEntityId, business: BusinessId, role: RoleId): Promise<Title[]> {
		const r = (
			await c.query(
				`select r.name, r.business, b.entity, ${directorOfSql("$2")} as director from role r left join business b on b.id = r.business where r.id = $1`,
				[role, business],
			)
		).rows[0];
		if (!r || (r.business && (r.entity !== entity || r.business !== business))) throw new Refused("unknown_role");
		if (r.name === "director") return r.director === role ? ["director"] : [];
		return r.name === "ceo" && r.director === null ? ["ceo", "director"] : [r.name];
	}
	// The windows since a time, each counted from the registry's metrics, and its S1 tickets as operational misses.
	async function windowsSince(c: pg.ClientBase, scope: Scope, from: string, at: string): Promise<Window[]> {
		const orders = (await c.query("select occurred_at from processor_event where business = $1 and type = 'charge.succeeded' and occurred_at >= $2 and occurred_at < $3", [scope.business, from, at])).rows.map((r) => iso(r.occurred_at));
		const out: Window[] = [];
		for (const b of cutWindows(orders, from, at, policy.window)) {
			const [o, r, k] = await Promise.all(["venture.orders", "venture.refunded_orders", "venture.contribution"].map((m) => readMetric(c, m, scope, b.start, b.end)));
			const misses = await count(c, "select count(*) as n from ticket where business = $1 and severity = 'S1' and filed_at >= $2 and filed_at < $3", [scope.business, b.start, b.end]);
			out.push({ ...b, orders: o!.value, refunded_orders: r!.value, contribution_cents: k!.value, misses });
		}
		return out;
	}
	// When the venture last entered a state; for operating with no recorded move, its first sale.
	async function since(c: pg.ClientBase, business: BusinessId, state: VentureState): Promise<string | null> {
		const t = (await c.query("select max(at) as at from venture_transition where business = $1 and to_state = $2", [business, state])).rows[0].at;
		if (t) return iso(t);
		if (state !== "operating") return null;
		const first = (await c.query("select min(occurred_at) as at from processor_event where business = $1 and type = 'charge.succeeded'", [business])).rows[0].at;
		return first ? iso(first) : null;
	}
	const openSuspense = (c: pg.ClientBase, entity: LegalEntityId) =>
		count(c, "select count(*) as n from event o where o.entity = $1 and o.type = 'suspense.opened' and not exists (select from event x where x.entity = $1 and x.type = 'suspense.cleared' and x.payload ->> 'item' = o.payload ->> 'item')", [entity]);

	async function closeRecords(c: pg.ClientBase, entity: LegalEntityId, business: BusinessId): Promise<CloseRecords> {
		const policyDays = (await c.query("select (document -> 'holdbacks' ->> 'dispute_days')::integer as days from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.days;
		const lastSale = (await c.query("select max(occurred_at) as at from processor_event where business = $1 and type = 'charge.succeeded'", [business])).rows[0].at;
		const money = await openMoney(c, business);
		return {
			live_checkouts: await sources.liveCheckouts(c, business),
			live_campaigns: await sources.liveCampaigns(c, business),
			live_subscriptions: await sources.liveSubscriptions(c, business),
			customers_without_notice: await sources.customersWithoutNotice(c, business),
			last_sale_at: lastSale ? iso(lastSale) : null,
			// G-14 keeps the policy's dispute_days at least the processor manifest's window.
			dispute_days: policyDays ?? Number.POSITIVE_INFINITY,
			open_holdbacks: money.holdbacks,
			open_refunds: money.refunds,
			open_suspense: await openSuspense(c, entity),
			live_connectors: await count(c, "select count(*) as n from connector where business = $1 and state <> 'revoked'", [business]),
		};
	}

	// Each guard of a row, computed from records. watch_evaluation and recovery pass only through evaluate() and
	// authorizeRecovery(), which make the record first; move() cannot.
	async function guard(c: pg.ClientBase, g: Guard, x: { entity: LegalEntityId; business: BusinessId; request?: ActionRequestId; at: string }): Promise<MoveRefusal | null> {
		const scope = { entity: x.entity, business: x.business };
		switch (g) {
			case "first_paid_order":
				return (await readMetric(c, "venture.orders", scope, "-infinity", x.at)).value > 0 ? null : "no_paid_order";
			case "launch_tested": {
				const n = await sources.launchUntested(c, x.business);
				return n === null ? "record_missing" : n > 0 ? "launch_untested" : null;
			}
			case "wind_down_approved":
				return x.request && (await c.query(`select from action_request q join task k on k.id = q.task where q.id = $1 and k.business = $2 and q.action ->> 'kind' = 'venture.wind_down' and q.state in ${LIVE_REQUEST}`, [x.request, x.business])).rowCount ? null : "no_wind_down";
			case "watch_evaluation":
				return "no_watch_evaluation";
			case "recovery":
				return "no_recovery";
			case "in_band": {
				const watched = await since(c, x.business, "watch");
				const first = watched ? (await windowsSince(c, scope, watched, x.at)).find((w) => w.closed && w.orders >= policy.window.min_orders) : undefined;
				return first && inBand(first, policy) ? null : "out_of_band";
			}
			case "exit_met": {
				const r = (await c.query("select authorized_at, deadline, exit_contribution_cents, exit_refund_rate_bps from venture_recovery where business = $1 order by authorized_at desc limit 1", [x.business])).rows[0];
				if (!r || Date.parse(x.at) > Date.parse(r.deadline)) return "exit_not_met";
				const [k, rate] = await Promise.all(["venture.contribution", "venture.refund_rate_bps"].map((m) => readMetric(c, m, scope, iso(r.authorized_at), x.at)));
				return k!.value >= Number(r.exit_contribution_cents) && rate!.value <= r.exit_refund_rate_bps ? null : "exit_not_met";
			}
			case "closed_commercially":
			case "closed_financially":
				return closeProblems(g === "closed_commercially" ? "commercially_closed" : "financially_closed", await closeRecords(c, x.entity, x.business), x.at)[0] ?? null;
			// A partner at a new vendor enters the recovery inventory pending, with no date. G-24's owner command verifies the
			// account before its connector goes live, and no account directory table holds that date yet, so a pending
			// partner counts as verified once this business has a live connector for it (docs/spec/07-security.md).
			case "partners_recoverable":
				return (await c.query("select from recovery_inventory i where i.business = $1 and i.verified_at is null and not exists (select from connector k where k.business = i.business and k.provider = i.provider and k.state = 'live')", [x.business])).rowCount ? "partner_unrecoverable" : null;
			case "connectors_live":
				return (await c.query(PLAN_CONNECTORS_NOT_LIVE, [x.business])).rowCount ? "connector_not_live" : null;
		}
	}

	async function decideAndRecord(c: pg.ClientBase, x: { entity: LegalEntityId; business: BusinessId; event: VentureEvent; by: RoleId | null; verifiedBy?: RoleId; actors: Signed; given?: Partial<Record<Guard, null>>; request?: ActionRequestId; evaluatedAt?: string; recovery?: string; at: string }) {
		const from = await venture(c, x.entity, x.business);
		const row = rowOf(from, x.event);
		const guards: Partial<Record<Guard, MoveRefusal | null>> = { ...x.given };
		for (const g of row?.guards ?? []) if (!(g in guards)) guards[g] = await guard(c, g, x);
		const d = decide(from, x.event, { ...x.actors, held: await held(c, x.entity, x.business), guards });
		if (!d.ok && d.reason === "connector_not_live") throw new Refused(d.reason, (await c.query(PLAN_CONNECTORS_NOT_LIVE, [x.business])).rows.map((r) => String(r.id)));
		if (!d.ok) throw new Refused(d.reason);
		await record(c, { ...x, from, to: d.to });
		// G-43's notice receipts: the move to winding_down opens the GM's gm.wind_down_notice task in the same transaction
		// (control's main wires it to the task registry), so the close counts every customer it has not reached.
		if (d.to === "winding_down") await cfg.onWindingDown?.(c, { entity: x.entity, business: x.business, at: x.at });
		return { ok: true as const, from, to: d.to };
	}

	// A role's move. `by` decides, and `verifiedBy` verifies where the row names a verifier: the venture's director for
	// the GM's launched and commercially_closed, and the other of the Controller and Compliance for financially_closed.
	function move(x: { entity: LegalEntityId; business: BusinessId; event: VentureEvent; by: RoleId; verifiedBy?: RoleId; request?: ActionRequestId; at: string }) {
		return tx(async (c) => {
			const by = await titles(c, x.entity, x.business, x.by);
			const actors: Signed = x.verifiedBy ? { by, verifiedBy: await titles(c, x.entity, x.business, x.verifiedBy) } : { by };
			return decideAndRecord(c, { ...x, actors });
		});
	}

	// The effect of an approved venture.wind_down (04's internal kinds): the approver, who is the CEO, moves the venture
	// from whichever state it is in, by that state's wind-down row.
	async function windDown(x: { entity: LegalEntityId; business: BusinessId; by: RoleId; request: ActionRequestId; at: string }) {
		const state = (await pool.query("select state from business where id = $1 and entity = $2", [x.business, x.entity])).rows[0]?.state as string | undefined;
		return move({ ...x, event: WINDS_DOWN[state ?? ""] ?? "thesis_falsified" });
	}

	// G-42: evaluate the automatic trigger from the records, record the verdict, and move an operating venture to watch
	// on a watch verdict. A stale or missing payment feed records a data incident and moves nothing.
	function evaluate(x: { entity: LegalEntityId; business: BusinessId; at: string }): Promise<{ ok: true; verdict: Verdict; moved: boolean } | Refusal> {
		return tx(async (c) => {
			const state = await venture(c, x.entity, x.business);
			const sync = (await c.query("select max(recorded_at) as at from cycle_run where entity = $1 and loop = 'processor.backfill' and state = 'completed' and recorded_at <= $2", [x.entity, x.at])).rows[0].at;
			const feed = parseFeed(sync ? iso(sync) : null, x.at, policy.payment_feed_max_age_hours);
			const from = state === "operating" ? await since(c, x.business, "operating") : null;
			const windows = from && feed.kind === "fresh" ? await windowsSince(c, x, from, x.at) : [];
			const verdict = state === "operating" ? evaluateVentureTriggers(windows, feed, policy) : ({ verdict: "none", reason: null } as const);
			await c.query("insert into venture_evaluation (business, evaluated_at, verdict, reason, feed_as_of, windows) values ($1, $2, $3, $4, $5, $6)", [
				x.business,
				x.at,
				verdict.verdict,
				verdict.reason,
				feed.kind === "missing" ? null : feed.as_of,
				JSON.stringify(windows),
			]);
			if (verdict.verdict !== "watch") return { ok: true as const, verdict, moved: false };
			// A refused move, such as under a hold, keeps the venture where it is and the verdict recorded.
			await c.query("savepoint watch");
			try {
				await decideAndRecord(c, { ...x, event: "watch_triggered", by: null, actors: { by: ["control"] }, given: { watch_evaluation: null }, evaluatedAt: x.at });
				return { ok: true as const, verdict, moved: true };
			} catch (e) {
				if (!(e instanceof Refused)) throw e;
				await c.query("rollback to savepoint watch");
				return { ok: true as const, verdict, moved: false };
			}
		});
	}

	// A watch venture's recovery experiment, authorized by its director: the experiment, its loss cap as a treasury
	// ceiling, its forecast with the exit thresholds as the pass rule (G-41), the recovery record, and the move to
	// turnaround, in one transaction. It has no error rates: research's power designs cover acquisition only.
	function authorizeRecovery(x: { entity: LegalEntityId; business: BusinessId; by: RoleId; hypothesis: string; deadline: string; spend_ceiling_cents: number; exit_contribution_cents: number; exit_refund_rate_bps: number; at: string }) {
		return tx(async (c) => {
			const actors = { by: await titles(c, x.entity, x.business, x.by) };
			const state = await venture(c, x.entity, x.business);
			const pre = decide(state, "recovery_authorized", { ...actors, held: await held(c, x.entity, x.business), guards: { recovery: null } });
			if (!pre.ok) throw new Refused(pre.reason);
			const experiment = newId("experiment");
			await c.query("insert into experiment (id, business, hypothesis) values ($1, $2, $3)", [experiment, x.business, x.hypothesis]);
			await c.query(
				"insert into venture_recovery (experiment, business, authorized_by, authorized_at, deadline, spend_ceiling_cents, exit_contribution_cents, exit_refund_rate_bps) values ($1, $2, $3, $4, $5, $6, $7, $8)",
				[experiment, x.business, x.by, x.at, x.deadline, x.spend_ceiling_cents, x.exit_contribution_cents, x.exit_refund_rate_bps],
			);
			const set = await within(c, x.entity, x.by).post({
				type: "ceiling.set",
				id: `${experiment}/loss_cap` as EventKey,
				ceiling: newId("ceiling") as unknown as CeilingKey,
				limit: x.spend_ceiling_cents,
				at: x.at as never,
				links: { business: x.business, kind: "experiment_loss", experiment },
			});
			if (set.outcome.kind !== "applied") throw new Refused("ceiling_refused");
			const policyVersion = (await c.query("select id from policy_version where entity = $1 order by version desc limit 1", [x.entity])).rows[0]?.id;
			await archive(
				c,
				{ entity: x.entity, policyVersion, role: x.by },
				experiment,
				"experiment",
				{
					hypothesis: x.hypothesis,
					pass_rule: `contribution at least ${x.exit_contribution_cents} cents and refund rate at most ${x.exit_refund_rate_bps} bps from authorization to the deadline`,
					deadline: x.deadline,
					spend_ceiling_cents: x.spend_ceiling_cents,
				},
				x.at as Instant,
			);
			await decideAndRecord(c, { ...x, event: "recovery_authorized", actors, given: { recovery: null }, recovery: experiment });
			return { ok: true as const, experiment };
		});
	}

	// G-18: the CEO proposes more owner cash for this venture. The conditions come from its records, the loss and the ask
	// from its latest capital memo option, the committed capital from the tranche ceilings, and the limits in force from
	// their settings. A proposal that passes is recorded, with what it was compared with, and its event. A limit whose
	// owner's latest row no longer verifies refuses as owner_resign_required, naming its field: the database still
	// counts that row, so no proposal passes until the owner signs again. The proposal is dated by control's clock, not
	// the caller's, since its time decides the 60-day condition. It asks the owner on the weekly batch: its owner exception
	// carries what the owner decides on, and clears only with the answer (packages/control/authority, L149).
	function ownerCapital(x: { entity: LegalEntityId; business: BusinessId; by: RoleId; use: CapitalFacts["use"] }): Promise<
		{ ok: true; proposal: number; owner_exception: OwnerExceptionId; comparison: Comparison; limits: Record<LimitField, Limit> } | { ok: false; reasons: CapitalRefusal[] } | { ok: false; reason: "owner_resign_required"; fields: LimitField[] } | Refusal
	> {
		return tx(async (c) => {
			await c.query("select lock_chain_heads()");
			const at = now();
			// More owner cash is a tranche release, which only an operating venture takes (docs/spec/03-domain-model.md).
			if ((await venture(c, x.entity, x.business)) !== "operating") throw new Refused("not_current");
			if (!(await c.query("select from role where id = $1 and name = 'ceo' and business is null", [x.by])).rowCount) throw new Refused("not_permitted");
			if (await unproven(c, x.business)) throw new Refused("test_not_passed");
			const scope = { entity: x.entity, business: x.business };
			const first = (await c.query("select min(occurred_at) as at from processor_event where business = $1 and type = 'charge.succeeded' and occurred_at <= $2", [x.business, at])).rows[0].at;
			const option = await capitalOption(c, x.entity, x.business);
			const committed = (
				await c.query(
					`select coalesce(sum(c.limit_cents) filter (where c.business = $2), 0) as venture, coalesce(sum(c.limit_cents), 0) as portfolio
					from ceiling c join business b on b.id = c.business where b.entity = $1 and not b.research and b.state <> 'financially_closed' and c.kind = 'tranche'`,
					[x.entity, x.business],
				)
			).rows[0];
			if (!cfg.ownerKey) throw new Error("ventures: ownerCapital reads the owner's limits, so it needs cfg.ownerKey");
			const limits = await limitsInForce(c, x.entity, policy.owner_capital, await ownerKeys(c, cfg.ownerKey, x.entity));
			const { downside_limit_cents: d, concentration_limit_bps: k } = limits;
			if (d.source === "owner_resign_required" || k.source === "owner_resign_required")
				return { ok: false as const, reason: "owner_resign_required" as const, fields: LIMIT_FIELDS.filter((f) => limits[f].source === "owner_resign_required") };
			const decision = mayProposeOwnerCapital(
				{
					paying_customers: await sources.payingCustomers(c, x.business),
					first_order_at: first ? iso(first) : null,
					orders: (await readMetric(c, "venture.orders", scope, "-infinity", at)).value,
					contribution_cents: (await readMetric(c, "venture.contribution", scope, "-infinity", at)).value,
					open_suspense: await openSuspense(c, x.entity),
					open_issues: await count(c, "select count(*) as n from compliance_case where business = $1 and state <> 'decided'", [x.business]),
					use: x.use,
					option,
					committed: { venture_cents: Number(committed.venture), portfolio_cents: Number(committed.portfolio) },
				},
				policy.owner_capital,
				{ downside_limit_cents: d.value, concentration_limit_bps: k.value },
				at,
			);
			if (!decision.ok || !option || !x.use) return decision as { ok: false; reasons: CapitalRefusal[] };
			if ((await c.query("select from owner_exception o join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = o.id where o.business = $1 and o.cleared_at is null and e.payload ? 'owner_capital'", [x.business])).rowCount) throw new Refused("already_proposed");
			if (await released(c, x.entity, option.forecast)) throw new Refused("tranche_released");
			const proposal = Number(
				(
					await c.query(
						`insert into owner_capital_proposal (entity, business, forecast, commitment_cents, loss_cents, venture_committed_cents, portfolio_committed_cents, concentration,
							downside_limit_cents, downside_source, concentration_limit_bps, concentration_source, purpose, stop_condition, proposed_by, proposed_at)
						values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) returning id`,
						[x.entity, x.business, option.forecast, option.commitment_cents, decision.comparison.loss_cents, committed.venture, committed.portfolio, decision.comparison.concentration, d.value, d.source, k.value, k.source, x.use.purpose, x.use.stop_condition, x.by, at],
					)
				).rows[0].id,
			);
			const append = (type: string, payload: object) => c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6)", [newId("event"), type, x.entity, x.business, payload, x.by]);
			const compared = { proposal, forecast: option.forecast, commitment_cents: option.commitment_cents, ...decision.comparison, downside_limit_cents: d.value, concentration_limit_bps: k.value };
			await append("owner_capital.proposed", compared);
			const ox = newId("owner_exception");
			const act = "Decide the CEO's request for more of your cash in this venture";
			await c.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, $3::timestamptz + interval '7 days', $4)", [ox, x.business, at, act]);
			const asked: OwnerCapitalAsk = { ...compared, venture_committed_cents: Number(committed.venture), portfolio_committed_cents: Number(committed.portfolio), purpose: x.use.purpose, stop_condition: x.use.stop_condition };
			await append("owner.exception_opened", { owner_exception: ox, act, owner_capital: asked });
			return { ok: true as const, proposal, owner_exception: ox, comparison: decision.comparison, limits: { downside_limit_cents: d, concentration_limit_bps: k } };
		});
	}

	return { move, windDown, evaluate, authorizeRecovery, ownerCapital };
}
