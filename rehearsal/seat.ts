// A seat: the night acting as one agent's session, through the tools a session has. It takes a task of the role's own
// type, starts a run on it with the runner's own ledger (packages/runner/ledger.ts), so the role's hire and its usage
// are checked and counted as for any run, and makes every call at control's /tool with that run's key. control judges the
// run as any other. Nothing here reaches a module of control: what a seat cannot do, no agent can.
//
// The night's fake CLI plays the sessions whose steps are known before the night starts (agents/scripts.ts). A seat plays
// the ones whose steps depend on what the night did, such as an approval of the change plan another role just filed.
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { newId } from "../packages/core/ids.ts";
import type { TaskType } from "../packages/core/tasks/registry.ts";
import { operating } from "../packages/control/research/team-fixture.ts";
import { loadTaskTypes } from "../packages/control/tasks/load.ts";
import { taskControl } from "../packages/control/tasks/tasks.ts";
import { dbLedger, type Ledger, type Stages } from "../packages/runner/ledger.ts";
import type { AccountId } from "../packages/runner/usage.ts";
import { DAY, type Query } from "./night.ts";

// The night's one plan account (run.ts's runner setup).
export const ACCOUNT = "claude-a" as AccountId;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
// No evaluation passed under this key, so no canary and no model comparison counts a seat's run as an agent's.
const KEY = sha256("a rehearsal seat");

type Fields = Record<string, unknown>;
// A tool's refusal, by its reason.
export class Refused extends Error {
	readonly reason: string;
	constructor(reason: string, message: string) {
		super(message);
		this.reason = reason;
	}
}
export type Seat = {
	task: string;
	run: string;
	// One tool call, whose result comes back as the agent reads it. A refusal throws, naming its reason.
	call(tool: string, input: Fields): Promise<any>;
	query(view: string, ask?: Fields): Promise<any>;
	submit(kind: string, fields: Fields): Promise<any>;
	decide(item: string, decision: Fields): Promise<any>;
	request(draft: Fields, body?: string): Promise<any>;
	report(kind: string, body: unknown): Promise<any>;
};
// Every seat of a night: a role, the type of task it sits, the task's business, and its input when no opener makes one.
export type Sit = <T>(x: Seating, act: (s: Seat) => Promise<T>) => Promise<T>;
export type Seating = { type: string; role: string; business: string | null; input?: Fields };
export type SeatPorts = {
	q: Query;
	ledger: Pick<Ledger, "start" | "finish">;
	types: ReadonlyMap<string, TaskType>;
	entity: string;
	now(): string;
	open(o: { type: string; entity: string; business: string | null; owner: string; creator: null; input: unknown; deadline: string }): Promise<{ ok: true; task: string } | { ok: false; reason: string; message?: string }>;
	control: string;
	fetch?: typeof fetch;
};

// The role's open task of the type that no run took: the one control opened, when it has.
export const WAITING_SQL = `select t.id, t.input from task t join task_type y on y.id = t.task_type where y.name = $1 and t.owner_role = $2
	and t.business is not distinct from $3 and t.state = 'open' and not exists (select from agent_run r where r.task = t.id) order by t.id limit 1`;
const INBOX = "inbox.worked";

export const seatOf = (task: string, run: string, call: Seat["call"]): Seat => ({
	task,
	run,
	call,
	query: (view, ask = {}) => call("query", { view, ...ask }),
	submit: (kind, fields) => call("submit", { record: { kind, ...fields } }),
	decide: (request, decision) => call("decide", { request, decision }),
	request: (draft, body) => call("request_action", { draft, ...(body === undefined ? {} : { body }) }),
	report: (kind, body) => call("report", { kind, body }),
});

export const seats =
	(p: SeatPorts): Sit =>
	async <T>(x: Seating, act: (s: Seat) => Promise<T>): Promise<T> => {
		const type = p.types.get(x.type);
		if (!type) throw new Error(`${x.type} is no task type`);
		const waiting = x.input ? undefined : (await p.q(WAITING_SQL, [x.type, x.role, x.business]))[0];
		const input = (waiting?.input ?? x.input ?? { items: [] }) as Fields;
		let task = waiting?.id as string | undefined;
		if (!task) {
			const o = await p.open({ type: x.type, entity: p.entity, business: x.business, owner: x.role, creator: null, input, deadline: new Date(Date.parse(p.now()) + DAY).toISOString() });
			if (!o.ok) throw new Error(`no ${x.type} task opens for ${x.role}: ${o.reason}${o.message ? ` (${o.message})` : ""}`);
			task = o.task;
		}
		const run = newId("agent_run");
		const key = randomBytes(24).toString("hex");
		const who = { run, task, role: x.role, entity: p.entity, business: x.business };
		const started = await p.ledger.start(
			{
				...who,
				keySha256: sha256(key),
				evaluationKey: KEY,
				stage: null,
				sandbox: false,
				tools: type.tools,
				account: ACCOUNT,
				priority: type.priority,
				estimate_bps: type.budget.usage_bps,
				ceiling_micros: null,
				payload: { run, role: type.role, skill: type.skill, task_type: type.name, tier: type.tier, route: ACCOUNT, tool: "claude-code", evaluation_key: KEY },
			},
			Date.parse(p.now()),
			() => true,
		);
		if (!started) throw new Error(`no run of ${x.type} starts for ${x.role}: its hire is paused or its allowance is spent`);

		const call = async (tool: string, input: Fields): Promise<any> => {
			const res = await (p.fetch ?? fetch)(`${p.control}/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ run, key, tool, input }) });
			const text = await res.text();
			if (res.status !== 200) throw new Error(`control's /tool answered ${x.type}'s ${tool} ${res.status}: ${text.slice(0, 200)}`);
			const a = JSON.parse(text) as { ok: true; result: unknown } | { ok: false; refused: string; message: string };
			if (a.ok) return a.result;
			const said = tool === "submit" ? ` ${String((input.record as Fields | undefined)?.kind)}` : tool === "decide" ? ` on ${String(input.request)}` : tool === "report" ? ` ${String(input.kind)}` : "";
			throw new Refused(a.refused, `${x.type}'s ${tool}${said} was refused: ${a.refused}: ${a.message}`);
		};
		const seat = seatOf(task, run, call);
		let done = false;
		try {
			const value = await act(seat);
			// An inbox report answers for each item its task names, and for no other: done once its record moved on, or left.
			if (type.output.kind === INBOX) {
				const items = input.items as string[];
				const { waiting } = (await seat.query("inbox")) as { waiting: { item: string }[] };
				const waits = (item: string) => waiting.some((w) => w.item === item);
				await seat.report(INBOX, { done: items.filter((i) => !waits(i)), left: items.filter(waits).map((item) => ({ item, reason: "It waits for a later session." })) });
			}
			done = true;
			return value;
		} finally {
			const outcome = done ? "succeeded" : "failed";
			await p.ledger.finish({ ...who, account: ACCOUNT, transcript_sha256: null, outcome, used_bps: 1, cost_micros: null, answered: true, signals: [], payload: { run, outcome, usage: { estimate_bps: type.budget.usage_bps, reported: {} }, transcript_sha256: null, transcript_bytes: null } });
		}
	};

// The night's own seats: the runner's ledger as its database user with the one plan account, and task control over
// control's pool, which only opens the tasks its seats take when control has opened none.
export async function nightSeats(p: { q: Query; control: pg.Pool; runner: pg.Pool; entity: string; now(): string; url: string }): Promise<Sit> {
	const loop = (operating as unknown as { loop: { ladder: never; briefing_max_tokens: number; fan_out: { tasks_per_role_per_day: number }; wip: { open_tasks_per_role: number } } & Stages }).loop;
	const registry = loadTaskTypes();
	const tasks = taskControl({
		pool: p.control,
		registry,
		policy: loop.ladder,
		briefingCap: loop.briefing_max_tokens,
		review: async () => {
			throw new Error("a seat reviews no run");
		},
		tz: "UTC",
		caps: { tasks_per_role_per_day: loop.fan_out.tasks_per_role_per_day, open_tasks_per_role: loop.wip.open_tasks_per_role },
		now: () => Date.parse(p.now()),
	});
	const ledger = await dbLedger(p.runner, [{ id: ACCOUNT, tool: "claude-code", order: 1, home: "" }], loop);
	return seats({ q: p.q, ledger, types: registry.types, entity: p.entity, now: p.now, open: (o) => tasks.open(o as never) as never, control: p.url });
}
