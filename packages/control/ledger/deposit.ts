// The owner's record of a deposit before its bank line arrives (docs/spec/05-treasury.md#bank-feed, L135). The console's
// Statement page sends it to control's `financing.record`. The bank feed then matches the line to it and posts the
// deposit to owner financing. A deposit nothing records first goes to suspense, and the Controller clears it.
import type pg from "pg";
import type { OwnerSession } from "../authority/authority.ts";
import type { EventId, LegalEntityId, PolicyVersionId, RoleId } from "../../core/ids.ts";
import type { Cents } from "../../core/cents.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { recordFinancing } from "./ledger.ts";
import { carries, CHAINS, identifies } from "./match.ts";
import type { IsoDate } from "./statement.ts";

export type Deposit = { form: "equity" | "loan"; amount_cents: number; reference: string; on: string };
export type DepositRefusal = "not_owner" | "bad_form" | "bad_amount" | "bad_date" | "far_date" | "bad_reference" | "already_recorded";
export type DepositPort = { record(x: Deposit & { owner: RoleId; at: Instant; session?: OwnerSession }): Promise<{ ok: true; value: EventId } | { ok: false; reason: DepositRefusal }> };
// Where a recorded deposit stands: its line came, it may still come, or its window passed with none.
export type DepositRow = Deposit & { id: EventId; state: "matched" | "waiting" | "expired" };

const DAY_MS = 86_400_000;
const WINDOW = CHAINS.find((c) => c.name === "financing")!.window;
// A day further off than this is a typing error, not a plan.
const FAR_DAYS = 60;
export const REFERENCE_MAX = 80;
const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

function refusal(x: Deposit, at: Instant): DepositRefusal | null {
	if (x.form !== "equity" && x.form !== "loan") return "bad_form";
	if (!Number.isSafeInteger(x.amount_cents) || x.amount_cents <= 0) return "bad_amount";
	if (typeof x.on !== "string" || !isDay(x.on)) return "bad_date";
	if (Math.abs(Date.parse(x.on) - Date.parse(at)) > FAR_DAYS * DAY_MS) return "far_date";
	return typeof x.reference === "string" && x.reference.length <= REFERENCE_MAX && identifies(x.reference) ? null : "bad_reference";
}

const RECORDED = `select e.id, e.payload ->> 'form' as form, (e.payload ->> 'amount')::bigint::text as amount, e.payload ->> 'reference' as reference, e.payload ->> 'on' as day,
	exists (select from statement_line s where s.financing = e.id) as matched
	from event e where e.entity = $1 and e.type = 'financing.recorded' order by e.payload ->> 'on' desc, e.id desc`;

export async function deposits(db: Pick<pg.Pool, "query">, entity: LegalEntityId, now: Instant): Promise<DepositRow[]> {
	return (await db.query(RECORDED, [entity])).rows.map((r) => ({
		id: r.id,
		form: r.form,
		amount_cents: Number(r.amount),
		reference: r.reference,
		on: r.day,
		state: r.matched ? "matched" : Date.parse(now) > Date.parse(r.day) + (WINDOW.after + 1) * DAY_MS ? "expired" : "waiting",
	}));
}

export function depositPort(cfg: { pool: pg.Pool; entity: LegalEntityId; policyVersion: () => Promise<string> }): DepositPort {
	const { pool, entity } = cfg;
	return {
		async record(x) {
			if (!(await pool.query("select from role where id = $1 and name = 'owner'", [x.owner])).rowCount) return { ok: false, reason: "not_owner" };
			const reference = String(x.reference ?? "").trim();
			const bad = refusal({ ...x, reference }, x.at);
			if (bad) return { ok: false, reason: bad };
			const policyVersion = (await cfg.policyVersion()) as PolicyVersionId;
			const c = await pool.connect();
			try {
				await c.query("begin");
				await c.query("select lock_chain_heads()");
				// Two waiting records that one line fits leave the line ambiguous, and in suspense. A second record with another
				// reference corrects the first, whose line never comes.
				const near = (d: DepositRow) => Math.abs(Date.parse(d.on) - Date.parse(x.on)) <= (WINDOW.before + WINDOW.after) * DAY_MS;
				const twice = (await deposits(c, entity, x.at)).some((d) => d.state === "waiting" && d.amount_cents === x.amount_cents && near(d) && (carries(d.reference, reference) || carries(reference, d.reference)));
				if (twice) {
					await c.query("rollback");
					return { ok: false, reason: "already_recorded" };
				}
				const value = await recordFinancing(c, { entity, policyVersion, role: x.owner }, x.form, x.amount_cents as Cents, reference, x.on as IsoDate, x.session ? { session: x.session } : {});
				await c.query("commit");
				return { ok: true, value };
			} catch (e) {
				await c.query("rollback");
				throw e;
			} finally {
				c.release();
			}
		},
	};
}
