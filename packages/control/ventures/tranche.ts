// The next tranche of an operating venture (docs/spec/10-research-and-ventures.md#the-next-tranche): the CEO's, up to
// the pilot envelope, or the owner's, who approves a proposal of more owner cash (G-18). Both raise the venture's one
// tranche ceiling by the commitment of an option of a capital memo, once per option.
import type pg from "pg";
import { type BusinessId, type ForecastId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { CeilingKey, EventKey, Instant } from "../../core/treasury/keys.ts";
import { derive } from "../../core/treasury/treasury.ts";
import { capitalOption } from "../research/capital.ts";
import { unproven } from "../research/market-test.ts";
import { stateOn, within } from "../treasury/treasury.ts";

export type TrancheRefusal = "not_current" | "test_not_passed" | "no_memo_option" | "not_the_commitment" | "tranche_over_pilot" | "tranche_released" | "ceiling_refused";
type Raised = { ok: true; value: { ceiling: string; limit_cents: number } } | { ok: false; reason: TrancheRefusal };
type Release = { entity: LegalEntityId; business: BusinessId; amount: number; by: RoleId; at: Instant };

const spent = (forecast: string) => `${forecast}/tranche` as EventKey;
// Whether an option of a capital memo was already released.
export const released = async (c: pg.ClientBase, entity: LegalEntityId, forecast: string): Promise<boolean> =>
	((await c.query("select from treasury_key where entity = $1 and id = $2", [entity, spent(forecast)])).rowCount ?? 0) > 0;

// The release itself, in the caller's transaction. Its event is keyed by the memo option, so an option pays out once,
// whoever releases it. A venture whose market test has not passed gets no more (L164). `cap` bounds what the venture may still spend after it, from the treasury's state.
export async function releaseTranche(c: pg.ClientBase, x: Release & { forecast: ForecastId; cap?: "pilot" }): Promise<Raised> {
	await c.query("select lock_chain_heads()");
	const state = (await c.query("select state from business where id = $1 and entity = $2 for update", [x.business, x.entity])).rows[0]?.state;
	if (state !== "operating") return { ok: false, reason: "not_current" };
	if (await unproven(c, x.business)) return { ok: false, reason: "test_not_passed" };
	const now = (await c.query("select id, limit_cents::float8 as limit, used_cents::float8 as used from ceiling where business = $1 and kind = 'tranche' order by id limit 1", [x.business])).rows[0] ?? { id: newId("ceiling"), limit: 0, used: 0 };
	if (x.cap) {
		const { state: money, policy } = await stateOn(c, x.entity, x.at);
		if (Math.max(0, now.limit - now.used) + x.amount > derive(money, policy).envelopes[x.cap]) return { ok: false, reason: "tranche_over_pilot" };
	}
	const limit = now.limit + x.amount;
	const set = await within(c, x.entity, x.by).post({ type: "ceiling.set", id: spent(x.forecast), ceiling: now.id as CeilingKey, limit, at: x.at, links: { business: x.business, kind: "tranche" } });
	if (set.outcome.kind === "duplicate") return { ok: false, reason: "tranche_released" };
	return set.outcome.kind === "applied" ? { ok: true, value: { ceiling: now.id, limit_cents: limit } } : { ok: false, reason: "ceiling_refused" };
}

// The CEO's release: the latest capital memo must hold the venture as an option at exactly this amount, and what the
// venture may then spend stays within the pilot envelope (docs/spec/05-treasury.md#ceilings).
export async function releaseByCeo(c: pg.ClientBase, x: Release): Promise<Raised> {
	await c.query("select lock_chain_heads()");
	const option = await capitalOption(c, x.entity, x.business);
	if (!option) return { ok: false, reason: "no_memo_option" };
	if (option.commitment_cents !== x.amount) return { ok: false, reason: "not_the_commitment" };
	return releaseTranche(c, { ...x, forecast: option.forecast, cap: "pilot" });
}
