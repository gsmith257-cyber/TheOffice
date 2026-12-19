// The close records' sources (gate G-43, docs/spec/03-domain-model.md#venture-lifecycle), and G-18's paying customers.
// Each reads its record in the guard's own transaction, which holds the venture's row, so a close judges one state of
// the records. Each answers a count, never null: null would refuse the move as `record_missing`.
import type pg from "pg";
import type { BusinessId } from "../../core/ids.ts";
import { LAUNCH_AREAS } from "../tools/launch.ts";
import type { VentureSources } from "./ventures.ts";

// A hosted checkout can take a payment until Stripe expires its session: at most 24 hours after Stripe creates it, the
// default the processor adapter keeps (it sets no expires_at). The executor commits the call's provider.called row
// before it sends, and Stripe may create the session up to the processor manifest's landing bound later
// (retry.max_landing_seconds, 120). Both times are the database's clock.
export const CHECKOUT_LIVE_SECONDS = 24 * 3600 + 120;

const count = async (c: pg.ClientBase, sql: string, params: unknown[]) => Number((await c.query(sql, params)).rows[0].n);

// The task type whose mail.send is a wind-down notice (G-43's notice receipt).
export const NOTICE_TASK = "gm.wind_down_notice";
// The task type whose mail.send confirms a pending contact change (L65), which no launch gate stops: no campaign.
export const CONFIRMATION_TASK = "compliance.contact_confirmation";
// A mail.send that may still leave: approved and not yet sent.
const SENDABLE = "('approved', 'ready', 'executing')";

// The pool is the frozen interface's (lane C's startControl takes CloseSources from it). Every source reads through the
// guard's transaction instead.
export function closeSources(_db: pg.Pool): VentureSources {
	return {
		// The areas with no launch_test row, of the four spec 03's launched row names (tools/launch.ts). control writes one
		// per area when the GM's launch.tests record names an event that shows it.
		launchUntested: async (c, business: BusinessId) => LAUNCH_AREAS.length - (await count(c, "select count(*) as n from launch_test where business = $1", [business])),
		// Hosted checkout sessions of the business that may still take a payment: each call's provider.called row flagged
		// as a checkout, younger than a session can live.
		liveCheckouts: (c, business: BusinessId) =>
			count(c, "select count(*) as n from event where type = 'provider.called' and business = $1 and payload -> 'checkout' = 'true'::jsonb and at > now() - make_interval(secs => $2)", [business, CHECKOUT_LIVE_SECONDS]),
		// Acquisition that may still reach someone new. The company acquires only by mail today (no ads connector exists):
		// a new message (a mail.send that answers no thread) approved and unsent, other than a wind-down notice, a contact
		// change's confirmation (L68) or a transactional message, which names the sale it is about (L41), and each standing
		// authorization still live that lets mail.send reach someone without asking.
		liveCampaigns: async (c, business: BusinessId) =>
			(await count(
				c,
				`select count(*) as n from action_request q join task k on k.id = q.task join task_type tt on tt.id = k.task_type where k.business = $1 and q.action ->> 'kind' = 'mail.send'
				and q.state in ${SENDABLE} and q.action -> 'thread' = 'null'::jsonb and not (q.action ? 'sale') and (q.action ->> 'expires_at')::timestamptz > now() and tt.name <> $3 and tt.name <> $2`,
				[business, NOTICE_TASK, CONFIRMATION_TASK],
			)) + (await count(c, "select count(*) as n from standing_authorization where business = $1 and kind = 'mail.send' and expires_at > now()", [business])),
		// The business's subscriptions that still renew, `active` or `renewal_due`, in PR-12g's register. A cancelled one
		// runs to its term's end with its renewal cancelled, which is what commercially_closed asks.
		liveSubscriptions: (c, business: BusinessId) => count(c, "select count(*) as n from subscription where business = $1 and state in ('active', 'renewal_due')", [business]),
		// Customers with a confirmed contact and no notice receipt: no mail.send to them that succeeded from a
		// gm.wind_down_notice task of the business. Only the move to winding_down opens that task, and no move leaves
		// winding_down but the close, so every such send is a notice of this wind-down.
		customersWithoutNotice: (c, business: BusinessId) =>
			count(
				c,
				`select count(distinct x.customer) as n from customer_contact x where x.business = $1 and x.state = 'confirmed'
				and not exists (select from action_request q join task k on k.id = q.task join task_type tt on tt.id = k.task_type
					where k.business = $1 and tt.name = $2 and q.state = 'succeeded' and q.action -> 'to' ->> 'customer' = x.customer)`,
				[business, NOTICE_TASK],
			),
		// G-18's paying customers: the distinct payers of the business's sales that are neither refunded in full nor
		// disputed. A payer is a keyed hash of the billing email (packages/connectors/processor/webhook.ts), so one
		// person counts once however often they pay. A sale stored with no payer counts nobody, which can only refuse.
		payingCustomers: (c, business: BusinessId) =>
			count(
				c,
				`select count(distinct s.payer) as n from processor_event s where s.business = $1 and s.type = 'charge.succeeded' and s.payer is not null
				and not exists (select from processor_event r where r.connector = s.connector and r.charge = s.charge and r.type = 'charge.dispute.created')
				and s.amount_cents > coalesce((select max(r.amount_cents) from processor_event r where r.connector = s.connector and r.charge = s.charge and r.type = 'charge.refunded'), 0)`,
				[business],
			),
	};
}
