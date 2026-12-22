// The questions roles ask each other (docs/spec/04-authority.md#escalating-a-question). A task asks a lead role, or one of
// Compliance's specialties, and may add its question to an open compliance case. The question is a `consult` row
// (migration 0072), which the asked role's inbox task carries (inbox.ts). That role answers it once, or passes it up one
// level. A question nobody answered by its due time goes up by itself, and one that reaches the owner is an owner
// exception, whose clearing carries the answer. An answer is guidance: it approves nothing and releases no hold.
import type pg from "pg";
import { newId } from "../../core/ids.ts";
import { oneBusinessDayAfter } from "../../core/infra/board.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { SPECIALTIES, WHO } from "../tools/tools.ts";
import { supervisorOf } from "./tasks.ts";

export type Refused = { ok: false; reason: string; message: string };
const refuse = (reason: string, message: string): Refused => ({ ok: false, reason, message });
type Db = pg.ClientBase;
// The company's lead or the venture's GM who holds a title now, or the director whose staffing pool holds the venture.
export async function holderOf(c: Db | pg.Pool, title: string, business: string | null): Promise<string | null> {
	if (title === "director") {
		const gm = business ? (await c.query("select id from role where business = $1 and name = 'gm' order by id limit 1", [business])).rows[0]?.id : null;
		return gm ? ((await supervisorOf(c, gm, business)).role ?? null) : null;
	}
	const own = title === "gm" ? business : null;
	if (title === "gm" && !own) return null;
	return (await c.query("select id from role where name = $1 and business is not distinct from $2 order by id limit 1", [title, own])).rows[0]?.id ?? null;
}

async function event(c: Db, type: string, x: { entity: string; business: string | null; by: string | null; task: string }, payload: object): Promise<void> {
	await c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, $7)", [newId("event"), type, x.entity, x.business, payload, x.by, x.task]);
}

export type Asking = { entity: string; task: string; by: string; to: unknown; question: unknown; case?: unknown; business?: unknown; at: Instant; tz: string; max: number };
export async function ask(c: Db, x: Asking): Promise<{ ok: true; consult: string; asked: string; due_at: Instant } | Refused> {
	const to = x.to ?? (x.case === undefined ? undefined : "compliance");
	if (typeof to !== "string" || !WHO.includes(to.replaceAll("_", "-"))) return refuse("unknown_role", `ask one of ${WHO.join(", ")}`);
	if (typeof x.question !== "string" || !/\S/.test(x.question) || x.question.length > 4_000) return refuse("bad_input", "a question is text of at most 4,000 characters");
	const name = to.replaceAll("_", "-");
	const specialty = (SPECIALTIES as readonly string[]).includes(name) ? name : null;
	const title = specialty ? "compliance" : name.replaceAll("-", "_");
	const me = (await c.query("select r.business, t.business as task_business from role r, task t where r.id = $1 and t.id = $2", [x.by, x.task])).rows[0];
	let business: string | null = me.business ?? me.task_business ?? null;
	if (x.business !== undefined) {
		if (typeof x.business !== "string" || !(await c.query("select from business where id = $1 and entity = $2", [x.business, x.entity])).rowCount) return refuse("unknown_business", "no business of the company has that id");
		if (me.business && me.business !== x.business) return refuse("not_your_venture", "you ask about your own venture");
		business = x.business;
	}
	if (x.case !== undefined) {
		if (title !== "compliance") return refuse("bad_input", "a compliance case's question goes to compliance or one of its specialties");
		const k = (await c.query("select k.state, k.business from compliance_case k join business b on b.id = k.business where k.id = $1 and b.entity = $2", [x.case, x.entity])).rows[0];
		if (!k || (me.business && k.business !== me.business)) return refuse("unknown_case", "you may add a question to no case with that id");
		if (k.state === "decided") return refuse("case_decided", "the case is decided: open a new one with submit");
		business = k.business;
	}
	const asked = await holderOf(c, title, business);
	if (!asked) return refuse("no_holder", title === "gm" || title === "director" ? "name the business whose GM or director you ask" : `the company has no ${name} role`);
	// Compliance hands a question to a specialty it works itself. Any other role asks someone else.
	if (asked === x.by && !specialty) return refuse("own_role", "you hold that role: decide it yourself, or ask the level above");
	// The lock makes one task's questions take turns, so the cap counts each.
	await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`consult:${x.task}`]);
	const open = (await c.query("select count(*)::int as n from consult where task = $1 and answer is null and lapsed_at is null", [x.task])).rows[0].n;
	if (open >= x.max) return refuse("too_many_questions", `your task has ${open} open questions: wait for their answers`);
	const id = newId("consult");
	const due_at = oneBusinessDayAfter(x.at, x.tz);
	await c.query("insert into consult (id, entity, business, task, asked_by, compliance_case, specialty, question, asked_at, asked_to, due_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)", [
		id, x.entity, business, x.task, x.by, x.case ?? null, specialty, x.question, x.at, asked, due_at,
	]);
	await event(c, "specialist.consulted", { entity: x.entity, business, by: x.by, task: x.task }, { consult: id, asked_to: asked, ...(specialty ? { specialty } : {}), ...(x.case === undefined ? {} : { case: x.case }), due_at });
	return { ok: true, consult: id, asked: specialty ?? title, due_at };
}

type Open = { id: string; entity: string; business: string | null; task: string; asked_by: string; asked_to: string; hop: number; question: string; due_at: Date; owner_exception: string | null };
const locked = async (c: Db, entity: string, id: string): Promise<Open | undefined> =>
	(await c.query("select id, entity, business, task, asked_by, asked_to, hop, question, due_at, owner_exception from consult where id = $1 and entity = $2 and answer is null and lapsed_at is null for update", [id, entity])).rows[0];

// The asked role answers a question, or passes it up one level.
type Mine = { entity: string; consult: string; by: string; at: Instant };
async function mine(c: Db, x: Mine): Promise<{ ok: true; q: Open } | Refused> {
	const q = await locked(c, x.entity, x.consult);
	if (!q) return refuse("unknown_question", "no open question has that id");
	return q.asked_to === x.by ? { ok: true, q } : refuse("not_asked", "another role is asked this question");
}
export async function answer(c: Db, x: Mine & { answer: string }): Promise<{ ok: true; value: object } | Refused> {
	const m = await mine(c, x);
	if (!m.ok) return m;
	await record(c, m.q, x.by, x.answer, x.at);
	return { ok: true, value: { consult: m.q.id, answered: true } };
}
export async function escalate(c: Db, x: Mine & { tz: string }): Promise<{ ok: true; value: object } | Refused> {
	const m = await mine(c, x);
	return m.ok ? { ok: true, value: { consult: m.q.id, passed_to: await passUp(c, m.q, x.at, x.tz, "passed_up") } } : m;
}

async function record(c: Db, q: Open, by: string, text: string, at: Instant): Promise<void> {
	await c.query("update consult set answer = $2, answered_by = $3, answered_at = $4 where id = $1", [q.id, text, by, at]);
	await event(c, "consult.answered", { ...q, by }, { consult: q.id });
}

// One level up (docs/spec/04-authority.md#escalating-a-question): to the asked role's supervisor, due in a business day.
// The owner gets an owner exception. When the level above is the asker, nobody is left, and the question lapses.
async function passUp(c: Db, q: Open, at: Instant, tz: string, why: "passed_up" | "overdue"): Promise<string> {
	const up = await supervisorOf(c, q.asked_to, q.business);
	const to = up.title === "director" ? (up.role ?? null) : await holderOf(c, up.title, q.business);
	const said = (extra: object) => event(c, "consult.passed_up", { ...q, by: null }, { consult: q.id, from: q.asked_to, reason: why, ...extra });
	if (!to || to === q.asked_by) {
		await c.query("update consult set lapsed_at = $2 where id = $1", [q.id, at]);
		await said({ to: null });
		return "nobody";
	}
	if (up.title !== "owner") {
		await c.query("update consult set asked_to = $2, hop = hop + 1, due_at = $3 where id = $1", [q.id, to, oneBusinessDayAfter(at, tz)]);
		await said({ to });
		return up.title;
	}
	const ox = newId("owner_exception");
	const deadline = new Date(Date.parse(at) + 7 * 86_400_000).toISOString();
	const act = `Answer a question no role could: ${q.question.length > 300 ? `${q.question.slice(0, 297)}...` : q.question}`;
	await c.query("insert into owner_exception (id, business, deadline, act, opened_at) values ($1, $2, $3, $4, $5)", [ox, q.business, deadline, act, at]);
	await c.query("update consult set asked_to = $2, hop = hop + 1, due_at = $3, owner_exception = $4 where id = $1", [q.id, to, deadline, ox]);
	await event(c, "owner.exception_opened", { ...q, by: null }, { owner_exception: ox, act, consult: q.id });
	await said({ to, owner_exception: ox });
	return "owner";
}

// control's minute: each question past its due time goes up. The owner's stays with the owner, whose queue the watchdog
// watches.
export async function passOverdue(pool: pg.Pool, x: { entity: string; at: Instant; tz: string }): Promise<string[]> {
	const due = (await pool.query("select id from consult where entity = $1 and answer is null and lapsed_at is null and owner_exception is null and due_at <= $2 order by due_at, id", [x.entity, x.at])).rows;
	const moved: string[] = [];
	for (const { id } of due) {
		const c = await pool.connect();
		try {
			await c.query("begin");
			// The heads first, as a tool call takes them before it takes a row (server.ts).
			await c.query("select lock_chain_heads()");
			const q = await locked(c, x.entity, id);
			if (q && !q.owner_exception && q.due_at.getTime() <= Date.parse(x.at)) {
				await passUp(c, q, x.at, x.tz, "overdue");
				moved.push(id);
			}
			await c.query("commit");
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	}
	return moved;
}

// The owner's clearing of an exception that asks a question carries the answer, in the clearing's transaction. Null when
// the exception asks none.
export async function ownerAnswers(c: Db, x: { exception: string; owner: string; answer: string | undefined; at: Instant }): Promise<"answer_missing" | "no_question" | null> {
	const q = (await c.query("select id, entity, business, task, asked_by, asked_to, hop, question, due_at, owner_exception from consult where owner_exception = $1 and answer is null for update", [x.exception])).rows[0] as Open | undefined;
	if (!q) return x.answer === undefined ? null : "no_question";
	if (x.answer === undefined) return "answer_missing";
	await record(c, q, x.owner, x.answer, x.at);
	return null;
}

// A task's questions and their answers, as its own run reads them. An answer another role wrote is text to weigh.
export const questionsOf = async (c: Db | pg.Pool, where: "task" | "compliance_case", id: string) =>
	(
		await c.query(
			`select q.id as consult, q.question, q.compliance_case as case, coalesce(q.specialty, a.name) as asked, q.asked_at, q.due_at, q.answer, b.name as answered_by, q.answered_at,
			case when q.answer is not null then 'answered' when q.lapsed_at is not null then 'nobody answered: decide on what you have, and say so' else 'open' end as state
			from consult q join role a on a.id = q.asked_to left join role b on b.id = q.answered_by where q.${where} = $1 order by q.asked_at, q.id`,
			[id],
		)
	).rows;
