// G-18's owner-capital limits (docs/spec/10-research-and-ventures.md#additional-owner-capital), as office_control. The
// owner and the CEO change them, and nobody else: the owner by a document the owner signed, verified as every signed
// owner command is (packages/core/authority/signed.ts), and the CEO under its own role through the `submit` tool. Each
// change is an append-only owner_capital_limit row with its owner_capital.limit_set event, in one transaction (G-70).
// Each limit in force is core's effectiveLimits over the rows: the owner's latest value, else the CEO's, else the
// operating policy's default.
import type { KeyObject } from "node:crypto";
import type pg from "pg";
import type { OwnerKeys } from "../../core/authority/owner-key.ts";
import { verifyDocument } from "../../core/authority/signed.ts";
import { type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import { effectiveLimits, isLimitField, type LimitField, type Limits, type LimitSetter, type LimitSetting, validLimit, validReason } from "../../core/ventures/capital.ts";
import { type OwnerSession, ownerKeys } from "../authority/authority.ts";

// What the owner signs, as the console builds it: the canonical JSON of these keys plus the signature.
export const LIMIT_DOCUMENT_KEYS = ["entity", "field", "owner", "reason", "signed_at", "value"] as const;
// How far past control's clock an owner's document may be dated: the database holds the same bound (0040).
export const SKEW_MS = 5 * 60_000;
// The earliest signed_at the database's timestamptz takes: it has no year 0.
const FIRST_YEAR = Date.parse("0001-01-01T00:00:00.000Z");
// The one task type whose runs change a limit (task-types/ceo/capital_review.json).
export const CAPITAL_REVIEW = "ceo.capital_review";
export type LimitRefusal = "owner_signature_required" | "not_permitted" | "not_granted" | "changed_this_run" | "wrong_entity" | "invalid_limit" | "stale_setting";
export type LimitResult = { ok: true; value: number } | { ok: false; reason: LimitRefusal };
// One change, oldest first, as the console lists the CEO's.
export type LimitChange = LimitSetting & { id: number; reason: string };

const iso = (d: Date | string | number) => new Date(d).toISOString();

class Refused extends Error {
	readonly reason: LimitRefusal;
	constructor(reason: LimitRefusal) {
		super(reason);
		this.reason = reason;
	}
}
const refuse = (reason: LimitRefusal): never => {
	throw new Refused(reason);
};

// Every change of the entity's limits, oldest first. An owner's row counts only while its document verifies under the
// owner's keys, as every signed owner read does: the database holds a row to the document, but cannot check the
// signature, so a row that fails is marked `unverified`, and effectiveLimits holds its field for the owner to sign again.
export async function limitChanges(c: pg.ClientBase | pg.Pool, entity: LegalEntityId, owner: OwnerKeys): Promise<LimitChange[]> {
	const rows = (await c.query("select id, field, value, title, set_at, reason, document from owner_capital_limit where entity = $1 order by id", [entity])).rows;
	return rows.map((r) => ({
		id: Number(r.id),
		field: r.field,
		value: r.value === null ? null : Number(r.value),
		by: r.title,
		at: iso(r.set_at),
		reason: r.reason,
		...(r.title === "owner" && !verifyDocument(r.document, owner, LIMIT_DOCUMENT_KEYS).ok ? { unverified: true as const } : {}),
	}));
}

export async function limitsInForce(c: pg.ClientBase, entity: LegalEntityId, defaults: Record<LimitField, number>, owner: OwnerKeys): Promise<Limits> {
	return effectiveLimits(defaults, await limitChanges(c, entity, owner));
}

type Change = { field: unknown; value: unknown; reason: unknown };
// A change's field, value or null to clear, and reason, checked.
function parseChange(x: Change): { field: LimitField; value: number | null; reason: string } {
	if (!isLimitField(x.field) || (x.value !== null && !validLimit(x.field, x.value)) || !validReason(x.reason)) return refuse("invalid_limit");
	return { field: x.field, value: x.value, reason: x.reason };
}

export function ownerCapitalLimits(cfg: { pool: pg.Pool; entity: LegalEntityId; ownerKey: KeyObject }) {
	const { pool, entity } = cfg;

	// One transaction under the chain heads, so the rows' order is their commit order. Given the caller's transaction,
	// as a tool call is, it runs under a savepoint and commits with the call.
	async function run(body: (c: pg.ClientBase) => Promise<number>, db?: pg.ClientBase): Promise<LimitResult> {
		const c = db ?? (await pool.connect());
		const [open, keep, undo] = db ? ["savepoint limits", "release savepoint limits", "rollback to savepoint limits"] : ["begin", "commit", "rollback"];
		try {
			await c.query(open);
			await c.query("select lock_chain_heads()");
			const value = await body(c);
			await c.query(keep);
			return { ok: true, value };
		} catch (e) {
			await c.query(undo);
			if (e instanceof Refused) return { ok: false, reason: e.reason };
			throw e;
		} finally {
			if (!db) (c as pg.PoolClient).release();
		}
	}

	async function titleOf(c: pg.ClientBase, role: unknown): Promise<string | null> {
		const r = (await c.query("select name from role where id = $1 and business is null", [String(role)])).rows[0];
		return r?.name ?? null;
	}

	async function record(
		c: pg.ClientBase,
		x: { field: LimitField; value: number | null; reason: string; by: RoleId; title: LimitSetter; at: string; document: string | null; session?: OwnerSession | undefined; run?: string },
	): Promise<number> {
		const id = Number(
			(
				await c.query("insert into owner_capital_limit (entity, field, value, set_by, title, set_at, reason, document) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id", [
					entity,
					x.field,
					x.value,
					x.by,
					x.title,
					x.at,
					x.reason,
					x.document,
				])
			).rows[0].id,
		);
		await c.query("select append_event($1, 'owner_capital.limit_set', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, $4)", [
			newId("event"),
			entity,
			{ setting: id, field: x.field, value: x.value, by: x.title, reason: x.reason, ...(x.session ? { session: x.session } : {}), ...(x.run ? { run: x.run } : {}) },
			x.by,
		]);
		return id;
	}

	// The owner's change: the canonical document the owner signed with the owner key or an enrolled passkey, naming this
	// entity and the owner's role. A value of null clears the owner's override. An exact replay returns its row; any
	// other document must be signed after the field's latest owner document, so an old one cannot roll a limit back, and
	// no later than control's clock plus the skew, so one dated ahead cannot lock the owner out.
	function setByOwner(signed: string, session?: OwnerSession): Promise<LimitResult> {
		return run(async (c) => {
			const doc = verifyDocument(signed, await ownerKeys(c, cfg.ownerKey, entity), LIMIT_DOCUMENT_KEYS);
			if (!doc.ok) return refuse("owner_signature_required");
			const b = doc.value;
			if (b.entity !== entity) return refuse("wrong_entity");
			if ((await titleOf(c, b.owner)) !== "owner") return refuse("owner_signature_required");
			const change = parseChange(b as Change);
			// signed_at is the instant to the millisecond as toISOString writes it, so the row's set_at is exactly the time
			// signed, which the database checks against the document.
			const at = typeof b.signed_at === "string" ? Date.parse(b.signed_at) : Number.NaN;
			if (Number.isNaN(at) || iso(at) !== b.signed_at || at < FIRST_YEAR || at > Date.now() + SKEW_MS) return refuse("invalid_limit");
			const prior = (await c.query("select id from owner_capital_limit where entity = $1 and document = $2", [entity, signed])).rows[0];
			if (prior) return Number(prior.id);
			const latest = (await c.query("select max(set_at) as at from owner_capital_limit where entity = $1 and field = $2 and title = 'owner'", [entity, change.field])).rows[0].at;
			if (latest && at <= (latest as Date).getTime()) return refuse("stale_setting");
			return record(c, { ...change, by: b.owner as RoleId, title: "owner", at: iso(at), document: signed, session });
		});
	}

	// The CEO's change, as the CEO's own role, from a run of the capital review: `run` is the agent run that submits it,
	// with its task type, as control's tool server passes them. The owner changes a limit only by signing, no other role
	// changes one, and a run of another task type is not granted the change, whatever tools its type grants.
	function setByCeo(x: { role: RoleId; run: { id: string; task_type: string }; field: unknown; value: unknown; reason: unknown; at: string }, db?: pg.ClientBase): Promise<LimitResult> {
		return run(async (c) => {
			const title = await titleOf(c, x.role);
			if (title === "owner") return refuse("owner_signature_required");
			if (title !== "ceo") return refuse("not_permitted");
			if (x.run.task_type !== CAPITAL_REVIEW) return refuse("not_granted");
			const change = parseChange(x);
			// One change per field per run, so the run's report names at most one setting per field.
			const prior = await c.query("select from event where entity = $1 and type = 'owner_capital.limit_set' and payload ->> 'run' = $2 and payload ->> 'field' = $3", [entity, x.run.id, change.field]);
			if (prior.rowCount) return refuse("changed_this_run");
			return record(c, { ...change, by: x.role, title: "ceo", at: x.at, document: null, run: x.run.id });
		}, db);
	}

	// Every change, oldest first, read with the owner's keys: what the console's weekly batch shows.
	const changes = async (c: pg.ClientBase | pg.Pool = pool) => limitChanges(c, entity, await ownerKeys(c, cfg.ownerKey, entity));

	return { entity, setByOwner, setByCeo, changes };
}
export type OwnerCapitalLimits = ReturnType<typeof ownerCapitalLimits>;
