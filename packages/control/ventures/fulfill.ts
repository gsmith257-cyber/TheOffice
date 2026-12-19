// Fulfillment of a paid digital order (lead decision L66, G-43). A customer who paid for a digital offer gets nothing
// until the venture mails it to them, so control opens the venture's GM one venture.fulfill_order task for each
// recorded sale of a digital offer, without waiting for the daily posting (L69): a charge.succeeded the executor stored
// at one of the business's own processor connectors, which it stores only once the webhook's signature or Stripe's own
// events list verifies it, naming its customer, its order and a registered offer of kind digital, and with no refund at
// the processor and no executed refund of its charge, since the processor's refund event can arrive after the venture's
// own refund executed. The task's run requests the transactional mail.send to that customer naming the order, the routed
// approver decides it, and control's dispatch sends it, which is the fulfillment launch test's evidence. A physical or
// service offer, a sale that names no offer, and a refunded sale open nothing. The query is the record of what is due,
// keyed by the order, so a second call opens nothing, and one session lock makes concurrent calls take turns.
import type pg from "pg";
import type { BusinessId, LegalEntityId, RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { taskControl } from "../tasks/tasks.ts";

export const FULFILL_TASK = "venture.fulfill_order";
const DAY_MS = 86_400_000;

const DUE = `select distinct on (p.business, p.order_ref) p.business, g.id as owner, p.customer, p.order_ref
	from processor_event p
	join connector c on c.id = p.connector and c.business = p.business
	join business b on b.id = p.business
	join offer o on o.business = p.business and o.digest = p.offer
	cross join lateral (select r.id from role r where r.business = p.business and r.name = 'gm' order by r.id limit 1) g
	where p.entity = $1 and b.entity = $1 and p.type = 'charge.succeeded' and o.kind = 'digital'
	and p.customer is not null and p.order_ref is not null
	and not exists (select from processor_event x where x.connector = p.connector and x.charge = p.charge and x.type = 'charge.refunded')
	and not exists (select from event r join action_request q on q.id = r.payload ->> 'action_request' where r.entity = $1 and r.type = 'action.executed'
		and q.action ->> 'kind' = 'refund' and q.action ->> 'business' = p.business and q.action ->> 'charge' = p.charge)
	and not exists (select from task t join task_type y on y.id = t.task_type where y.name = '${FULFILL_TASK}' and t.business = p.business and t.input ->> 'order' = p.order_ref)
	order by p.business, p.order_ref, p.occurred_at`;

// Opens each due task, due a day after it opens, and answers how many it opened.
export async function openFulfillment(pool: pg.Pool, tasks: Pick<ReturnType<typeof taskControl>, "open">, entity: LegalEntityId, at: Instant): Promise<{ opened: number }> {
	const c = await pool.connect();
	let n = 0;
	try {
		await c.query("select pg_advisory_lock(hashtext('theoffice fulfillment'))");
		try {
			for (const r of (await c.query<{ business: BusinessId; owner: RoleId; customer: string; order_ref: string }>(DUE, [entity])).rows) {
				const opened = await tasks.open({ type: FULFILL_TASK, entity, business: r.business, owner: r.owner, creator: null, input: { business: r.business, customer: r.customer, order: r.order_ref }, deadline: new Date(Date.parse(at) + DAY_MS).toISOString() as Instant });
				if (opened.ok) n++;
			}
		} finally {
			await c.query("select pg_advisory_unlock(hashtext('theoffice fulfillment'))");
		}
	} finally {
		c.release();
	}
	return { opened: n };
}
