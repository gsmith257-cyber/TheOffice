// G-17, the card backstop (docs/spec/05-treasury.md#payment-rails). The card's issuer-side monthly limit, which the
// owner sets, stays at or below the sum of the tools, research and pilot envelopes. The owner enters the limit as they
// clear the exception that asks for it, which records it as a card.limit_recorded event naming that exception
// (authority's clearException). Each treasury review compares the latest record with the envelopes and, while it is
// higher, or while a vendor holds the owner's payment method and no limit was ever recorded, keeps one exception open.
import type pg from "pg";
import { type LegalEntityId, newId, type OwnerExceptionId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";

export const BACKSTOP = ["tools", "research", "pilot"] as const;
const WEEK_MS = 7 * 86_400_000;
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// The loop's own event append, under the entity's current policy version.
type Append = (c: pg.ClientBase, type: string, business: string | null, payload: object) => Promise<void>;

// The comparison a treasury review runs. Returns the exception it opened, or null when none is needed or one is open.
export async function cardBackstop(c: pg.ClientBase, entity: LegalEntityId, at: Instant, append: Append): Promise<OwnerExceptionId | null> {
	const limit = (await c.query("select (payload ->> 'limit_cents')::bigint as cents from event where entity = $1 and type = 'card.limit_recorded' order by seq desc limit 1", [entity])).rows[0]?.cents;
	if (limit === undefined && !(await c.query("select from payment_details where entity = $1 limit 1", [entity])).rowCount) return null;
	const envelopes = Number((await c.query("select coalesce(sum(remaining_cents), 0) as cents from envelope where entity = $1 and category = any($2)", [entity, BACKSTOP])).rows[0].cents);
	if (limit !== undefined && Number(limit) <= envelopes) return null;
	const open = await c.query(
		`select from owner_exception x join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id
		where x.cleared_at is null and e.entity = $1 and e.payload ? 'card_backstop_cents'`,
		[entity],
	);
	if (open.rowCount) return null;
	const ox = newId("owner_exception") as OwnerExceptionId;
	const most = `at most ${dollars(envelopes)}, the ${BACKSTOP.join(", ")} envelopes`;
	const act = limit === undefined ? `set the card's monthly limit at its issuer to ${most}, and enter it here` : `lower the card's monthly limit at its issuer from ${dollars(Number(limit))} to ${most}, and enter it here`;
	await c.query("insert into owner_exception (id, business, deadline, act) values ($1, null, $2, $3)", [ox, new Date(Date.parse(at) + WEEK_MS).toISOString(), act]);
	await append(c, "owner.exception_opened", null, { owner_exception: ox, act, card_backstop_cents: envelopes });
	return ox;
}
