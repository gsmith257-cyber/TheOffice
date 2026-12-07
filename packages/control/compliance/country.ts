// G-51: a sale billed outside the checkout countries is refunded, and the case PR-10 opened for it is decided by its
// playbook (playbooks/cases.json, case.billing_country). Compliance submits the refund itself, for what the charge has
// left, through the ordinary approval path: the routed approver decides it as any refund, so no person files it and
// no one skips approval. A refund the authority refuses leaves the case open for the next run. The authority checks
// what is left again when it records the refund, so two runs at once submit one refund, and a case another run
// decided meanwhile is left as that run decided it.
import type pg from "pg";
import { type Authority, refundLeft } from "../authority/authority.ts";
import type { ActionRequestId, BusinessId, TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { caseState, type Ctx, dayAfter, decideCase, tx } from "./cases.ts";
import { type CasePlaybook, loadPlaybooks, ref } from "./playbook.ts";

const TRIGGER = "billing_country_outside_checkout_countries";
const pb: CasePlaybook =
	loadPlaybooks().cases.find((p) => p.trigger === TRIGGER) ??
	(() => {
		throw new Error(`playbooks/cases.json has no playbook for ${TRIGGER}`);
	})();

export type CountryRun = { submitted: { case: string; request: ActionRequestId; amount_cents: number }[]; decided: string[]; refused: { case: string; reason: string }[] };

export async function refundCountryCases(pool: pg.Pool, ctx: Ctx, a: Authority, o: { task: (business: BusinessId) => TaskId; at: Instant; expires_at: Instant }): Promise<CountryRun> {
	const run: CountryRun = { submitted: [], decided: [], refused: [] };
	const open = await pool.query<{ id: string; business: BusinessId; charge: string }>(
		`select c.id, c.business, e.payload ->> 'charge' as charge from compliance_case c join event e on e.type = 'case.opened' and e.payload ->> 'case' = c.id
		where e.entity = $1 and c.state = 'open' and e.payload ->> 'reason' = $2 order by c.id collate "C"`,
		[ctx.entity, pb.trigger],
	);
	const review_on = dayAfter(o.at, pb.review_days);
	for (const k of open.rows) {
		const left = (await refundLeft(pool, ctx.entity, k.business, k.charge)) ?? 0;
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
		// The transaction holds the chain heads, so no other run decides the case between the check and the decision.
		const decided = await tx(pool, async (c) => {
			if ((await caseState(c, k.id)) !== "open") return false;
			await decideCase(c, ctx, k.id, { outcome: pb.outcome, playbooks: [ref(pb)], conditions, review_on, refund }, o.at);
			return true;
		});
		if (decided) run.decided.push(k.id);
	}
	return run;
}
