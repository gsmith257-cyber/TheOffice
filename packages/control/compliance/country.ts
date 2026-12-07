// G-51: a sale billed outside the checkout countries is refunded, and the case PR-10 opened for it is decided by its
// playbook (playbooks/cases.json, case.billing_country). Compliance submits the refund itself, for what the charge has
// left, through the ordinary approval path: the routed approver decides it as any refund, so no person files it and
// no one skips approval. A refund the authority refuses leaves the case open for the next run.
import type pg from "pg";
import type { Authority } from "../authority/authority.ts";
import type { ActionRequestId, BusinessId, TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Ctx, decideCase, tx } from "./cases.ts";
import { loadPlaybooks } from "./playbook.ts";

const PLAYBOOK = loadPlaybooks().cases.find((p) => p.trigger === "billing_country_outside_checkout_countries");
if (!PLAYBOOK) throw new Error("playbooks/cases.json has no playbook for billing_country_outside_checkout_countries");
const pb = PLAYBOOK;

export type CountryRun = { submitted: { case: string; request: ActionRequestId; amount_cents: number }[]; decided: string[]; refused: { case: string; reason: string }[] };

// What a charge has left to refund, counted as the authority counts it (resolveRefund): the refunds Stripe reported,
// or, if more, the refund requests still open or done.
const LEFT = `select s.amount_cents - greatest(
		coalesce((select max(r.amount_cents) from processor_event r where r.connector = s.connector and r.charge = s.charge and r.type = 'charge.refunded'), 0),
		coalesce((select sum((q.action ->> 'amount_cents')::bigint) from action_request q where q.action ->> 'kind' = 'refund' and q.action ->> 'original_charge' = s.charge
			and q.state in ('pending_approval', 'approved', 'ready', 'executing', 'succeeded', 'ambiguous')), 0)) as left
	from processor_event s where s.entity = $1 and s.business = $2 and s.charge = $3 and s.type = 'charge.succeeded'`;

export async function refundCountryCases(pool: pg.Pool, ctx: Ctx, a: Authority, o: { task: (business: BusinessId) => TaskId; at: Instant; expires_at: Instant }): Promise<CountryRun> {
	const run: CountryRun = { submitted: [], decided: [], refused: [] };
	const open = await pool.query<{ id: string; business: BusinessId; charge: string }>(
		`select c.id, c.business, e.payload ->> 'charge' as charge from compliance_case c join event e on e.type = 'case.opened' and e.payload ->> 'case' = c.id
		where e.entity = $1 and c.state = 'open' and e.payload ->> 'reason' = $2 order by c.id collate "C"`,
		[ctx.entity, pb.trigger],
	);
	const review_on = new Date(Date.parse(o.at) + pb.review_days * 86_400_000).toISOString().slice(0, 10);
	for (const k of open.rows) {
		const left = Number((await pool.query(LEFT, [ctx.entity, k.business, k.charge])).rows[0]?.left ?? 0);
		let refund: { request: ActionRequestId; amount_cents: number } | null = null;
		if (left > 0) {
			const r = await a.submit({ requester: ctx.role, task: o.task(k.business), draft: { kind: "refund", entity: ctx.entity, business: k.business, charge: k.charge, amount_cents: left, expires_at: o.expires_at }, at: o.at });
			if (!r.ok) {
				run.refused.push({ case: k.id, reason: r.reason });
				continue;
			}
			refund = { request: r.value.request, amount_cents: left };
			run.submitted.push({ case: k.id, ...refund });
		}
		const conditions = [refund ? `refund ${refund.request} returns ${refund.amount_cents} cents to ${k.charge}` : `${k.charge} has nothing left to refund`];
		await tx(pool, (c) => decideCase(c, ctx, k.id, { outcome: pb.outcome, playbook: `${pb.id}@${pb.version}`, conditions, review_on, refund }, o.at));
		run.decided.push(k.id);
	}
	return run;
}
