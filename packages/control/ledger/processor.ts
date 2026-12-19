// The merchant processor's records in the books (build plan PR-10), run as office_control. The executor stores each
// verified webhook in processor_event. This module posts each one once, opens and releases the sale's holdbacks as
// treasury obligations, and gives the sales chain its payout links.
//
//   sale     Dr 1100 Processor clearing, Cr 4000 Revenue, and the refund holdback
//   refund   Dr 4900 Refunds and discounts, Cr 1100, for what the charge's refund total adds
//   dispute  no entry: a compliance case for the Controller naming the charge, and the dispute's holdback
//   payout   Dr 5100 Payment fees, Cr 1100, for the fees the payout's items carry
//   bank     Dr 1000, Cr 1100, when the payout's bank line matches its complete sales chain (ledger.ts)
//
// So once a payout reaches the bank, 1100 holds nothing for the sales, fees and refunds it paid out.
//
// Lock order: each transaction calls lock_chain_heads() first, as ledger.ts does, then reads under the heads what it
// decided from, so a second poster of the same event finds it posted.
import { daysAfter, disputeHoldback, refundHoldback } from "@theoffice/connector-processor/holdback.ts";
import { PARSED } from "@theoffice/connector-processor/stripe.ts";
import type { Item } from "@theoffice/connector-processor/receive.ts";
import type { Cents } from "@theoffice/core/cents.ts";
import { disputeWindowProblem } from "@theoffice/core/connector/manifest.ts";
import { type BusinessId, type JournalEntryId, newId } from "@theoffice/core/ids.ts";
import type { EventKey, Instant, ObligationKey } from "@theoffice/core/treasury/keys.ts";
import { parsePolicy, type Policy } from "@theoffice/core/treasury/policy.ts";
import { within } from "../treasury/treasury.ts";
import type { AccountCode } from "./chart.ts";
import { type Ctx, type Db, pair, transaction, writeEntry } from "./ledger.ts";
import type { Link } from "./match.ts";
import type { IsoDate } from "./statement.ts";

const CLEARING: AccountCode = "1100";
// Customers in the United States only, owner decision O-5 (docs/spec/01-charter.md).
export const CHECKOUT_COUNTRIES: readonly string[] = ["US"];
// The text a processor's payout carries in the bank's description.
export const PAYOUT_REFERENCE = "STRIPE";
const DISPUTE_FEE_CENTS = PARSED.disputes?.fee_cents ?? 0;

// What the offer registry (G-49, packages/control/compliance/offers.ts) says about a sale: the refund window of the
// offer the sale names, and when it was delivered, if later than payment.
export type OfferTerms = { refund_window_days: number; delivered_at: string | null };
export type OfferOf = (sale: { business: BusinessId; offer: string | null; order: string | null }) => OfferTerms | Promise<OfferTerms>;

type Row = { connector: string; id: string; business: BusinessId; type: string; charge: string | null; payout: string | null; amount_cents: string; country: string | null; order_ref: string | null; offer: string | null; occurred_at: Date; items: Item[] | null };

// The entity's policy in force. `disputeDays` is the processor connector manifest's disputes.window_days, which the
// caller passes from the connector it runs (the rehearsal's fake keeps 7).
async function policyOf(db: Db, entity: string, disputeDays: number | undefined): Promise<Policy> {
	const r = await db.query("select id, document from policy_version where entity = $1 order by version desc limit 1", [entity]);
	const p = parsePolicy(r.rows[0]?.document);
	if (!p.ok) throw new Error(`entity ${entity} has no valid policy: ${p.errors.join("; ")}`);
	if (disputeDays === undefined) return p.value;
	// G-14: no holdback opens under a policy that would release a dispute holdback inside the processor's window.
	const short = disputeWindowProblem(p.value.holdbacks.dispute_days, { provider: PARSED.provider, disputes: PARSED.disputes && { ...PARSED.disputes, window_days: disputeDays } });
	if (short) throw new Error(`entity ${entity}'s policy: ${short}`);
	return p.value;
}

const dayOf = (d: Date) => d.toISOString().slice(0, 10) as IsoDate;

// `step` names a holdback a refund re-sized, so its event key differs from the one it replaced.
async function openHoldback(db: Db, ctx: Ctx, connector: string, sale: string, h: { kind: "refund" | "dispute"; amount_cents: number; releases_at: string }, at: Instant, step = "") {
	const obligation = newId("obligation");
	const { outcome } = await within(db, ctx.entity, ctx.role).post({ type: "obligation.opened", id: `${connector}/${sale}/holdback.${h.kind}${step}` as EventKey, obligation: obligation as unknown as ObligationKey, amount: h.amount_cents, at, kind: `holdback.${h.kind}` });
	if (outcome.kind !== "applied") throw new Error(`treasury did not open the ${h.kind} holdback of ${sale}: ${JSON.stringify(outcome)}`);
	await db.query("insert into holdback (obligation, connector, sale, kind, releases_at) values ($1, $2, $3, $4, $5)", [obligation, connector, sale, h.kind, h.releases_at]);
}

// A charge's refund total as the ledger posted it.
async function refundedOf(db: Db, connector: string, charge: string | null): Promise<number> {
	const r = await db.query(
		"select coalesce(max(x.refunded_cents), 0)::bigint as total from processor_posting x join processor_event r on r.connector = x.connector and r.id = x.event where r.connector = $1 and r.charge = $2",
		[connector, charge],
	);
	return Number(r.rows[0]?.total ?? 0);
}

// A sale refunded in full holds no refund holdback but its dispute holdback at once, of the dispute fee alone: a
// refunded payment can still be disputed, and the processor keeps its dispute fee whatever the outcome.
async function feeOnly(sale: { occurred_at: Date; business: BusinessId; offer: string | null; order_ref: string | null }, offerOf: OfferOf, p: Policy) {
	return disputeHoldback(0, sale.occurred_at.toISOString(), (await termsOf(sale, offerOf)).delivered_at, DISPUTE_FEE_CENTS, p);
}

const termsOf = (sale: { business: BusinessId; offer: string | null; order_ref: string | null }, offerOf: OfferOf) => offerOf({ business: sale.business, offer: sale.offer, order: sale.order_ref });

// The refund holdback never holds more than the sale has left to refund, so a refund shrinks it: the open one closes,
// and one for what is left opens with the same release date, or, for a sale refunded in full, the fee alone.
async function shrinkRefundHoldback(db: Db, ctx: Ctx, e: Row, refunded: number, at: Instant, offerOf: OfferOf, p: Policy): Promise<void> {
	const h = (
		await db.query<{ obligation: string; sale: string; sale_cents: string; held: string; releases_at: Date; occurred_at: Date; business: BusinessId; offer: string | null; order_ref: string | null }>(
			`select h.obligation, h.sale, s.amount_cents as sale_cents, o.amount_cents as held, h.releases_at, s.occurred_at, s.business, s.offer, s.order_ref from holdback h
			join obligation o on o.id = h.obligation join processor_event s on s.connector = h.connector and s.id = h.sale
			where h.connector = $1 and s.charge = $2 and h.kind = 'refund' and o.closed_at is null`,
			[e.connector, e.charge],
		)
	).rows[0];
	if (!h) return;
	const left = Math.min(Number(h.held), Number(h.sale_cents) - refunded);
	if (left >= Number(h.held)) return;
	const { outcome } = await within(db, ctx.entity, ctx.role).post({ type: "obligation.cancelled", id: `${h.obligation}/refunded/${e.id}` as EventKey, obligation: h.obligation as unknown as ObligationKey, at });
	if (outcome.kind !== "applied") throw new Error(`treasury did not shrink holdback ${h.obligation}: ${JSON.stringify(outcome)}`);
	if (left > 0) await openHoldback(db, ctx, e.connector, h.sale, { kind: "refund", amount_cents: left, releases_at: h.releases_at.toISOString() }, at, `/${e.id}`);
	else await openHoldback(db, ctx, e.connector, h.sale, await feeOnly(h, offerOf, p), at, `/${e.id}`);
}

// A compliance case naming the event's charge. G-51: a sale billed outside the checkout countries, which compliance
// refunds to the original charge through an ordinary refund request. A dispute, which the Controller answers.
async function openChargeCase(db: Db, ctx: Ctx, e: Row, facts: { reason: string } & Record<string, unknown>): Promise<void> {
	const id = newId("compliance_case");
	await db.query("select append_event($1, 'case.opened', $2, $3, $4, $5::jsonb, $6)", [newId("event"), ctx.entity, e.business, ctx.policyVersion, JSON.stringify({ case: id, ...facts, charge: e.charge }), ctx.role]);
	await db.query("insert into compliance_case (id, business) values ($1, $2)", [id, e.business]);
}

// A dispute (docs/spec/05-treasury.md#receipts-and-holdbacks): the customer's bank may take the disputed amount back,
// and the processor keeps its dispute fee whatever the outcome. Every open holdback of the disputed sale closes, and one
// dispute holdback of the disputed amount plus the fee opens in their place, until dispute_days after the dispute, so
// holdbacks never stack. A dispute of a charge no stored sale names holds under the dispute's own event.
async function holdDispute(db: Db, ctx: Ctx, e: Row, at: Instant, p: Policy): Promise<void> {
	const sale = (await db.query<{ id: string }>("select id from processor_event where connector = $1 and charge = $2 and type = 'charge.succeeded'", [e.connector, e.charge])).rows[0]?.id ?? e.id;
	const open = await db.query<{ obligation: string }>(
		`select h.obligation from holdback h join obligation o on o.id = h.obligation where h.connector = $1 and h.sale = $2 and o.closed_at is null order by h.obligation collate "C"`,
		[e.connector, sale],
	);
	for (const h of open.rows) {
		const { outcome } = await within(db, ctx.entity, ctx.role).post({ type: "obligation.cancelled", id: `${h.obligation}/disputed/${e.id}` as EventKey, obligation: h.obligation as unknown as ObligationKey, at });
		if (outcome.kind !== "applied") throw new Error(`treasury did not close holdback ${h.obligation} for dispute ${e.id}: ${JSON.stringify(outcome)}`);
	}
	await openHoldback(db, ctx, e.connector, sale, { kind: "dispute", amount_cents: Number(e.amount_cents) + DISPUTE_FEE_CENTS, releases_at: daysAfter(at, p.holdbacks.dispute_days) }, at, `/${e.id}`);
}

// One event, once. The second delivery of an event never reaches here (processor_event's key), and a second post of
// it finds its processor_posting row under the chain heads and posts nothing.
async function postOne(db: Db, ctx: Ctx, e: Row, offerOf: OfferOf, p: Policy): Promise<boolean> {
	return transaction(db, async () => {
		await db.query("select lock_chain_heads()");
		if ((await db.query("select from processor_posting where connector = $1 and event = $2", [e.connector, e.id])).rowCount) return false;
		const amount = Number(e.amount_cents);
		const at = e.occurred_at.toISOString() as Instant;
		const memo = (what: string) => `stripe ${what}: ${e.charge ?? e.payout}`;
		const ref = { processor_event: `${e.connector}/${e.id}` };
		let entry: JournalEntryId | null = null;
		let refunded: number | null = null;
		if (e.type === "charge.succeeded") {
			entry = await writeEntry(db, ctx, { effectiveOn: dayOf(e.occurred_at), memo: memo("sale"), legs: pair(CLEARING, "4000", amount, e.business) }, ref);
			const offer = await termsOf(e, offerOf);
			const h = refundHoldback(amount, at, offer.refund_window_days, p);
			const left = Math.min(h.amount_cents, amount - (await refundedOf(db, e.connector, e.charge)));
			if (left > 0) await openHoldback(db, ctx, e.connector, e.id, { ...h, amount_cents: left }, at);
			else await openHoldback(db, ctx, e.connector, e.id, await feeOnly(e, offerOf, p), at);
			if (!e.country || !CHECKOUT_COUNTRIES.includes(e.country)) await openChargeCase(db, ctx, e, { reason: "billing_country_outside_checkout_countries", country: e.country, refund: "original_charge" });
		} else if (e.type === "charge.dispute.created") {
			await openChargeCase(db, ctx, e, { reason: "dispute", dispute: e.id, amount_cents: amount, answered_by: "controller" });
			await holdDispute(db, ctx, e, at, p);
		} else if (e.type === "charge.refunded") {
			// Stripe reports the charge's refund total, so only what it adds over the largest total posted posts.
			const added = amount - (await refundedOf(db, e.connector, e.charge));
			if (added > 0) {
				entry = await writeEntry(db, ctx, { effectiveOn: dayOf(e.occurred_at), memo: memo("refund"), legs: pair("4900", CLEARING, added, e.business) }, ref);
				refunded = amount;
				await shrinkRefundHoldback(db, ctx, e, amount, at, offerOf, p);
			}
		} else {
			const fees = (e.items ?? []).reduce((s, i) => s + (i.type === "other" ? 0 : i.fee_cents), 0);
			if (fees > 0) entry = await writeEntry(db, ctx, { effectiveOn: dayOf(e.occurred_at), memo: memo("payout fees"), legs: pair("5100", CLEARING, fees, e.business) }, ref);
		}
		await db.query("insert into processor_posting (connector, event, entry, refunded_cents) values ($1, $2, $3, $4)", [e.connector, e.id, entry, refunded]);
		return true;
	});
}

// Post every event the executor stored for this entity and control has not posted, oldest first, each in its own
// transaction. A second run posts nothing. `disputeDays` is the processor connector manifest's disputes.window_days,
// which G-14 holds the policy's dispute_days to.
export async function postProcessorEvents(db: Db, ctx: Ctx, offerOf: OfferOf, disputeDays: number): Promise<{ posted: number }> {
	const p = await policyOf(db, ctx.entity, disputeDays);
	const { rows } = await db.query<Row>(
		`select e.* from processor_event e where e.entity = $1
		and not exists (select from processor_posting x where x.connector = e.connector and x.event = e.id)
		order by e.received_at, e.id collate "C"`,
		[ctx.entity],
	);
	let posted = 0;
	for (const e of rows) if (await postOne(db, ctx, e, offerOf, p)) posted++;
	return { posted };
}

// Release every holdback due by `at`, each in its own transaction. A refund holdback's release opens the sale's
// dispute holdback, so the two never stack. A second run releases nothing. Given `disputeDays`, it checks G-14 as
// postProcessorEvents does before it opens any dispute holdback.
export async function releaseHoldbacks(db: Db, ctx: Ctx, at: Instant, offerOf: OfferOf, disputeDays?: number): Promise<{ released: number }> {
	const p = await policyOf(db, ctx.entity, disputeDays);
	const due = await db.query<{ obligation: string; connector: string; sale: string; kind: "refund" | "dispute" }>(
		`select h.obligation, h.connector, h.sale, h.kind from holdback h join obligation o on o.id = h.obligation
		where o.entity = $1 and o.closed_at is null and h.releases_at <= $2 order by h.releases_at, h.obligation collate "C"`,
		[ctx.entity, at],
	);
	let released = 0;
	for (const h of due.rows)
		await transaction(db, async () => {
			await db.query("select lock_chain_heads()");
			const { outcome } = await within(db, ctx.entity, ctx.role).post({ type: "obligation.cancelled", id: `${h.obligation}/released` as EventKey, obligation: h.obligation as unknown as ObligationKey, at });
			if (outcome.kind === "duplicate") return;
			if (outcome.kind !== "applied") throw new Error(`treasury did not release holdback ${h.obligation}: ${JSON.stringify(outcome)}`);
			released++;
			if (h.kind !== "refund") return;
			const s = (await db.query<{ amount_cents: string; occurred_at: Date; business: BusinessId; offer: string | null; order_ref: string | null; charge: string }>("select amount_cents, occurred_at, business, offer, order_ref, charge from processor_event where connector = $1 and id = $2", [h.connector, h.sale])).rows[0];
			if (!s) throw new Error(`holdback ${h.obligation} names no sale`);
			// The dispute holdback covers what the sale has left after its refunds.
			const left = Number(s.amount_cents) - (await refundedOf(db, h.connector, s.charge));
			const delivered = (await termsOf(s, offerOf)).delivered_at;
			if (left > 0) await openHoldback(db, ctx, h.connector, h.sale, disputeHoldback(left, s.occurred_at.toISOString(), delivered, DISPUTE_FEE_CENTS, p), at);
		});
	return { released };
}

// The sales chain's records for each payout no bank line has taken: order, gross receipt, fees and refunds, payout.
// A payout's chain is complete when every sale it paid out was posted with its order, every refund it carried was
// posted (the charge's posted refund total covers its refunds in this payout and every earlier one), it carries
// nothing but sales and refunds, and its amount is its sales less their fees and its refunds. An incomplete payout
// offers no chain, so its bank line goes to suspense for the Controller.
export async function payoutLinks(db: Db, entity: string): Promise<Link[]> {
	const { rows } = await db.query<{ payout: string; connector: string; business: BusinessId; amount_cents: string; arrival_on: IsoDate; items: Item[]; sales: string[] }>(
		`select e.payout, e.connector, e.business, e.amount_cents, to_char(e.arrival_on, 'YYYY-MM-DD') as arrival_on, e.items,
			array(select s.charge from processor_event s join processor_posting x on x.connector = s.connector and x.event = s.id
				where s.connector = e.connector and s.type = 'charge.succeeded' and s.order_ref is not null) as sales
		from processor_event e
		where e.entity = $1 and e.payout is not null
		and exists (select from processor_posting x where x.connector = e.connector and x.event = e.id)
		and not exists (select from statement_line l where l.entity = $1 and l.payout = e.payout)`,
		[entity],
	);
	const posted = new Map(
		(
			await db.query<{ connector: string; charge: string; total: string }>(
				`select r.connector, r.charge, max(x.refunded_cents) as total from processor_posting x
				join processor_event r on r.connector = x.connector and r.id = x.event where r.entity = $1 and r.type = 'charge.refunded' group by 1, 2`,
				[entity],
			)
		).rows.map((r) => [`${r.connector}/${r.charge}`, Number(r.total)]),
	);
	const refundsPosted = new Set<string>();
	const paidOut = new Map<string, number>();
	const payouts = await db.query<{ connector: string; payout: string; items: Item[] }>(`select connector, payout, items from processor_event where entity = $1 and payout is not null order by arrival_on, payout collate "C"`, [entity]);
	for (const p of payouts.rows) {
		let ok = true;
		for (const i of p.items.filter((x) => x.type === "refund")) {
			const k = `${p.connector}/${i.charge}`;
			const total = (paidOut.get(k) ?? 0) + i.amount_cents;
			paidOut.set(k, total);
			if (total > (posted.get(k) ?? 0)) ok = false;
		}
		if (ok) refundsPosted.add(`${p.connector}/${p.payout}`);
	}
	const record = { account: null, on: null, reference: null };
	return rows.flatMap((r): Link[] => {
		const items = r.items;
		const sales = items.filter((i) => i.type === "sale");
		const gross = sales.reduce((s, i) => s + i.amount_cents, 0);
		const net = gross - items.reduce((s, i) => s + i.fee_cents + (i.type === "refund" ? i.amount_cents : 0), 0);
		const amount = Number(r.amount_cents);
		const sold = new Set(r.sales);
		const complete = items.every((i) => i.type !== "other") && sales.every((i) => sold.has(i.source)) && refundsPosted.has(`${r.connector}/${r.payout}`) && net === amount;
		const k = (step: string) => `${r.payout}/${step}`;
		const c = (n: number) => n as Cents;
		return [
			{ ...record, step: "payout", key: r.payout, amount: c(amount), prev: complete ? k("fees_and_refunds") : null, business: r.business, on: r.arrival_on, reference: PAYOUT_REFERENCE },
			{ ...record, step: "fees_and_refunds", key: k("fees_and_refunds"), amount: c(net), prev: k("gross_receipt"), business: r.business },
			{ ...record, step: "gross_receipt", key: k("gross_receipt"), amount: c(gross), prev: k("order"), business: r.business },
			{ ...record, step: "order", key: k("order"), amount: c(gross), prev: null, business: r.business },
		];
	});
}
