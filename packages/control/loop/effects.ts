// What an approved internal request does (docs/spec/03-domain-model.md#dispatch-of-approved-actions: "an internal kind
// gets no capability: its decision is its effect"). Each registers with authority's onDecision, so the effect lands in
// the decision's own transaction, and a refused effect refuses the decision. Staffing's and a contact change's register
// themselves, in their own modules.
import type { PolicyVersionId } from "../../core/ids.ts";
import type { Authority, DecisionMade, Refusal } from "../authority/authority.ts";
import { correctEntry, type Ctx, Refused } from "../ledger/ledger.ts";
import type { Joinable } from "../tools/joined.ts";
import { releaseByCeo } from "../ventures/tranche.ts";
import type { ventures } from "../ventures/ventures.ts";

export function decisionEffects(cfg: { joined: Joinable; authority: Pick<Authority, "onDecision" | "applyPaymentDetails">; ventures: Pick<ReturnType<typeof ventures>, "windDown"> }): void {
	const { authority, joined } = cfg;
	const nothing = { ok: true as const, value: {} };
	const approved = (d: Pick<DecisionMade, "state">) => d.state === "approved";

	authority.onDecision("vendor.update_payment_details", async (c, d) => {
		if (!approved(d)) return nothing;
		const r = await authority.applyPaymentDetails({ request: d.request }, c);
		return r.ok ? { ok: true, value: { usable_from: r.value } } : r;
	});

	// The preparer's correction posts as the preparer's, with the decision as its review. The ledger refuses some of it by
	// a constraint or trigger, such as a second reversal of one entry or a date in a closed month.
	authority.onDecision("ledger.correction", async (c, d) => {
		if (!approved(d)) return nothing;
		const q = (await c.query("select requester, (select id from policy_version where entity = $2 order by version desc limit 1) as policy from action_request where id = $1", [d.request, d.action.entity])).rows[0];
		const ctx: Ctx = { entity: d.action.entity, policyVersion: q.policy as PolicyVersionId, role: q.requester };
		return joined.within(c, async () => {
			const db = await joined.pool.connect();
			try {
				return { ok: true as const, value: { ...(await correctEntry(db, ctx, d.action.entry, d.action.replacement as never, d.decision)) } };
			} catch (e) {
				if (e instanceof Refused || /^(23|55)/.test(String((e as { code?: unknown }).code))) return { ok: false as const, reason: "correction_refused" as const };
				throw e;
			} finally {
				db.release();
			}
		});
	});

	authority.onDecision("venture.wind_down", async (c, d) => {
		if (!approved(d)) return nothing;
		const r = await joined.within(c, () => cfg.ventures.windDown({ entity: d.action.entity, business: d.action.business, by: d.approver, request: d.request, at: d.at }));
		return r.ok ? { ok: true, value: { from: r.from, to: r.to } } : { ok: false, reason: r.reason as Refusal };
	});

	authority.onDecision("venture.release_tranche", async (c, d) =>
		approved(d) ? releaseByCeo(c, { entity: d.action.entity, business: d.action.business, amount: d.action.amount_cents, by: d.approver, at: d.at }) : nothing,
	);
}
