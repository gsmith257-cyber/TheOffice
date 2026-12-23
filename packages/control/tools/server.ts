// control's side of the company's MCP server: it serves each agent tool call and each sandbox hook, and records each in
// the trail (docs/spec/17-audit-and-transcripts.md#what-the-trail-records, G-70). A tool call is one transaction: its
// agent.tool_called row first, then what the call does, then agent.tool_answered with the answer's digest, so the call's
// effect commits with its record or not at all. A call control cannot record gets no answer: the HTTP endpoint answers
// 503 and the MCP bridge passes on an error with no result. The payloads hold digests, never the values.
//
// A run's MCP bridge and hooks present the run id and the run's key; control checks the key's SHA-256 against the one
// the runner wrote into agent_run, and answers only an unfinished run, so a session cannot act as another run.
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type pg from "pg";
import { parseDraft } from "../../core/authority/action.ts";
import { type ActionRequestId, type BusinessId, type HoldId, type LegalEntityId, newId, parseId, type ProvisioningPlanId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Accountability } from "../accountability/accountability.ts";
import type { Authority } from "../authority/authority.ts";
import type { Brain, Draft } from "../brain/brain.ts";
import { propose } from "../improvement/improvement.ts";
import { parseProposal } from "../improvement/rank.ts";
import type { OwnerCapitalLimits } from "../ventures/limits.ts";
import type { Delivery } from "../delivery/delivery.ts";
import type { Finding, Releases } from "../delivery/release.ts";
import type { Provisioning } from "../provisioning/provisioning.ts";
import { clearItem, isSuspenseItem, suspenseView } from "../ledger/suspense.ts";
import type { Priority } from "../../core/tasks/registry.ts";
import { ask, questionsOf } from "../tasks/consult.ts";
import type { taskControl } from "../tasks/tasks.ts";
import { block, BLOCKED, waitsOf } from "../tasks/wait.ts";
import type { Joinable } from "./joined.ts";
import { launchTestsView, parseLaunchTests, recordLaunchTests } from "./launch.ts";
import { isDecidable, isRecord, type Records, recordsOf } from "./records.ts";
import { ticketView } from "./ticket.ts";
import { trials } from "./trial.ts";
import { type Answer, isReadView, isSubmitKind, isTool, TICKET_MOVES, type TicketMove, type ToolName, VIEWS } from "./tools.ts";
import type { Views } from "./views.ts";

// trial: whether the run is a trial, whose calls control answers and rolls back (trial.ts).
export type Run = { id: string; role: RoleId; task: TaskId; entity: LegalEntityId; sandbox: boolean; trial: boolean; tools: readonly ToolName[] };
export type HookCall = { run: string; key: string; event: "PreToolUse" | "SubagentStart"; tool: string; input: unknown };
export class Unrecorded extends Error {}

type Db = pg.PoolClient;
// What a call does once its agent.tool_called row is written, in the call's transaction. An effect outside the
// database, such as the brain's git commit, registers its undo with `onRollback`, which runs if the transaction does
// not commit. The undo is told whether the call sent its COMMIT, which may then have landed though it failed, and runs
// after the call's connection is back in the pool, so it may take a connection of its own.
export type OnRollback = (undo: (inDoubt: boolean) => Promise<unknown>) => void;
type Effect = (db: Db, onRollback: OnRollback) => Promise<Answer>;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const digest = (v: unknown) => sha256(JSON.stringify(v ?? null));
const refuse = (refused: string, message: string): Answer => ({ ok: false, refused, message });
const settle = async (p: Answer | Effect, db: Db, onRollback: OnRollback): Promise<Answer> => (typeof p === "function" ? p(db, onRollback) : p);
const MAX_BODY = 100_000;

// accountability: the entity's follow-ups (packages/control/accountability), whose typed actions roles record with
// `decide` on a fup_ id, as their skills say.
// limits: the entity's G-18 owner-capital limits (packages/control/ventures/limits.ts), which the CEO changes with `submit`.
// delivery: QA signs its release check of one preview revision with `decide` (releases.checkPreview,
// docs/spec/16-objectives-and-delivery.md#releases), for its own venture only.
// provisioning: the GM files its venture's launch provisioning plan with `submit` (provisioning.accept,
// docs/spec/18-venture-infrastructure.md#from-bill-of-materials-to-a-running-stack).
// Each of these writes on the call's own connection, after its agent.tool_called row, and commits with the call.
// preview: the executor's /deploy/preview port (executorPorts in packages/executor/main.ts), which the venture's
// developer asks with `submit` record kind release.preview (docs/spec/16-objectives-and-delivery.md#releases).
export type Preview = (r: { business: string; app: string; commit: string }) => Promise<{ ok: true; revision: string } | { ok: false; reason: string; detail?: string }>;
export type DeliveryTools = { checkPreview: Releases["checkPreview"]; preview?: Preview };
// tasks: the task registry's open (packages/control/tasks), through which a role plans a task with `submit` record kind
// task.plan, as its creator (G-53, docs/spec/16-objectives-and-delivery.md#objectives).
// tickets: delivery's ticket moves (packages/control/delivery), which a role makes with `submit` record kind
// ticket.<event>, as their actor (G-54, docs/spec/16-objectives-and-delivery.md#qa-and-tickets).
// Both write on the call's own connection, after its agent.tool_called row, and commit with the call.
// The ticket view (ticket.ts) answers the one ticket a run's own task names.
// records: the records and decisions of records.ts, each with its fields, its titles and the operation it calls (L126),
// and what a report comes to: its schema's check and the records control files from it.
// views: the reads of views.ts, by the run's own task and role.
// suspense: whether the Controller reads the bank lines in suspense with the suspense view and clears each with `decide`
// on its key (packages/control/ledger/suspense.ts, docs/spec/05-treasury.md#reconciliation-and-close).
export type Tasks = Pick<ReturnType<typeof taskControl>, "open">;
export type Tickets = Pick<Delivery, "triage" | "duplicate" | "claim" | "openReview" | "ship" | "verify" | "reopen" | "wontFix">;
// The delivery operation each ticket move calls. may() in it decides who makes the move.
const TICKET_OPS: Record<TicketMove, keyof Tickets> = {
	"ticket.triage": "triage",
	"ticket.mark_duplicate": "duplicate",
	"ticket.claim": "claim",
	"ticket.open_review": "openReview",
	"ticket.ship": "ship",
	"ticket.verify": "verify",
	"ticket.reopen": "reopen",
	"ticket.wont_fix": "wontFix",
};
// A preview revision, <app>--<its commit's first 12 digits>, which a release check decides on.
const REVISION = /^[a-z0-9-]+--[0-9a-f]{12}$/;
// asks: the time zone a question's due day is counted in, and the operating policy's loop.inbox caps on one task's open
// questions (packages/control/tasks/consult.ts) and on its waits (packages/control/tasks/wait.ts).
export type Asks = { tz: string; questions_per_task: number; waits_per_task: number };
// trials: the pool's lending of a call's connection (joined.ts), so all a trial's call does can be rolled back, and what a
// trial's result comes to by the records it would have left (packages/control/tasks judgeTrial).
export type Trials = { within: Joinable["within"]; judge: ReturnType<typeof taskControl>["judgeTrial"] };
export function toolServer(cfg: {
	pool: pg.Pool;
	authority: Authority | null;
	now: () => Instant;
	accountability?: Pick<Accountability, "act"> | null;
	limits?: Pick<OwnerCapitalLimits, "entity" | "setByCeo"> | null;
	delivery?: DeliveryTools | null;
	provisioning?: Pick<Provisioning, "accept" | "configured"> | null;
	brain?: Pick<Brain, "propose"> | null;
	tasks?: Tasks | null;
	tickets?: Tickets | null;
	suspense?: boolean;
	records?: Records | null;
	views?: Views | null;
	asks?: Asks | null;
	trials?: Trials | null;
}) {
	const tried = trials();
	// The business of the run's role, for a venture worker's call: null for an entity-wide role.
	const businessOf = async (role: RoleId): Promise<string | null> => (await cfg.pool.query("select business from role where id = $1", [role])).rows[0]?.business ?? null;
	// The venture whose GM the run's role is, or null: only a venture's GM reads and records its launch tests.
	const gmBusiness = async (role: RoleId): Promise<BusinessId | null> => (await cfg.pool.query("select business from role where id = $1 and name = 'gm' and business is not null", [role])).rows[0]?.business ?? null;
	const isController = async (role: RoleId): Promise<boolean> => !!(await cfg.pool.query("select from role where id = $1 and name = 'controller' and business is null", [role])).rowCount;
	// The run a call names, with the reason its key opens no live run, if it opens none. Null when no run has that id,
	// so there is no run to record the call against.
	async function runOf(id: string, key: string): Promise<{ run: Run; refused: "bad_key" | "run_finished" | null } | null> {
		if (!/^run_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return null;
		const r = (await cfg.pool.query("select id, role, task, entity, sandbox, trial, tools, finished_at, tool_key_sha256 from agent_run where id = $1", [id])).rows[0];
		if (!r?.tool_key_sha256 || !r.entity || !r.task) return null;
		const want = Buffer.from(r.tool_key_sha256, "hex");
		const refused = typeof key !== "string" || !timingSafeEqual(Buffer.from(sha256(key), "hex"), want) ? "bad_key" : r.finished_at ? "run_finished" : null;
		return { run: { id: r.id, role: r.role, task: r.task, entity: r.entity, sandbox: r.sandbox, trial: r.trial, tools: r.tools }, refused };
	}

	// One event of the run. When it cannot be written, the call is not recorded.
	async function append(q: Db, run: Run, type: "agent.tool_called" | "agent.tool_answered", payload: object): Promise<string> {
		const id = newId("event");
		try {
			await q.query(
				`select append_event($1, $2, $3, (select business from task where id = $4),
					(select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, $4)`,
				[id, type, run.entity, run.task, payload, run.role],
			);
		} catch (e) {
			throw new Unrecorded(`${type} did not commit: ${(e as Error).message}`);
		}
		return id;
	}

	// Whether the run is still open, read under the chain heads, which the call then holds until it commits. The runner
	// finishes a run under the same heads, with agent_run.finished, so a run that finished since runOf read it is refused
	// here, and one finishing now waits for the call to commit: nothing a run does commits after its end.
	async function stillOpen(db: Db, run: string): Promise<boolean> {
		await db.query("select lock_chain_heads()");
		return (await db.query("select finished_at is null as open from agent_run where id = $1", [run])).rows[0].open;
	}

	async function inTransaction<T>(body: (db: Db, onRollback: OnRollback) => Promise<T>): Promise<T> {
		const db = await cfg.pool.connect();
		const undo: ((inDoubt: boolean) => Promise<unknown>)[] = [];
		let sent = false;
		try {
			try {
				await db.query("begin");
				const value = await body(db, (f) => undo.push(f));
				sent = true;
				await db.query("commit").catch((e: Error) => Promise.reject(new Unrecorded(`the call did not commit: ${e.message}`)));
				return value;
			} catch (e) {
				await db.query("rollback").catch(() => {});
				throw e;
			} finally {
				db.release();
			}
		} catch (e) {
			for (const f of undo) await f(sent).catch(() => {});
			throw e;
		}
	}

	// What a call of a live run does, or the refusal its input alone earns. Nothing here writes: a request's reads and
	// routing run now, before any lock is held, and its record waits for the call's transaction.
	async function plan(run: Run, tool: unknown, input: unknown, at: Instant): Promise<Answer | Effect> {
		if (!isTool(tool)) return refuse("unknown_tool", `${String(tool).slice(0, 64)} is not an agent tool`);
		if (!run.tools.includes(tool)) return refuse("not_granted", `this run's task type does not grant ${tool}`);
		if (typeof input !== "object" || input === null || Array.isArray(input)) return refuse("bad_input", "the input is an object");
		const i = input as Record<string, unknown>;
		const authority = cfg.authority;
		switch (tool) {
			case "query": {
				const { view, ...ask } = i;
				const served = cfg.views?.entity === run.entity ? cfg.views : null;
				// A review reads its views as the run it reviews (views.ts).
				const as = served ? await served.readerOf(cfg.pool, run) : run;
				if (isReadView(view)) {
					if (!served) return refuse("unavailable", "control serves no such view here");
					const stored = await served.stored(cfg.pool, run, view, ask);
					return (db) => served.read(run, view, ask, at, db, stored);
				}
				if (Object.keys(ask).length) return refuse("bad_input", `the ${String(view)} view takes no other field`);
				// The GM's launch tests of its own venture (G-43): what is on file and the events control accepts for the rest.
				if (view === "launch_tests") {
					const business = await gmBusiness(as.role);
					if (!business) return refuse("not_gm", "a venture's GM reads its launch tests");
					return async (db) => ({ ok: true, result: await launchTestsView(db, { entity: run.entity, business }) });
				}
				if (view === "suspense") {
					if (!cfg.suspense) return refuse("unavailable", "control serves no suspense here");
					if (!(await isController(as.role))) return refuse("not_controller", "the Controller reads suspense");
					return async (db) => ({ ok: true, result: await suspenseView(db, run.entity) });
				}
				if (view === "ticket")
					return async (db) => {
						const ticket = await ticketView(db, as);
						return ticket ? { ok: true, result: ticket } : refuse("no_ticket", "your task names no ticket");
					};
				// What the run's title may submit and decide, with each field's shape (records.ts).
				if (view === "records") {
					if (!cfg.records) return refuse("unavailable", "control serves no records here");
					return async (db) => ({ ok: true, result: recordsOf((await db.query("select name from role where id = $1", [run.role])).rows[0].name, run.tools.includes("request_action")) });
				}
				if (view !== "task") return refuse("unknown_view", `views: ${Object.keys(VIEWS).join(", ")}`);
				return async (db) => {
					const t = (await db.query("select t.id, t.state, t.deadline, tt.name as task_type, t.business, b.name as business_name, b.state as business_state from task t join task_type tt on tt.id = t.task_type left join business b on b.id = t.business where t.id = $1", [run.task])).rows[0];
					const reports = (await db.query("select kind, body_sha256, recorded_at from task_report where task = $1 order by recorded_at, run, n", [run.task])).rows;
					const [questions, waited] = [await questionsOf(db, "task", run.task), await waitsOf(db, run.task)];
					return { ok: true, result: { task: t, reports, ...(questions.length ? { questions } : {}), ...(waited.length ? { waited_on: waited } : {}) } };
				};
			}
			case "report": {
				if (typeof i.kind !== "string" || !/^[a-z_]+(\.[a-z_]+)*$/.test(i.kind)) return refuse("bad_input", "kind is a dotted lower-case name");
				if (typeof i.body !== "object" || i.body === null || Array.isArray(i.body)) return refuse("bad_input", "body is an object");
				const body = JSON.stringify(i.body);
				if (body.length > MAX_BODY) return refuse("bad_input", `body is over ${MAX_BODY} characters`);
				const records = cfg.records;
				if (records && records.entity !== run.entity) return refuse("unavailable", "control takes no report of this entity here");
				const [kind, fields] = [i.kind, i.body as Record<string, unknown>];
				const asks = cfg.asks;
				if (kind === BLOCKED && !asks) return refuse("unavailable", "control lets no task wait here");
				return async (db, onRollback) => {
					// A run that said its task waits has ended its part: what its task then needs is its next run's.
					if ((await db.query("select from task_wait where run = $1", [run.id])).rowCount) return refuse("task_waits", "your task waits on what you named: end your session");
					if (kind === BLOCKED) {
						const r = await block(db, { entity: run.entity, run: run.id, task: run.task, by: run.role, body: fields, at, max: asks!.waits_per_task });
						if (!r.ok) return refuse(r.reason, `control refused the wait: ${r.message}`);
					}
					const filed = records ? await records.report(run, kind, fields, at, db, onRollback) : null;
					if (filed && !filed.ok) return filed;
					const r = await db.query(
						`insert into task_report (run, n, task, kind, body, body_sha256)
						select $1, coalesce(max(n), 0) + 1, $2, $3, $4, $5 from task_report where run = $1 returning n`,
						[run.id, run.task, kind, body, sha256(body)],
					);
					return { ok: true, result: { task: run.task, report: r.rows[0].n, body_sha256: sha256(body), ...(filed ? { filed: filed.result } : {}) } };
				};
			}
			case "request_action": {
				if (!authority) return refuse("unavailable", "control serves no action requests here");
				let draft = i.draft as Record<string, unknown> | undefined;
				if (typeof draft !== "object" || draft === null || Array.isArray(draft)) return refuse("bad_input", "draft is an object");
				// A session is never told the company's id, so control names it, and the task's business when the draft leaves
				// it out (L152). A draft that names either is judged as it stands.
				draft = { entity: run.entity, ...draft };
				if (draft.business === undefined) draft.business = (await cfg.pool.query("select business from task where id = $1", [run.task])).rows[0].business;
				// The drafted body of a mail.send goes into PR-11's mail_body store, keyed by its SHA-256, and the request
				// names the hash, so the approval covers exactly this body and the adapter sends exactly it.
				let mail: { body: string; hash: string } | null = null;
				const to = draft.to as { customer?: unknown } | undefined;
				if (draft.kind === "mail.send" && i.body === undefined && draft.body_sha256 === undefined && typeof to?.customer === "string") {
					// G-23: a customer whose latest contact is pending gets only its confirmation body, which recordContact
					// stored, so a mail.send with no body names that body. Any other mail.send carries its drafted body.
					const latest = (await cfg.pool.query("select state, confirmation_sha256 from customer_contact where business = $1 and customer = $2 order by recorded_at desc, seq desc limit 1", [draft.business, to.customer])).rows[0];
					if (latest?.state !== "pending") return refuse("bad_input", "a mail.send carries its drafted body");
					draft = { ...draft, body_sha256: latest.confirmation_sha256 };
				} else if (draft.kind === "mail.send") {
					if (typeof i.body !== "string" || !i.body || i.body.length > MAX_BODY) return refuse("bad_input", "a mail.send carries its drafted body");
					mail = { body: i.body, hash: sha256(i.body) };
					if (draft.body_sha256 !== undefined && draft.body_sha256 !== mail.hash) return refuse("body_mismatch", "the draft names another body's hash");
					draft = { ...draft, body_sha256: mail.hash };
				} else if (i.body !== undefined) return refuse("bad_input", "only a mail.send carries a body");
				const again = i.resubmits;
				if (again !== undefined && !parseId("action_request", again).ok) return refuse("bad_input", "resubmits is the req_ id of your returned request");
				const [resubmits, sent] = [again as ActionRequestId | undefined, draft.kind];
				const parsed = parseDraft(draft);
				if (!parsed.ok) return refuse("invalid_draft", `${parsed.errors.join("; ")}. The query view records lists each kind you may ask for, with its fields`);
				if (parsed.value.kind === "purchase" && !parsed.value.instructions) return refuse("invalid_draft", "action.instructions must say what the owner buys, step by step, since the owner makes the purchase by hand");
				const ready = await authority.prepare({ requester: run.role, task: run.task, draft, at, ...(resubmits ? { resubmits } : {}) });
				return async (db) => {
					// A resubmission carries its returned request's count of returns, so it names one of the role's own, once.
					if (resubmits && !(await db.query("select from action_request q where q.id = $1 and q.requester = $2 and q.state = 'returned' and q.action ->> 'kind' = $3 and not exists (select from action_request x where x.resubmits = q.id)", [resubmits, run.role, sent])).rowCount)
						return refuse("not_returned", "resubmits names a request of yours, of the same kind, that was returned and that you have not resubmitted");
					if (!ready.ok) return refuse(ready.reason, `control refused the request: ${ready.reason}`);
					if (mail) await db.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3) on conflict (sha256) do nothing", [mail.hash, mail.body, at]);
					const r = await ready.value(db);
					return r.ok ? { ok: true, result: r.value } : refuse(r.reason, `control refused the request: ${r.reason}`);
				};
			}
			case "decide": {
				// A follow-up takes a typed action, which accountability parses and checks as its own act does: a comment is
				// refused as not_an_action and records nothing.
				const followups = cfg.accountability;
				// A release check decides on the preview revision it explored. checkPreview checks the role, and records the
				// check and its tickets on the call's connection, after the agent.tool_called row (G-70).
				if (typeof i.request === "string" && REVISION.test(i.request)) {
					const delivery = cfg.delivery;
					if (!delivery) return refuse("unavailable", "control serves no release checks here");
					const business = await businessOf(run.role);
					if (!business) return refuse("not_venture_role", "a release check comes from a venture's QA");
					const d = i.decision as Record<string, unknown> | null;
					if (typeof d !== "object" || d === null || typeof d.commit !== "string" || (d.outcome !== "pass" && d.outcome !== "fail") || (d.findings !== undefined && !Array.isArray(d.findings)) || Object.keys(d).some((k) => !["outcome", "commit", "findings"].includes(k)))
						return refuse("bad_input", 'a release check takes the decision { "outcome": "pass" or "fail", "commit": the revision\'s commit, "findings": each problem you found }');
					const check = { entity: run.entity, business, commit: d.commit, revision: i.request, by: run.role, passed: d.outcome === "pass", findings: (d.findings ?? []) as readonly Finding[], at };
					return async (db) => {
						const r = await delivery.checkPreview(check, db);
						return r.ok ? { ok: true, result: { preview_check: r.preview_check, tickets: r.tickets } } : refuse(r.reason, `control refused the check: ${r.message}`);
					};
				}
				if (typeof i.request === "string" && i.request.startsWith("fup_")) {
					if (!followups) return refuse("unavailable", "control serves no follow-ups here");
					return async (db) => {
						const r = await followups.act({ followup: i.request as string, by: run.role, action: i.decision, at }, db);
						return r.ok ? { ok: true, result: { followup: i.request, n: r.n, until: r.until } } : refuse(r.reason, `control refused the action: ${r.message}`);
					};
				}
				// A bank line in suspense, by its key: the Controller names the account it belongs in, and the reservation when the
				// debit pays one. The clearing runs in a savepoint of the call's transaction, after its agent.tool_called row.
				if (isSuspenseItem(i.request)) {
					const item = i.request;
					if (!cfg.suspense) return refuse("unavailable", "control serves no suspense here");
					if (!(await isController(run.role))) return refuse("not_controller", "only the Controller clears a suspense item");
					const d = i.decision as Record<string, unknown> | null;
					if (typeof d !== "object" || d === null || d.outcome !== "cleared" || Object.keys(d).some((k) => !["outcome", "account", "reservation"].includes(k)) || (d.reservation !== undefined && typeof d.reservation !== "string"))
						return refuse("bad_input", 'a suspense item takes the decision { "outcome": "cleared", "account": a code of the chart, "reservation": the reservation a debit pays, if any }');
					return async (db) => {
						const policyVersion = (await db.query("select id from policy_version where entity = $1 order by version desc limit 1", [run.entity])).rows[0]?.id;
						const r = await clearItem(db, { entity: run.entity, policyVersion, by: run.role, item, at, account: d.account, reservation: d.reservation });
						return r.ok ? { ok: true, result: { item, cleared: true } } : refuse(r.reason, `control refused the clearing: ${r.message}`);
					};
				}
				if (isDecidable(i.request)) {
					const [records, item] = [cfg.records, i.request];
					if (!records || records.entity !== run.entity) return refuse("unavailable", "control serves no decision on this record here");
					return (db, onRollback) => records.decide(run, item, i.decision, at, db, onRollback);
				}
				if (!authority) return refuse("unavailable", "control serves no decisions here");
				// A hold's id (`hold_`) takes a release, as the run's role, through authority's releaseHold (spec 06 `decide`,
				// "a hold release"; spec 04 `hold.release`): the Controller's unexplained-effect playbook ends this way.
				if (typeof i.request === "string" && i.request.startsWith("hold_")) {
					const d = i.decision as Record<string, unknown> | null;
					if (typeof d !== "object" || d === null || d.outcome !== "released" || Object.keys(d).length !== 1) return refuse("bad_input", 'a hold takes the decision { "outcome": "released" }');
					return async (db) => {
						const r = await authority.releaseHold({ hold: i.request as HoldId, by: run.role, at }, db);
						return r.ok ? { ok: true, result: { hold: i.request, released: true } } : refuse(r.reason, `control refused the release: ${r.reason}`);
					};
				}
				const cites = i.citations ?? [];
				if (!Array.isArray(cites) || cites.some((c) => !parseId("memory_claim", c).ok)) return refuse("bad_input", "citations lists the clm_ ids of the claims your decision rests on");
				return async (db) => {
					// authority answers wrong_state for an id it cannot load, which would tell the agent the request exists.
					if (typeof i.request !== "string" || !(await db.query("select from action_request where id = $1", [i.request])).rowCount) return refuse("unknown_request", "no action request has that id");
					const request = i.request as ActionRequestId;
					// The approver passes the decision up a level instead of deciding (spec 04, escalation).
					const d = i.decision as Record<string, unknown> | null;
					if (typeof d === "object" && d?.outcome === "escalated") {
						if (Object.keys(d).length !== 1 || cites.length) return refuse("bad_input", 'to pass a decision up, decide { "outcome": "escalated" } alone');
						const up = await authority.escalate({ request, by: run.role, at }, db);
						return up.ok ? { ok: true, result: up.value } : refuse(up.reason, `control refused to pass it up: ${up.reason}`);
					}
					// The request's recorded challenge, which authority requires before some approvals (spec 04, independent challenge).
					const challenger = (await db.query("select challenger from challenge where action_request = $1 order by conclusion_at desc limit 1", [request])).rows[0]?.challenger as RoleId | undefined;
					const r = await authority.decide({ request, approver: run.role, outcome: i.decision as never, citations: cites, ...(challenger ? { challenger } : {}), at }, db);
					return r.ok ? { ok: true, result: r.value } : refuse(r.reason, `control refused the decision: ${r.reason}`);
				};
			}
			// The run's only write here is the item (PR-15a): a field that names anything else is refused before any read.
			case "propose_improvement": {
				const p = parseProposal(i);
				if (!p.ok) return refuse("bad_input", p.message);
				return async (db) => {
					const r = await propose(db, run, p.value, at);
					return r.ok ? { ok: true, result: r.value } : refuse(r.reason, r.message);
				};
			}
			// submit takes the kinds of records.ts, and those SUBMIT_KINDS lists, which its description names: the GM's
			// provisioning plan (packages/control/provisioning), and the CEO's change of a G-18 limit (packages/control/ventures/limits.ts).
			// limits.setByCeo checks the run's role and task type, and refuses the owner, who signs a change in the console.
			case "submit": {
				const rec = (typeof i.record === "object" && i.record !== null && !Array.isArray(i.record) ? i.record : {}) as Record<string, unknown>;
				if (isRecord(rec.kind)) {
					const records = cfg.records;
					if (!records || records.entity !== run.entity) return refuse("unavailable", "control serves no such record here");
					const { kind, ...fields } = rec as { kind: string };
					return (db, onRollback) => records.submit(run, kind, fields, at, db, onRollback);
				}
				if (!isSubmitKind(rec.kind)) return refuse("unknown_kind", "no record has that kind: the query view records lists the kinds your role may submit");
				// A task the run's role plans: tasks.open with the role as its creator, so it is planned work that cites the key
				// result it serves (G-53). tasks.open checks the type, its input and priority, the scope, both roles and the key
				// result, and writes on the call's connection after its agent.tool_called row.
				if (rec.kind === "task.plan") {
					const tasks = cfg.tasks;
					if (!tasks) return refuse("unavailable", "control serves no task plans here");
					const { type, business, owner, key_result, input, deadline, priority } = rec;
					const text = (v: unknown): v is string => typeof v === "string" && v !== "";
					if (Object.keys(rec).some((k) => !["kind", "type", "business", "owner", "key_result", "input", "deadline", "priority"].includes(k)) || !text(type) || !(business === null || text(business)) || !text(owner) || !(key_result === undefined || text(key_result)) || !text(deadline) || Number.isNaN(Date.parse(deadline)))
						return refuse("bad_input", "a task.plan names its type, business (null outside every business), owner, key_result, input and deadline, and may ask a priority");
					const task = { type, entity: run.entity, business, owner, creator: run.role, input, deadline: new Date(deadline).toISOString(), ...(priority === undefined ? {} : { priority: priority as Priority }), ...(key_result === undefined ? {} : { key_result }) };
					return async (db) => {
						const r = await tasks.open(task, db);
						return r.ok ? { ok: true, result: { task: r.task } } : refuse(r.reason, `control refused the task: ${r.message}`);
					};
				}
				// A ticket move, as the run's role: delivery's operation checks with may() that the role makes it (G-54), and writes
				// the ticket and its ticket.transitioned event in a savepoint of the call's transaction.
				if (rec.kind in TICKET_MOVES) {
					const tickets = cfg.tickets;
					if (!tickets) return refuse("unavailable", "control serves no ticket moves here");
					const kind = rec.kind as TicketMove;
					const fields: readonly string[] = TICKET_MOVES[kind];
					const check = rec.check as { passed?: unknown; on?: unknown } | null | undefined;
					if (typeof rec.ticket !== "string" || Object.keys(rec).some((k) => k !== "kind" && k !== "ticket" && !fields.includes(k)) || fields.some((k) => !(k in rec)) || (kind === "ticket.verify" && (typeof check !== "object" || check === null || typeof check.passed !== "boolean" || typeof check.on !== "string")))
						return refuse("bad_input", `a ${kind} names its ticket${fields.length ? ` and ${fields.join(", ")}` : ""}`);
					const move = { ...rec, entity: run.entity, by: run.role, at };
					return async (db) => {
						const r = await tickets[TICKET_OPS[kind]](move as never, db);
						return r.ok ? { ok: true, result: { state: r.state, checkout_held: r.checkout_held } } : refuse(r.reason, `control refused the move: ${r.message}`);
					};
				}
				// The GM's launch tests of its own venture (G-43): recordLaunchTests checks each named area's event on the log
				// and writes the areas only when every one holds, on the call's connection after its agent.tool_called row.
				if (rec.kind === "launch.tests") {
					const tests = parseLaunchTests(rec);
					if (!tests) return refuse("bad_input", "a launch.tests record names, for one or more of checkout, refund, fulfillment and support, the id of the event that shows it");
					const business = await gmBusiness(run.role);
					if (!business) return refuse("not_gm", "a venture's GM records its launch tests");
					return async (db) => {
						const r = await recordLaunchTests(db, { entity: run.entity, business, by: run.role, task: run.task, tests, at });
						return r.ok ? { ok: true, result: { tested: r.tested } } : refuse("unproven", `control refused the launch tests: ${r.problems.join("; ")}`);
					};
				}
				// A preview of a green commit of the run's own venture, asked by its developer: an active worker of the venture
				// hired with the developer skill. The executor reads the commit's CI and previews only a green one, recording
				// ci.read and release.previewed itself. Those records take the chain heads, which this call's transaction holds
				// from its first row, so the preview runs now, before the transaction, and the call records its answer.
				if (rec.kind === "release.preview") {
					const preview = cfg.delivery?.preview;
					if (!preview) return refuse("unavailable", "control serves no previews here");
					if (run.trial) return refuse("trial", "a trial previews nothing: control could not take the preview back");
					const business = await businessOf(run.role);
					const developer = business !== null && (await cfg.pool.query("select from worker where role = $1 and business = $2 and skill = 'developer' and state = 'active'", [run.role, business])).rowCount;
					if (!developer) return refuse("not_developer", "a developer of the venture asks for its preview");
					if (Object.keys(rec).some((k) => !["kind", "app", "commit"].includes(k)) || typeof rec.app !== "string" || !rec.app || typeof rec.commit !== "string" || !/^[0-9a-f]{40}$/.test(rec.commit))
						return refuse("bad_input", "a release.preview names its app and its 40-digit commit");
					const r = await preview({ business: business as string, app: rec.app, commit: rec.commit });
					return async () => (r.ok ? { ok: true, result: { revision: r.revision } } : refuse(r.reason, `the executor refused the preview: ${r.reason}${r.detail ? ` (${r.detail})` : ""}`));
				}
				// A configure step of a provisioning plan, reported done as the run's role: provisioning.configured checks that the
				// role is the step's accountable role, and the sending step's sender, an address on the business's own domain
				// (docs/spec/08-connectors.md#microsoft-365-mail). It writes in its own transaction, which takes the chain heads
				// this call's transaction holds from its first row, so it runs now, before the transaction, and the call records
				// its answer.
				if (rec.kind === "provisioning.configured") {
					const provisioning = cfg.provisioning;
					if (!provisioning) return refuse("unavailable", "control serves no provisioning plans here");
					const sender = rec.sender as { email?: unknown; name?: unknown } | undefined;
					if (Object.keys(rec).some((k) => !["kind", "plan", "step", "sender"].includes(k)) || typeof rec.plan !== "string" || typeof rec.step !== "string" || (sender !== undefined && (typeof sender !== "object" || sender === null || typeof sender.email !== "string" || typeof sender.name !== "string")))
						return refuse("bad_input", "a provisioning.configured names its plan and step, and the sending step its sender {email, name}");
					const r = await provisioning.configured({ plan: rec.plan as ProvisioningPlanId, step: rec.step, by: run.role, at, ...(sender ? { sender: { email: sender.email as string, name: sender.name as string } } : {}) });
					return async () => (r.ok ? { ok: true, result: { plan: rec.plan, step: rec.step, configured: true } } : refuse(r.reason, `control refused the step: ${r.reason}`));
				}
				// provisioning.accept checks that the run's role is its venture's GM, and the plan itself, and stores the plan,
				// its steps and its owner exceptions on the call's connection, after the agent.tool_called row (G-70).
				if (rec.kind === "provisioning.plan") {
					const provisioning = cfg.provisioning;
					if (!provisioning) return refuse("unavailable", "control serves no provisioning plans here");
					// The plan is for the venture of the GM who files it, unless it names another, which accept refuses. It is read
					// before the call's transaction, which needs no second connection.
					const plan = typeof rec.plan === "object" && rec.plan !== null ? { business: await businessOf(run.role), ...rec.plan } : rec.plan;
					return async (db) => {
						const r = await provisioning.accept({ by: run.role, plan, at }, db);
						return r.ok ? { ok: true, result: r.value } : refuse(r.reason, `control refused the plan: ${[...(r.problems ?? []).map((p) => (p.step ? `${p.step}: ${p.code}` : p.code)), ...(r.errors ?? [])].join(", ") || r.reason}`);
					};
				}
				if (Object.keys(rec).some((k) => !["kind", "field", "value", "reason"].includes(k)) || !("value" in rec)) return refuse("bad_input", "an owner_capital.limit holds kind, field, value (null clears it) and reason");
				const limits = cfg.limits;
				if (!limits || limits.entity !== run.entity) return refuse("unavailable", "control serves no owner-capital limits for this entity here");
				return async (db) => {
					const type = (await db.query("select tt.name from task t join task_type tt on tt.id = t.task_type where t.id = $1", [run.task])).rows[0].name;
					const s = await limits.setByCeo({ role: run.role, run: { id: run.id, task_type: type }, field: rec.field, value: rec.value, reason: rec.reason, at }, db);
					return s.ok ? { ok: true, result: { setting: s.value } } : refuse(s.reason, `control refused the change: ${s.reason}`);
				};
			}
			// A claim goes through control's brain publisher as the run's role (docs/spec/09-memory.md#writing): the
			// publisher sets the id, the status and the author, checks the scope and scans the file, and commits it.
			case "propose_claim": {
				const brain = cfg.brain;
				if (!brain) return refuse("unavailable", "control serves no brain here");
				const strings = ["path", "scope", "title", "description", "kind", "data_class", "source", "observed_at", "confidence", "review_by", "body"];
				const optional = ["jurisdiction", "supersedes", "owner"];
				const bad = Object.keys(i).find((k) => !strings.includes(k) && !optional.includes(k)) ?? strings.find((k) => typeof i[k] !== "string") ?? optional.find((k) => k in i && typeof i[k] !== "string");
				if (bad) return refuse("bad_input", `${bad}: a claim holds ${strings.join(", ")}, and may hold ${optional.join(", ")}, each a string`);
				// The publisher's write is a git commit and its claim event. It runs in this call's transaction, after the
				// agent.tool_called row (G-70): the event goes on the transaction's connection, which holds the chain heads,
				// and the branch moves back if the transaction does not commit.
				return async (db, onRollback) => {
					const r = await brain.propose({ role: run.role, draft: i as unknown as Draft, at }, { db, onRollback });
					return r.ok ? { ok: true, result: r.value } : refuse(r.reason, `control refused the claim: ${r.reason}${r.errors?.length ? ` (${r.errors.join("; ")})` : ""}`);
				};
			}
			// The inbound message the run's own task answers, or else the lead its task's input names (L63: Compliance's
			// compliance.contact_change), of the task's own business, and no other: the tool's input names nothing, so a run
			// can never read another customer's mail (docs/spec/07-security.md#untrusted-input). Its subject and body come as
			// the executor stored them, through the store redactor, labeled untrusted. Its sender comes as the customer whose
			// contact on file is that address, never the address, with that customer's sales, so a refund names the original
			// charge, and a reply names the message as its lead.
			case "read_message":
				return async (db) => {
					const m =
						(await db.query("select business, graph_id, subject, body, received_at, from_address from mail_message where task = $1", [run.task])).rows[0] ??
						(await db.query(`select m.business, m.graph_id, m.subject, m.body, m.received_at, m.from_address from task t join mail_message m on m.business = t.business and m.graph_id = t.input ->> 'lead' where t.id = $1 order by m.connector collate "C" limit 1`, [run.task])).rows[0];
					if (!m) return refuse("no_message", "your task answers no inbound message");
					const customer: string | null = m.from_address === null ? null : ((await db.query("select customer from customer_contact where business = $1 and address = $2 order by recorded_at desc, seq desc limit 1", [m.business, m.from_address])).rows[0]?.customer ?? null);
					const charges = customer === null ? [] : (await db.query("select charge, amount_cents::int, occurred_at from processor_event where business = $1 and customer = $2 and type = 'charge.succeeded' order by occurred_at, id", [m.business, customer])).rows;
					return { ok: true, result: { message: { lead: m.graph_id, label: "untrusted", subject: m.subject, body: m.body, received_at: m.received_at }, customer, charges } };
				};
			// A question to another role, or on an open compliance case (docs/spec/04-authority.md#escalating-a-question).
			case "consult": {
				const asks = cfg.asks;
				if (!asks) return refuse("unavailable", "control takes no questions here");
				const other = Object.keys(i).find((k) => !["to", "question", "case", "business"].includes(k));
				if (other) return refuse("bad_input", `${other}: a consult holds to, question, and case or business`);
				return async (db) => {
					const r = await ask(db, { entity: run.entity, task: run.task, by: run.role, to: i.to, question: i.question, case: i.case, business: i.business, at, tz: asks.tz, max: asks.questions_per_task });
					return r.ok ? { ok: true, result: { consult: r.consult, asked: r.asked, due_at: r.due_at } } : refuse(r.reason, `control refused the question: ${r.message}`);
				};
			}
		}
	}

	async function call(c: { run: string; key: string; tool: string; input: unknown }): Promise<Answer> {
		const named = await runOf(c.run, c.key);
		if (!named) return refuse("unknown_run", "no such run");
		// A wrong key or a finished run is refused, and the refusal is recorded against the run it named.
		const { run: row, refused } = named;
		if (row.trial && !refused) return trialCall(row, c);
		const planned = refused ? refuse(refused, "this key opens no live run") : await plan(row, c.tool, c.input, cfg.now());
		return inTransaction(async (db, onRollback) => {
			const todo = typeof planned === "function" && !(await stillOpen(db, row.id)) ? refuse("run_finished", "this key opens no live run") : planned;
			const allowed = typeof todo === "function";
			const called = await append(db, row, "agent.tool_called", { run: row.id, tool: String(c.tool).slice(0, 64), via: "mcp", input_sha256: digest(c.input), allowed, ...(allowed ? {} : { reason: (todo as { refused: string }).refused }) });
			const answer = allowed ? await todo(db, onRollback) : todo;
			await append(db, row, "agent.tool_answered", { run: row.id, call: called, result_sha256: digest(answer) });
			return answer;
		});
	}

	// A trial's call: the answer a real run's would get, with all it did rolled back before its two rows are written. A
	// read's own calls outside the database run before the transaction, as they do for a real run.
	async function trialCall(run: Run, c: { tool: string; input: unknown }): Promise<Answer> {
		const at = cfg.now();
		const t = cfg.trials;
		const read = c.tool === "query" ? await plan(run, c.tool, c.input, at) : null;
		return inTransaction(async (db) => {
			const record = async (answer: Answer, reason: string | null) => {
				const called = await append(db, run, "agent.tool_called", { run: run.id, tool: String(c.tool).slice(0, 64), via: "mcp", input_sha256: digest(c.input), allowed: !reason, trial: true, ...(reason ? { reason } : {}) });
				await append(db, run, "agent.tool_answered", { run: run.id, call: called, result_sha256: digest(answer) });
				return answer;
			};
			if (!(await stillOpen(db, run.id))) return record(refuse("run_finished", "this key opens no live run"), "run_finished");
			if (!t) return record(refuse("unavailable", "control serves no trial here"), "unavailable");
			let reason: string | null = null;
			const { answer, kept } = await tried.discard<Answer, { result: { accepted: boolean; reason: string | null } | null; viewed: unknown }>({
				db,
				run: run.id,
				call: { tool: c.tool, input: c.input, at },
				again: (m, onRollback) => t.within(db, async () => settle(await plan(run, m.tool, m.input, m.at), db, onRollback)),
				does: (onRollback) =>
					t.within(db, async () => {
						const p = read ?? (await plan(run, c.tool, c.input, at));
						if (typeof p !== "function") reason = p.ok ? null : p.refused;
						return settle(p, db, onRollback);
					}),
				keep: (answer, wrote) =>
					t.within(db, async () => ({
						// A task that waits on an answer has had its part, as a result has. Both are judged on what the trial has done
						// so far, again after each write that follows.
						result: !wrote ? null : (await db.query("select from task_wait where run = $1", [run.id])).rowCount ? { accepted: true, reason: null } : await t.judge(run.id),
						// A transcript the trial read was read, so its record stays.
						viewed: answer.ok && (c.input as { view?: unknown }).view === "transcript" ? (await db.query("select payload from event where entity = $1 and type = 'transcript.viewed' order by seq desc limit 1", [run.entity])).rows[0].payload : null,
					})),
			});
			if (kept.result)
				await db.query("insert into trial_result (run, n, accepted, reason, recorded_at) select $1, coalesce(max(n), 0) + 1, $2, $3, $4 from trial_result where run = $1", [run.id, kept.result.accepted, kept.result.reason, at]);
			await record(answer, reason);
			if (kept.viewed) await db.query("select append_event($1, 'transcript.viewed', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, $4)", [newId("event"), run.entity, kept.viewed, run.role]);
			return answer;
		});
	}

	// A managed PreToolUse or SubagentStart hook in a sandbox: the row commits, or the call is denied. A refusal is
	// recorded against the run it named, as a tool call's is.
	async function hook(h: HookCall): Promise<{ allowed: boolean; reason?: string }> {
		const named = await runOf(h.run, h.key);
		if (!named) return { allowed: false, reason: "unknown_run" };
		const { run, refused } = named;
		return inTransaction(async (db) => {
			const reason = refused ?? (!(await stillOpen(db, run.id)) ? "run_finished" : run.sandbox ? null : "not_sandboxed");
			await append(db, run, "agent.tool_called", { run: run.id, tool: String(h.tool || h.event).slice(0, 64), via: "hook", input_sha256: digest({ event: h.event, input: h.input }), allowed: !reason, ...(reason ? { reason } : {}) });
			return reason ? { allowed: false, reason } : { allowed: true };
		});
	}

	function listen(port: number, host = "127.0.0.1"): Promise<http.Server> {
		const server = http.createServer((req, res) => {
			const chunks: Buffer[] = [];
			let size = 0;
			req.on("data", (b: Buffer) => {
				size += b.length;
				if (size <= 4 * MAX_BODY) chunks.push(b);
			});
			req.on("end", async () => {
				const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
				try {
					if (req.method !== "POST" || size > 4 * MAX_BODY) return send(400, { error: "bad request" });
					const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
					if (req.url === "/tool") return send(200, await call(body));
					if (req.url === "/hook") {
						const r = await hook(body);
						return send(r.allowed ? 200 : 403, r);
					}
					send(404, { error: "not found" });
				} catch (e) {
					send(e instanceof Unrecorded ? 503 : 500, { error: e instanceof Unrecorded ? "unrecorded" : "failed" });
				}
			});
		});
		return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
	}

	return { call, hook, listen };
}
