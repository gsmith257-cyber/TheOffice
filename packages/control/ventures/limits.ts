// G-18's owner-capital limits (docs/spec/10-research-and-ventures.md#additional-owner-capital), as office_control. The
// owner and the CEO change them, and nobody else: the owner by a document the owner signed, verified as every signed
// owner command is (packages/core/authority/signed.ts), and the CEO under its own role through the `submit` tool. Each
// change is an append-only owner_capital_limit row with its owner_capital.limit_set event, in one transaction (G-70).
// Each limit in force is core's effectiveLimits over the rows: the owner's latest value, else the CEO's, else the
// operating policy's default.
import type { KeyObject } from "node:crypto";
import type pg from "pg";
import { passkeysOf, verifyDocument } from "../../core/authority/signed.ts";
import { type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import { effectiveLimits, isLimitField, type LimitField, type Limits, type LimitSetter, type LimitSetting, validLimit } from "../../core/ventures/capital.ts";
import type { OwnerSession } from "../authority/authority.ts";

// What the owner signs, as the console builds it: the canonical JSON of these keys plus the signature.
export const LIMIT_DOCUMENT_KEYS = ["entity", "field", "owner", "reason", "signed_at", "value"] as const;
export type LimitRefusal = "owner_signature_required" | "not_permitted" | "wrong_entity" | "invalid_limit" | "stale_setting";
export type LimitResult = { ok: true; value: number } | { ok: false; reason: LimitRefusal };
// One change, oldest first, as the console lists the CEO's.
export type LimitChange = LimitSetting & { id: number; reason: string };

const REASON_MAX = 500;
const iso = (d: Date | string) => new Date(d).toISOString();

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

// Every change of the entity's limits, oldest first. The console reads it on office_console's pool.
export async function limitChanges(c: pg.ClientBase | pg.Pool, entity: LegalEntityId): Promise<LimitChange[]> {
	const rows = (await c.query("select id, field, value, title, set_at, reason from owner_capital_limit where entity = $1 order by id", [entity])).rows;
	return rows.map((r) => ({ id: Number(r.id), field: r.field, value: r.value === null ? null : Number(r.value), by: r.title, at: iso(r.set_at), reason: r.reason }));
}

export async function limitsInForce(c: pg.ClientBase, entity: LegalEntityId, defaults: Record<LimitField, number>): Promise<Limits> {
	return effectiveLimits(defaults, await limitChanges(c, entity));
}

type Change = { field: unknown; value: unknown; reason: unknown };
// A change's field, value or null to clear, and reason, checked.
function parseChange(x: Change): { field: LimitField; value: number | null; reason: string } {
	if (!isLimitField(x.field) || (x.value !== null && !validLimit(x.field, x.value))) return refuse("invalid_limit");
	if (typeof x.reason !== "string" || !x.reason.trim() || x.reason.length > REASON_MAX) return refuse("invalid_limit");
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

	async function record(c: pg.ClientBase, x: { field: LimitField; value: number | null; reason: string; by: RoleId; title: LimitSetter; at: string; document: string | null; session?: OwnerSession | undefined }): Promise<number> {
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
			{ setting: id, field: x.field, value: x.value, by: x.title, reason: x.reason, ...(x.session ? { session: x.session } : {}) },
			x.by,
		]);
		return id;
	}

	// The owner's change: the canonical document the owner signed with the owner key or an enrolled passkey, naming this
	// entity and the owner's role. A value of null clears the owner's override. An exact replay returns its row; any
	// other document must be signed after the field's latest owner document, so an old one cannot roll a limit back.
	function setByOwner(signed: string, session?: OwnerSession): Promise<LimitResult> {
		return run(async (c) => {
			const documents = (await c.query("select document from owner_passkey where entity = $1 order by seq", [entity])).rows.map((r) => String(r.document));
			const doc = verifyDocument(signed, { key: cfg.ownerKey, passkeys: passkeysOf(cfg.ownerKey, entity, documents) }, LIMIT_DOCUMENT_KEYS);
			if (!doc.ok) return refuse("owner_signature_required");
			const b = doc.value;
			if (b.entity !== entity) return refuse("wrong_entity");
			if ((await titleOf(c, b.owner)) !== "owner") return refuse("owner_signature_required");
			const change = parseChange(b as Change);
			if (typeof b.signed_at !== "string" || Number.isNaN(Date.parse(b.signed_at))) return refuse("invalid_limit");
			const prior = (await c.query("select id from owner_capital_limit where entity = $1 and document = $2", [entity, signed])).rows[0];
			if (prior) return Number(prior.id);
			const latest = (await c.query("select max((document::jsonb ->> 'signed_at')::timestamptz) as at from owner_capital_limit where entity = $1 and field = $2 and title = 'owner'", [entity, change.field])).rows[0].at;
			if (latest && Date.parse(b.signed_at) <= (latest as Date).getTime()) return refuse("stale_setting");
			return record(c, { ...change, by: b.owner as RoleId, title: "owner", at: iso(b.signed_at), document: signed, session });
		});
	}

	// The CEO's change, as the CEO's own role. The owner changes a limit only by signing, and no other role changes one.
	function setByCeo(x: { role: RoleId; field: unknown; value: unknown; reason: unknown; at: string }, db?: pg.ClientBase): Promise<LimitResult> {
		return run(async (c) => {
			const title = await titleOf(c, x.role);
			if (title === "owner") return refuse("owner_signature_required");
			if (title !== "ceo") return refuse("not_permitted");
			return record(c, { ...parseChange(x), by: x.role, title: "ceo", at: x.at, document: null });
		}, db);
	}

	return { entity, setByOwner, setByCeo };
}
export type OwnerCapitalLimits = ReturnType<typeof ownerCapitalLimits>;
