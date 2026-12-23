// What an owner stop of the entity or the portfolio leaves to the owner (docs/spec/07-security.md#the-owner-stop, L162):
// no process holds the right to freeze the card at its issuer or to cut the executor off from Azure. The stop opens one
// owner exception for each, in its own transaction, and the last resume withdraws those still open and asks for the card
// back. Each names the page the step is done on.
import type pg from "pg";
import { type LegalEntityId, newId, type OwnerExceptionId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";

export const STOP_STEPS = {
	card: { page: "https://app.mercury.com/", act: "Freeze the company's card at Mercury: open Cards, open the card and press Freeze. The stop refuses every purchase an agent asks for, but not what a vendor that holds the card charges" },
	access: { page: "https://portal.azure.com/", act: "If someone may have got in, cut the executor off in Azure and replace its providers' keys, as docs/runbooks/owner-stop.md says. If not, there is nothing to do: press Done" },
	card_back: { page: "https://app.mercury.com/", act: "Unfreeze the company's card at Mercury, if you froze it: open Cards, open the card and press Unfreeze. Nothing is stopped any more" },
} as const;
export type StopStep = keyof typeof STOP_STEPS;

type Stop = {
	entity: LegalEntityId;
	at: Instant;
	append: (type: string, payload: object) => Promise<unknown>;
};
const DAY_MS = 86_400_000;

// The steps asked for so far, oldest first, and whether each still waits.
const ASKED = `select o.id, e.payload ->> 'stop_step' as step, o.cleared_at is null as open
	from event e join owner_exception o on o.id = e.payload ->> 'owner_exception'
	where e.entity = $1 and e.type = 'owner.exception_opened' and e.payload ? 'stop_step' order by e.seq`;
const asked = async (c: pg.ClientBase, entity: LegalEntityId) => (await c.query(ASKED, [entity])).rows as { id: OwnerExceptionId; step: StopStep; open: boolean }[];

async function ask(c: pg.ClientBase, x: Stop, step: StopStep): Promise<void> {
	const ox = newId("owner_exception");
	const { act, page } = STOP_STEPS[step];
	await c.query("insert into owner_exception (id, business, deadline, act) values ($1, null, $2, $3)", [ox, new Date(Date.parse(x.at) + DAY_MS).toISOString(), act]);
	await x.append("owner.exception_opened", { owner_exception: ox, act, page, stop_step: step });
}

async function withdraw(c: pg.ClientBase, x: Stop, steps: readonly { id: OwnerExceptionId; step: StopStep }[]): Promise<void> {
	for (const s of steps) {
		await c.query("update owner_exception set cleared_at = $2 where id = $1", [s.id, x.at]);
		await x.append("owner.exception_cleared", { owner_exception: s.id, withdrawn: true, stop_step: s.step });
	}
}

// The stop's steps, each asked once while it waits. The card's is asked when the company has one: a vendor holds its
// payment method, or the owner entered its monthly limit (G-17).
export async function askStopSteps(c: pg.ClientBase, x: Stop): Promise<void> {
	const open = (await asked(c, x.entity)).filter((s) => s.open);
	await withdraw(c, x, open.filter((s) => s.step === "card_back"));
	const card = (await c.query("select from payment_details where entity = $1 union all select from event where entity = $1 and type = 'card.limit_recorded' limit 1", [x.entity])).rowCount;
	for (const step of ["card", "access"] as const) if ((step !== "card" || card) && !open.some((s) => s.step === step)) await ask(c, x, step);
}

// A resume that leaves no stop of the entity or the portfolio in force: the steps still open are withdrawn, and the
// owner who did the card's is asked to undo it. Every stop asks for the card anew, so its last step is this stop's.
export async function settleStopSteps(c: pg.ClientBase, x: Stop): Promise<void> {
	if ((await c.query("select from hold where class = 'stop' and released_at is null and (scope = 'portfolio' or scope = 'entity' and scope_ref = $1) limit 1", [x.entity])).rowCount) return;
	const all = await asked(c, x.entity);
	await withdraw(c, x, all.filter((s) => s.open && s.step !== "card_back"));
	if (all.filter((s) => s.step === "card").at(-1)?.open === false) await ask(c, x, "card_back");
}
