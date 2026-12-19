// Where inbound mail lands. The executor records a completed delta round: its messages and the new cursor, in one
// transaction, so a crash between them repeats the round and adds nothing. control then opens one task per message.
//
// The task system is build plan PR-12a. Until it lands, openTasks is its smallest seam: a `mail.inbound` task owned
// by the business's GM, due a day after the mail arrived, with its `task.created` event, and a `mail.draft_left` task
// for a reply that may have left a draft no call could delete.
import type pg from "pg";
import { redact } from "../../core/redact/redact.ts";
import type { BusinessId, ConnectorId, LegalEntityId, TaskId } from "../../core/ids.ts";
import { newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Cursor, type Footer, type InboundMessage, sha256, storableTime } from "./mail.ts";

export const TASK_TYPE = "mail.inbound";
export const TASK_DUE_HOURS = 24;

// One transaction on its own connection.
export async function tx<T>(pool: pg.Pool, body: (c: pg.PoolClient) => Promise<T>): Promise<T> {
	const c = await pool.connect();
	try {
		await c.query("begin");
		const v = await body(c);
		await c.query("commit");
		return v;
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
}

// Whether Postgres refused one message's own data: a data exception (class 22, such as a NUL in text), a null or a
// failed check, or a value too large for its index (54000, such as a Graph id of some 3000 bytes). Any other error,
// such as a missing connector row, would refuse every message, and fails the round.
const DATA_CODES = new Set(["23502", "23514", "54000"]);
const refusedData = (e: unknown): e is { code: string; message: string } => {
	const code = (e as { code?: unknown } | null)?.code;
	return typeof code === "string" && (code.startsWith("22") || DATA_CODES.has(code));
};

// Why a message is refused before Postgres sees it, or null. node-postgres would send a lone surrogate as U+FFFD and
// store another text than Graph's, and a timestamptz takes an ISO time only in the years 1 to 9999.
function refusal(m: InboundMessage): string | null {
	const text = { graph_id: m.graph_id, internet_message_id: m.internet_message_id, from: m.from ?? "", reply_to: m.reply_to.join(","), subject: m.subject, body: m.body };
	for (const [field, v] of Object.entries(text)) if (/\p{Cs}/u.test(v)) return `the ${field} holds a lone surrogate`;
	if (!storableTime(m.received_at)) return `received_at ${m.received_at} is outside the years 1 to 9999`;
	return null;
}

// G-25: the subject, body and Reply-To addresses as stored, through core's store redactor, so no secret, card or
// personal data a sender wrote lands in mail_message. A reply never goes to a Reply-To, so only the sender's address is
// kept as it came. The body's SHA-256 is the stored body's. A field that is not text is left for Postgres to refuse, so
// its message is set aside.
function redacted(m: InboundMessage): InboundMessage {
	const subject = typeof m.subject === "string" ? redact(m.subject, "store") : m.subject;
	const reply_to = m.reply_to.map((a) => redact(a, "store"));
	if (typeof m.body !== "string") return { ...m, subject, reply_to };
	const body = redact(m.body, "store");
	return { ...m, subject, reply_to, body, body_sha256: sha256(body) };
}

// As office_executor. Returns how many messages were new. A message refused, before Postgres or by it, is set aside in
// mail_set_aside with the reason, under its Graph id with control characters and lone surrogates escaped and keyed by
// that escaped id's SHA-256, so no id is too long for the key. The rest of the round and its cursor are stored and the
// folder moves on.
export async function recordRound(pool: pg.Pool, r: { connector: ConnectorId; business: BusinessId; messages: readonly InboundMessage[]; cursor: Cursor; at: Instant }): Promise<number> {
	return tx(pool, async (c) => {
		await c.query("select lock_chain_heads()");
		let added = 0;
		const setAside = (m: InboundMessage, reason: string) => {
			const id = JSON.stringify(m.graph_id).slice(1, -1);
			return c.query("insert into mail_set_aside (connector, mailbox, folder, graph_id, graph_id_sha256, reason, recorded_at) values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing", [r.connector, m.mailbox, m.folder, id, sha256(id), reason, r.at]);
		};
		for (const m of r.messages.map(redacted)) {
			const why = refusal(m);
			if (why) {
				await setAside(m, why);
				continue;
			}
			await c.query("savepoint message");
			try {
				added +=
					(
						await c.query(
							`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at)
							values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict do nothing`,
							[r.connector, r.business, m.mailbox, m.folder, m.graph_id, m.internet_message_id, m.from, m.reply_to, m.subject, m.body, m.body_sha256, m.received_at],
						)
					).rowCount ?? 0;
			} catch (e) {
				if (!refusedData(e)) throw e;
				await c.query("rollback to savepoint message");
				await setAside(m, `${e.code}: ${e.message}`);
			}
		}
		if (r.cursor.deltatoken !== null || r.cursor.skiptoken !== null)
			await c.query(
				`insert into mail_cursor (connector, mailbox, folder, deltatoken, skiptoken, updated_at) values ($1, $2, $3, $4, $5, $6)
				on conflict (connector, mailbox, folder) do update set deltatoken = excluded.deltatoken, skiptoken = excluded.skiptoken, updated_at = excluded.updated_at`,
				[r.connector, r.cursor.mailbox, r.cursor.folder, r.cursor.deltatoken, r.cursor.skiptoken, r.at],
			);
		return added;
	});
}

// As office_executor: the approved body with this SHA-256, or null. It is the mail adapter's `Config.body`.
export const approvedBody =
	(pool: pg.Pool) =>
	async (sha256: string): Promise<string | null> =>
		(await pool.query("select body from mail_body where sha256 = $1", [sha256])).rows[0]?.body ?? null;

// B2: a business's footer and sender, as office_executor reads them from the mail_footer view, the only one of control's
// mail identity records it may read: the latest mail_identity row of the business, with its entity's latest postal
// address (docs/spec/08-connectors.md#microsoft-365-mail). No row means no sender and no footer; a row whose entity has
// no postal address on file has a sender and no footer. Both mail adapters refuse a send without either before the
// provider call. Each read asks the view again, so a record control writes later holds from the next send.
export type MailIdentity = {
	footer: (business: BusinessId) => Promise<Omit<Footer, "unsubscribe_url"> | null>;
	sender: (business: BusinessId) => Promise<{ email: string; name: string } | null>;
};
export function mailIdentity(pool: Pick<pg.Pool, "query">): MailIdentity {
	const row = async (business: BusinessId) =>
		(await pool.query("select sender_email, sender_name, disclosure, postal_address from mail_footer where business = $1", [business])).rows[0] as
			| { sender_email: string; sender_name: string; disclosure: string; postal_address: string | null }
			| undefined;
	return {
		footer: async (business) => {
			const r = await row(business);
			return r && r.postal_address !== null ? { disclosure: r.disclosure, postal_address: r.postal_address } : null;
		},
		sender: async (business) => {
			const r = await row(business);
			return r ? { email: r.sender_email, name: r.sender_name } : null;
		},
	};
}

export async function cursorOf(pool: pg.Pool, connector: ConnectorId, mailbox: string, folder: string): Promise<Cursor> {
	const row = (await pool.query("select deltatoken, skiptoken from mail_cursor where connector = $1 and mailbox = $2 and folder = $3", [connector, mailbox, folder])).rows[0];
	return { mailbox, folder, deltatoken: row?.deltatoken ?? null, skiptoken: row?.skiptoken ?? null };
}

// A reply that ended unsent and may have left a draft no call could delete, such as one whose createReply answer was
// lost: the executor's final receipt names it in `residue`, and a person deletes it from Drafts.
export const DRAFT_TASK_TYPE = "mail.draft_left";

// As office_control: a task for each inbound message of the entity that has none, and one for each reply whose
// receipts name a residue and that has no such task yet. Each recovery of a reply that stays ambiguous names the same
// drafts on a new receipt, so the task is the reply's, keyed by its capability, and names its first such receipt.
export async function openTasks(pool: pg.Pool, entity: LegalEntityId): Promise<TaskId[]> {
	return tx(pool, async (c) => {
		await c.query("select lock_chain_heads()");
		const policy = (await c.query("select id from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.id;
		const open = async (business: string, type: string, from: string, payload: object): Promise<TaskId> => {
			const task = newId("task") as TaskId;
			await c.query("select append_event($1, $2, $3, $4, $5, $6, $7)", [newId("event"), "task.created", entity, business, policy, { task, task_type: type, ...payload }, null]);
			let id = (await c.query("select id from task_type where name = $1", [type])).rows[0]?.id;
			if (!id) {
				id = newId("task_type");
				await c.query("insert into task_type (id, name, automation_level) values ($1, $2, 'manual')", [id, type]);
			}
			const gm = (await c.query("select id from role where business = $1 and name = 'gm' order by id limit 1", [business])).rows[0]?.id;
			if (!gm) throw new Error(`business ${business} has no GM to own its mail`);
			const due = new Date(new Date(from).getTime() + TASK_DUE_HOURS * 3_600_000).toISOString();
			await c.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, $5)", [task, business, id, gm, due]);
			return task;
		};
		const out: TaskId[] = [];
		const inbound = (
			await c.query(
				`select m.connector, m.graph_id, m.business, m.received_at from mail_message m join business b on b.id = m.business
				where b.entity = $1 and m.task is null order by m.received_at, m.graph_id for update of m`,
				[entity],
			)
		).rows;
		for (const m of inbound) {
			const task = await open(m.business, TASK_TYPE, m.received_at, { mail: { connector: m.connector, graph_id: m.graph_id } });
			await c.query("update mail_message set task = $3 where connector = $1 and graph_id = $2", [m.connector, m.graph_id, task]);
			out.push(task);
		}
		// The chain heads, taken above, serialize this with every other task.created, so a reply gets one task.
		const left = (
			await c.query(
				`select * from (select distinct on (r.capability) r.id, r.recorded_at, q.action ->> 'business' as business from receipt r join action_request q on q.id = r.action_request join business b on b.id = q.action ->> 'business'
				where b.entity = $1 and q.action ->> 'kind' = 'mail.send' and r.result ? 'residue'
				and not exists (select from event e join receipt t on t.id = e.payload ->> 'receipt' where e.type = 'task.created' and t.capability = r.capability)
				order by r.capability, r.recorded_at, r.id) first order by recorded_at, id`,
				[entity],
			)
		).rows;
		for (const r of left) out.push(await open(r.business, DRAFT_TASK_TYPE, r.recorded_at, { receipt: r.id }));
		return out;
	});
}
