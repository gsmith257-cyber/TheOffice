// G-17, the card backstop (docs/spec/05-treasury.md#payment-rails). The card's issuer-side monthly limit, which the
// owner sets, stays at or below the sum of the tools, research and pilot envelopes. The limit is recorded when the
// owner exception under which the owner set it closes, as a card.limit_recorded event naming that exception. Each
// treasury review compares the latest record with the envelopes and, while it is higher, keeps one owner exception
// open that asks the owner to lower it.
import type pg from "pg";
import { type LegalEntityId, newId, type OwnerExceptionId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";

export const BACKSTOP = ["tools", "research", "pilot"] as const;
const WEEK_MS = 7 * 86_400_000;
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

async function append(c: pg.ClientBase, entity: LegalEntityId, type: string, payload: object): Promise<void> {
	const policy = (await c.query("select id from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.id;
	await c.query("select append_event($1, $2, $3, null, $4, $5)", [newId("event"), type, entity, policy, payload]);
}

// Records the limit the owner set, once the exception it was set under has closed.
export async function recordCardLimit(c: pg.ClientBase, entity: LegalEntityId, r: { exception: OwnerExceptionId; limit_cents: number }): Promise<{ ok: true } | { ok: false; reason: "invalid_limit" | "exception_open" }> {
	if (!Number.isSafeInteger(r.limit_cents) || r.limit_cents < 0) return { ok: false, reason: "invalid_limit" };
	const x = await c.query(
		`select from owner_exception x join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id
		where x.id = $1 and x.cleared_at is not null and e.entity = $2`,
		[r.exception, entity],
	);
	if (!x.rowCount) return { ok: false, reason: "exception_open" };
	await append(c, entity, "card.limit_recorded", { owner_exception: r.exception, limit_cents: r.limit_cents });
	return { ok: true };
}

// The comparison a treasury review runs: an owner exception to lower the card limit when the latest recorded limit is
// above the backstop envelopes and none is open yet. Returns the exception it opened, or null.
export async function cardBackstop(c: pg.ClientBase, entity: LegalEntityId, at: Instant): Promise<OwnerExceptionId | null> {
	const limit = (await c.query("select (payload ->> 'limit_cents')::bigint as cents from event where entity = $1 and type = 'card.limit_recorded' order by seq desc limit 1", [entity])).rows[0]?.cents;
	if (limit === undefined) return null;
	const envelopes = Number((await c.query("select coalesce(sum(remaining_cents), 0) as cents from envelope where entity = $1 and category = any($2)", [entity, BACKSTOP])).rows[0].cents);
	if (Number(limit) <= envelopes) return null;
	const open = await c.query(
		`select from owner_exception x join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id
		where x.cleared_at is null and e.entity = $1 and e.payload ? 'card_backstop_cents'`,
		[entity],
	);
	if (open.rowCount) return null;
	const ox = newId("owner_exception") as OwnerExceptionId;
	const act = `lower the card's monthly limit from ${dollars(Number(limit))} to at most ${dollars(envelopes)}, the ${BACKSTOP.join(", ")} envelopes, and record it`;
	await c.query("insert into owner_exception (id, business, deadline, act) values ($1, null, $2, $3)", [ox, new Date(Date.parse(at) + WEEK_MS).toISOString(), act]);
	await append(c, entity, "owner.exception_opened", { owner_exception: ox, act, card_backstop_cents: envelopes });
	return ox;
}
