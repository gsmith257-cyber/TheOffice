// What only the owner can do once it is approved (L163). No connector buys from a vendor or changes the company's card, so
// each such request, once treasury holds its money, becomes an item on the owner's Weekly batch that names the page it is
// done on. A kind leaves BY_HAND when a connector carries it out
// (docs/spec/03-domain-model.md#dispatch-of-approved-actions).
import type pg from "pg";
import type { Action, ActionOf } from "../../core/authority/action.ts";
import type { ActionKind } from "../../core/authority/kinds.ts";
import { type ActionRequestId, type BusinessId, newId, type OwnerExceptionId, type SubscriptionId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";

type Append = (type: string, payload: object) => Promise<unknown>;
type Purchase = ActionOf<"purchase">;
export const HAND_DAYS = 7;
const DAY_MS = 86_400_000;
const CARDS = "https://app.mercury.com/";
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
// The vendor's own site, from the registry only the owner writes, never from a draft.
const siteOf = (domain: string) => `https://${domain}/`;

// What a purchase costs, as its request's terms say it.
export function priceOf({ terms: t, amount_cents }: { terms: Purchase["terms"]; amount_cents: number }): string {
	const parts = [t.fees_cents && `${dollars(t.fees_cents)} fees`, t.tax_cents && `${dollars(t.tax_cents)} tax`, t.usage_cap_cents && `up to ${dollars(t.usage_cap_cents)} of use`].filter(Boolean).join(", ");
	if (t.period === "once") return `${dollars(amount_cents)} once${parts ? `, with ${parts}` : ""}`;
	const months = t.min_term_months;
	return `${dollars(t.unit_cents)} a month${months > 1 ? ` for at least ${months} months` : ""}${parts ? `, plus ${parts}` : ""}`;
}

type HandKind = "purchase" | "card.create" | "card.raise_limit" | "card.unfreeze";
const BY_HAND: { [K in HandKind]: (a: ActionOf<K>) => { act: string; page: string } } = {
	purchase: (a) => ({ act: `Buy from ${a.merchant}: ${priceOf(a)}. Pay with ${a.payment_details}`, page: siteOf(a.checkout_domain) }),
	"card.create": (a) => ({ act: `Create a company card at Mercury with a monthly limit of ${dollars(a.monthly_limit_cents)}`, page: CARDS }),
	"card.raise_limit": (a) => ({ act: `Set the monthly limit of the card ${a.card} at Mercury to ${dollars(a.monthly_limit_cents)}`, page: CARDS }),
	"card.unfreeze": (a) => ({ act: `Unfreeze the card ${a.card} at Mercury`, page: CARDS }),
};
export const byHand = (kind: ActionKind): kind is HandKind => Object.hasOwn(BY_HAND, kind);

export type HandStep = { id: OwnerExceptionId; deadline: Date };

// The open item that asks the owner to carry this request out. An item that asked the owner to approve it is another.
export async function openStep(c: pg.ClientBase, request: ActionRequestId): Promise<HandStep | null> {
	const r = await c.query(
		`select o.id, o.deadline from event e join owner_exception o on o.id = e.payload ->> 'owner_exception'
		where e.type = 'owner.exception_opened' and e.payload ? 'by_hand' and e.payload ->> 'by_hand' = $1 and o.cleared_at is null`,
		[request],
	);
	return (r.rows[0] as HandStep | undefined) ?? null;
}

export async function askByHand(c: pg.ClientBase, x: { request: ActionRequestId; action: Action; at: Instant; append: Append }): Promise<OwnerExceptionId> {
	const ox = newId("owner_exception") as OwnerExceptionId;
	const { act, page } = (BY_HAND[x.action.kind as HandKind] as (a: Action) => { act: string; page: string })(x.action);
	const deadline = new Date(Date.parse(x.at) + HAND_DAYS * DAY_MS).toISOString();
	await c.query("insert into owner_exception (id, business, deadline, act, action_request) values ($1, $2, $3, $4, $5)", [ox, x.action.business, deadline, act, x.request]);
	await x.append("owner.exception_opened", { owner_exception: ox, action_request: x.request, act, page, by_hand: x.request });
	return ox;
}

export async function withdrawStep(c: pg.ClientBase, x: { step: HandStep; request: ActionRequestId; at: Instant; append: Append }): Promise<void> {
	await c.query("update owner_exception set cleared_at = $2 where id = $1", [x.step.id, x.at]);
	await x.append("owner.exception_cleared", { owner_exception: x.step.id, withdrawn: true, by_hand: x.request });
}

// The request an owner exception asks the owner to carry out, if it asks for one.
export async function requestOf(c: pg.ClientBase, exception: OwnerExceptionId): Promise<ActionRequestId | null> {
	const r = await c.query("select payload ->> 'by_hand' as request from event where type = 'owner.exception_opened' and payload ? 'by_hand' and payload ->> 'owner_exception' = $1", [exception]);
	return (r.rows[0]?.request as ActionRequestId | undefined) ?? null;
}

// A cancelled subscription goes on charging the card until the vendor hears of it. One the owner bought is the owner's
// to cancel, before its term's end. One nobody bought yet needs nothing, since its purchase then ends unbought. A
// change plan's is cancelled through the provider's API.
export async function askCancel(c: pg.ClientBase, x: { subscription: SubscriptionId; business: BusinessId | null; ends_on: string; at: Instant; append: Append }): Promise<void> {
	const r = await c.query(
		`select q.action from reservation r join action_request q on q.id = r.action_request
		where r.subscription = $1 and r.month = 1 and q.action ->> 'kind' = 'purchase' and q.state = 'succeeded'`,
		[x.subscription],
	);
	const action = r.rows[0]?.action as Purchase | undefined;
	if (!action) return;
	const ox = newId("owner_exception") as OwnerExceptionId;
	const act = `Cancel the subscription at ${action.merchant}, ${priceOf(action)}, on its billing page before ${x.ends_on}, when its next term would start`;
	const deadline = new Date(Math.max(Date.parse(`${x.ends_on}T00:00:00Z`) - DAY_MS, Date.parse(x.at) + DAY_MS)).toISOString();
	await c.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, $3, $4)", [ox, x.business, deadline, act]);
	await x.append("owner.exception_opened", { owner_exception: ox, act, page: siteOf(action.checkout_domain), cancels: x.subscription });
}
