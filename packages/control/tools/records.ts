// The internal records and decisions a role makes through `submit` and `decide`
// (docs/spec/06-agents-and-models.md#runtime-contract), each as one row: its fields, the titles that make it, and the
// operation of control it calls. The operation keeps every rule of its own, such as whose venture it is; this table
// holds only what an agent may ask and in what shape. Each runs on the tool call's own connection (joined.ts), so it
// commits with the call's agent.tool_called row or not at all (G-70).
import type pg from "pg";
import { ACTION_KINDS, type RoleTitle } from "../../core/authority/kinds.ts";
import { COVERABLE, STANDING_MAX_DAYS } from "../../core/authority/standing.ts";
import { type AgentRunId, type BusinessId, ID_PREFIXES, type IdKind, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import { DEPARTMENTS, LEVELS } from "../../core/objectives/objectives.ts";
import { badReport, type Registry, typeNamed } from "../../core/tasks/registry.ts";
import { type Schema, validate } from "../../core/tasks/schema.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { CATEGORIES } from "../../core/treasury/policy.ts";
import { type Kind, KINDS as LIBRARY_KINDS, TAGGED, tagFile } from "../../core/library/library.ts";
import { templateSha } from "../../core/infra/plan.ts";
import { BREAKS, KINDS as TICKET_KINDS, SEVERITIES, SOURCES } from "../../core/tickets/tickets.ts";
import { ventureLifecycle, type VentureEvent, type VentureRow } from "../../core/ventures/lifecycle.ts";
import { CITING, citable, recordCitation } from "../../audit/transcripts.ts";
import type { Authority } from "../authority/authority.ts";
import { proposeStanding } from "../authority/standing.ts";
import type { Brain } from "../brain/brain.ts";
import { ACTS } from "../brain/claim.ts";
import { CaseRefused, decideTerms, openCase, referCase, reopenCase } from "../compliance/cases.ts";
import { refundCountryCases } from "../compliance/country.ts";
import { checkOffer, fileOffer } from "../compliance/launch.ts";
import { LAUNCH } from "../compliance/playbook.ts";
import type { Delivery } from "../delivery/delivery.ts";
import type { Infra } from "../infra/infra.ts";
import { filled, type StackSettings } from "../infra/stack.ts";
import { type Library, PLAYBOOKS, TEXTS, textSha } from "../library/library.ts";
import { loadLibrary } from "../compliance/library.ts";
import * as connectors from "../provisioning/connectors.ts";
import type { Provisioning } from "../provisioning/provisioning.ts";
import { draftCapitalMemo, fileCapitalMemo } from "../research/capital.ts";
import { challengePitch, decideFunding, filePitch, incubate, type IncubatePolicy, type ManifestOf, OUTCOMES, reviewReadiness } from "../research/incubate.ts";
import { type Ctx, moveIdea, registerExperiment } from "../research/research.ts";
import { ASSUMPTIONS, fileEvidencePack, fileIdeaCard, fileModelRecord, filePatternCard, fileSimulationReport, gradeExperiment, type Holdbacks, overrideBudget, overrideOwnerMinutes, submitSimulation } from "../research/team.ts";
import type { Staffing } from "../staffing/staffing.ts";
import { answer, escalate } from "../tasks/consult.ts";
import { REVIEWS_INCIDENTS } from "../tasks/inbox.ts";
import type { taskControl } from "../tasks/tasks.ts";
import { within } from "../treasury/treasury.ts";
import type { ventures } from "../ventures/ventures.ts";
import { CHANGE_PLAN, draftsOf, PACKETS, plansOf } from "./drafts.ts";
import type { Joinable } from "./joined.ts";
import { type Answer, ASKED } from "./tools.ts";

export type Caller = { id: AgentRunId | string; role: RoleId; task: TaskId; entity: LegalEntityId };
type OnRollback = (undo: (inDoubt: boolean) => Promise<unknown>) => void;
// Every operation here is built on `joined.pool`, or takes a pool and is given it.
export type RecordsConfig = {
	joined: Joinable;
	entity: LegalEntityId;
	tz: string;
	registry: Registry;
	authority: Authority;
	staffing: Staffing;
	delivery: Pick<Delivery, "propose" | "approve" | "drop" | "file" | "reviewFix">;
	library: Pick<Library, "submit" | "approve" | "withdraw" | "record">;
	ventures: Pick<ReturnType<typeof ventures>, "move" | "authorizeRecovery" | "ownerCapital">;
	infra: Pick<Infra, "submit" | "vote" | "approveIncident" | "delegate">;
	tasks: Pick<ReturnType<typeof taskControl>, "ladder" | "openAdhoc">;
	provisioning: Pick<Provisioning, "startChange" | "startPurchase" | "decide" | "cancel" | "used" | "tornDown" | "startTeardown">;
	brain: Pick<Brain, "transition"> | null;
	// The partners' manifests, each with the date the owner verified its account, read when a venture incubates.
	research: { policy: IncubatePolicy; holdbacks: Holdbacks; manifests: () => Promise<ManifestOf> };
	// The owner's hosting settings, from which control fills the variables of the stack's shipped templates (L156).
	hosting: StackSettings;
};

// Shapes ------------------------------------------------------------------------------------------------------------

// The fields are never stored under a task type, so their data class and money marks name nothing.
const text = (maxLength = 2_000): Schema => ({ type: "string", enum: null, pattern: /\S/u, maxLength, money: false, dataClass: "business_internal" });
const oneOf = (values: readonly string[]): Schema => ({ type: "string", enum: values, pattern: null, maxLength: null, money: false, dataClass: "business_internal" });
const matching = (pattern: RegExp): Schema => ({ type: "string", enum: null, pattern, maxLength: 200, money: false, dataClass: "business_internal" });
const whole = (minimum: number | null = 0, maximum: number | null = null): Schema => ({ type: "integer", minimum, maximum, money: false, dataClass: "business_internal" });
const flag: Schema = { type: "boolean", dataClass: "business_internal" };
const list = (items: Schema, maxItems = 50): Schema => ({ type: "array", items, maxItems });
const shape = (required: Record<string, Schema>, optional: Record<string, Schema> = {}): Schema => ({ type: "object", properties: { ...required, ...optional }, required: Object.keys(required) });
const PREFIX = Object.fromEntries(Object.entries(ID_PREFIXES).map(([p, k]) => [k, p])) as Record<IdKind, string>;
const id = (kind: IdKind): Schema => matching(new RegExp(`^${PREFIX[kind]}_[0-7][0-9A-HJKMNP-TV-Z]{25}$`, "u"));
const either = (a: IdKind, b: IdKind): Schema => matching(new RegExp(`^(?:${PREFIX[a]}|${PREFIX[b]})_[0-7][0-9A-HJKMNP-TV-Z]{25}$`, "u"));
const day = matching(/^\d{4}-\d{2}-\d{2}$/u);
const instant = matching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u);
const commit = matching(/^[0-9a-f]{40}$/u);
// A value an operation parses whole itself, naming each field it refuses.
type Own = { own: string };
type Fields = Record<string, Schema | Own>;
const own = (what: string): Own => ({ own: what });
const isOwn = (s: Schema | Own): s is Own => "own" in s;

// A shape as an agent reads it in the `records` view.
function say(s: Schema | Own): string {
	if (isOwn(s)) return s.own;
	switch (s.type) {
		case "object":
			return `{ ${Object.entries(s.properties).map(([k, v]) => `${k}${s.required.includes(k) ? "" : "?"}: ${say(v)}`).join(", ")} }`;
		case "array":
			return `[${say(s.items)}]`;
		case "string": {
			const prefix = s.pattern && /^\^(?:\(\?:)?([a-z|]+)\)?_\[0-7\]/.exec(s.pattern.source)?.[1]?.replaceAll("|", "_ or ");
			return s.enum ? s.enum.join(" | ") : prefix ? `a ${prefix}_ id` : s.pattern === day_ ? "a day, YYYY-MM-DD" : s.pattern === commit_ ? "a commit id, 40 hexadecimal digits" : s.pattern === instant_ ? "a time, YYYY-MM-DDTHH:MM:SSZ" : "text";
		}
		case "integer":
			return s.minimum === 0 ? "a whole number, 0 or more" : "a whole number";
		case "boolean":
			return "true | false";
	}
}
const day_ = (day as Extract<Schema, { type: "string" }>).pattern;
const commit_ = (commit as Extract<Schema, { type: "string" }>).pattern;
const instant_ = (instant as Extract<Schema, { type: "string" }>).pattern;

// Rows --------------------------------------------------------------------------------------------------------------

type Refused = { ok: false; reason?: string; reasons?: readonly string[]; field?: string | null; fields?: readonly string[]; message?: string; errors?: readonly string[] };
type Done = { ok: true; value?: unknown } & Record<string, unknown>;
type Call = { x: Record<string, any>; cfg: RecordsConfig; by: Caller; business: BusinessId | null; ctx: Ctx; at: Instant; db: pg.PoolClient; onRollback: OnRollback };
type Row = { by: readonly RoleTitle[]; does: string; fields: Fields; optional?: Fields; run: (c: Call) => Promise<Done | Refused> };

const HOLDERS: readonly RoleTitle[] = ["gm", "research_lead", "controller", "compliance", "platform_lead"];
const LEADS = HOLDERS.slice(1);
const ANYONE: readonly RoleTitle[] = ["ceo", "director", "research_lead", "gm", "worker", "controller", "compliance", "independent_reviewer", "platform_lead", "qa"];
const pool = (c: Call) => c.cfg.joined.pool;
// A change plan's body with the company, whose id no session is told, and the business it is for when it names none (L152).
const withIds = (body: unknown, entity: string, business: string | null): unknown => (typeof body === "object" && body !== null && !Array.isArray(body) ? { entity, business, ...body } : body);
// And with the variables of each shipped template it names, which control works out (L156).
const planned = (c: Call, body: unknown, business: string | null) => filled(withIds(body, c.by.entity, business), c.cfg.hosting);
const refuse = (reason: string, message?: string): Refused => ({ ok: false, reason, ...(message === undefined ? {} : { message }) });

// A venture's GM holds its venture's staffing, and a department's lead its department's: neither is named by the agent.
const DEPARTMENT: Partial<Record<RoleTitle, (typeof DEPARTMENTS)[number]>> = { research_lead: "research", controller: "finance", compliance: "compliance", platform_lead: "platform" };
async function holder(c: Call) {
	if (c.business) return { kind: "venture" as const, business: c.business };
	return { kind: "department" as const, department: DEPARTMENT[await title(c)]! };
}
const title = async (c: Call): Promise<RoleTitle> => (await pool(c).query("select name from role where id = $1", [c.by.role])).rows[0].name;

// A library version's files as control pins them: an agent names a file or gives its text and never a digest, which a
// session with no shell could not work out.
function submitted(kind: string, files: unknown, x: Record<string, any>): Refused | { files: { path: string; sha256: string }[]; texts?: Record<string, string> } {
	if (TAGGED.includes(kind as Kind) || kind === "infra") {
		if (files !== undefined) return refuse("bad_input", "files: a design or code item's file is its tag, and an infra item's is its template");
		if (kind !== "infra") return { files: [tagFile(x.slug, x.version, x.commit ?? "")] };
		try {
			return { files: [{ path: "template.json", sha256: templateSha(x.template) }] };
		} catch {
			return refuse("bad_input", "template: an infra item holds one JSON template, whose numbers are whole");
		}
	}
	const texts = TEXTS.includes(kind as Kind);
	if (!Array.isArray(files) || !files.every((f) => typeof f?.path === "string" && Object.keys(f).every((k) => k === "path" || (texts && k === "text")) && (!texts || typeof f.text === "string")))
		return refuse("bad_input", `files is a list of ${texts ? "{ path, text }" : "{ path }, each under playbooks/"}`);
	if (texts) return { files: files.map((f) => ({ path: f.path, sha256: textSha(f.text) })), texts: Object.fromEntries(files.map((f) => [f.path, f.text])) };
	const templates = new Map([...loadLibrary().templates.values()].map((t) => [`${PLAYBOOKS}${t.file}`, textSha(t.text)]));
	const unknown = files.find((f) => !templates.has(f.path));
	return unknown ? refuse("bad_input", `files: ${unknown.path} is no template of the legal register, which are ${[...templates.keys()].join(", ")}`) : { files: files.map((f) => ({ path: f.path, sha256: templates.get(f.path)! })) };
}

// An operation that takes a client runs in a savepoint of the call, under the chain heads.
async function inTx<T>(c: Call, body: (db: pg.PoolClient) => Promise<T>): Promise<T> {
	const db = await pool(c).connect();
	try {
		await db.query("begin");
		await db.query("select lock_chain_heads()");
		const value = await body(db);
		await db.query("commit");
		return value;
	} catch (e) {
		await db.query("rollback");
		throw e;
	} finally {
		db.release();
	}
}
// A compliance operation throws what it refuses.
const onCase = (c: Call, body: (db: pg.PoolClient, ctx: Ctx & { tz: string }) => Promise<unknown>): Promise<Done | Refused> =>
	inTx(c, (db) => body(db, { ...c.ctx, tz: c.cfg.tz })).then(
		(value) => ({ ok: true as const, value: value ?? null }),
		(e) => (e instanceof CaseRefused ? refuse(e.reason) : Promise.reject(e)),
	);

// Who challenged, on which route and when: control reads them from the records, so no challenger states its own
// independence. The evidence is the `challenge.evidence` report this run attached before it read the proposer's
// conclusion, and the conclusion is now (docs/spec/04-authority.md#independent-challenge).
async function challenge(c: Call, proposer: { role: RoleId; at: Date }): Promise<{ ok: true; value: { evidence_at: Instant; conclusion_at: Instant; challenger_route: string; proposer_route: string; routes_available: number } } | Refused> {
	const evidence = (await pool(c).query("select min(recorded_at) as at from task_report where run = $1 and kind = 'challenge.evidence'", [c.by.id])).rows[0].at as Date | null;
	if (!evidence) return refuse("no_evidence", "report your evidence with kind challenge.evidence before you read the conclusion");
	const route = async (sql: string, values: unknown[]): Promise<string | undefined> => (await pool(c).query(sql, values)).rows[0]?.account;
	const mine = await route("select account from plan_usage where run = $1 order by reserved_at desc limit 1", [c.by.id]);
	const theirs = await route("select p.account from plan_usage p join agent_run r on r.id = p.run where r.role = $1 and r.started_at <= $2 order by r.started_at desc limit 1", [proposer.role, proposer.at]);
	if (!mine) return refuse("no_route", "no plan account is recorded for your run");
	const routes = (await pool(c).query("select count(*)::int as n from plan_account")).rows[0].n as number;
	return { ok: true, value: { evidence_at: evidence.toISOString() as Instant, conclusion_at: c.at, challenger_route: mine, proposer_route: theirs ?? "none", routes_available: Math.max(1, routes) } };
}

// The record an incident names: its business, a ticket's severity, and whether it is settled.
async function incident(c: Call): Promise<{ ok: true; business: BusinessId | null; severity: string | null; settled: boolean } | Refused> {
	const r = (
		await pool(c).query(
			`select t.business, t.severity, t.state in ('closed', 'wont_fix', 'duplicate') as settled from ticket t join business b on b.id = t.business where t.id = $1 and b.entity = $2
			union all select k.business, null, k.state = 'decided' from compliance_case k join event o on o.type = 'case.opened' and o.payload ->> 'case' = k.id where k.id = $1 and o.entity = $2 and o.payload ->> 'reason' is distinct from $3`,
			[c.x.incident, c.by.entity, LAUNCH],
		)
	).rows[0];
	if (!r) return refuse("unknown_incident");
	return c.business && r.business !== c.business ? refuse("not_your_venture") : { ok: true, ...r };
}

// One event of a record this file writes itself, by the run's role.
async function append(c: Call, type: string, business: BusinessId | null, payload: object): Promise<void> {
	await pool(c).query("select append_event($1, $2, $3, $4, $5, $6, $7)", [newId("event"), type, c.by.entity, business, c.ctx.policyVersion, payload, c.by.role]);
}
const inEntity = async (c: Call, business: string): Promise<boolean> => !!(await pool(c).query("select from business where id = $1 and entity = $2", [business, c.by.entity])).rowCount;
// The business a record names: the run's own venture, or, from a role outside every venture, one of the entity's.
async function named(c: Call): Promise<{ ok: true; business: BusinessId } | Refused> {
	const asked = c.x.business as BusinessId | undefined;
	if (c.business) return asked === undefined || asked === c.business ? { ok: true, business: c.business } : refuse("not_your_venture");
	if (asked === undefined) return refuse("bad_input", "name the business");
	return (await inEntity(c, asked)) ? { ok: true, business: asked } : refuse("unknown_business");
}

// The venture moves two roles sign (docs/spec/03-domain-model.md#venture-lifecycle): one proposes the move, and its
// verifier decides it. The moves of one signer come from the same rows.
const VENTURE_ROWS = ventureLifecycle.rows as readonly VentureRow[];
const TWO_SIGNERS = VENTURE_ROWS.filter((r) => r.signers.some(([, verifier]) => verifier !== null)).map((r) => r.event);
const DIRECTORS = VENTURE_ROWS.filter((r) => r.signers.length === 1 && r.signers[0]![0] === "director" && r.event !== "recovery_authorized").map((r) => r.event);
const signersOf = (at: 0 | 1): RoleTitle[] => [...new Set(VENTURE_ROWS.filter((r) => TWO_SIGNERS.includes(r.event)).flatMap((r) => r.signers.map((s) => s[at] as RoleTitle)))];
// A venture's director is the CEO while no director's pool holds it. The operation checks which.
const DIRECTOR = ["director", "ceo"] as const;

const REVIEWER = ["independent_reviewer"] as const;
const LEAD = ["research_lead"] as const;
const CEO = ["ceo"] as const;

export const SUBMITS: Readonly<Record<string, Row>> = {
	// Research (docs/spec/10-research-and-ventures.md#pipeline-stages)
	"idea.move": {
		by: LEAD,
		does: "move an idea to its next stage, or archive it with a reason. You never move an idea you filed a card for",
		fields: { idea: id("idea"), to: oneOf(["screen", "model", "simulate", "pitch", "archived"]) },
		optional: { reason: text() },
		run: (c) => moveIdea(pool(c), c.ctx, c.cfg.research.policy, c.x as never),
	},
	"experiment.register": {
		by: LEAD,
		does: "register the test the idea's model record proposes, which moves the idea into Test. Leave out the test's fields: control takes them from the record",
		fields: { idea: id("idea") },
		optional: { hypothesis: text(), metric: text(100), pass_at_least: whole(1), spend_ceiling_cents: whole(1), window_days: whole(1), refund_policy: text() },
		run: (c) => registerExperiment(pool(c), c.ctx, c.cfg.research.policy, { ...c.x, experiment: newId("experiment") }, c.at),
	},
	"experiment.grade": {
		by: REVIEWER,
		does: "grade a market test once its window ended. control counts the paid orders and the spend and applies the registered pass rule: your notes say what you checked, how certain the result is, and what may have skewed it",
		fields: { experiment: id("experiment"), notes: text() },
		run: (c) => gradeExperiment(pool(c), c.ctx, c.x as never, c.at),
	},
	"simulation.run": {
		by: ["worker"],
		does: "submit one run of a model record: its base run, a rerun `of` the base run, or a sensitivity run on `base` with one assumption at its low or high",
		fields: { idea: id("idea"), model: id("model_record"), mode: oneOf(["base", "rerun", "sensitivity"]) },
		optional: { of: id("simulation_run"), base: id("simulation_run"), assumption: oneOf(ASSUMPTIONS), at: oneOf(["low", "high"]) },
		run: async (c) => {
			const { idea, model, mode, ...rest } = c.x;
			const needs: string[] = { base: [], rerun: ["of"], sensitivity: ["base", "assumption", "at"] }[mode as "base" | "rerun" | "sensitivity"];
			if (needs.some((k) => !(k in rest)) || Object.keys(rest).some((k) => !needs.includes(k))) return refuse("bad_input", `a ${mode} run names ${["idea", "model", ...needs].join(", ")}`);
			return submitSimulation(pool(c), c.ctx, c.cfg.research.policy, c.cfg.research.holdbacks, { idea, model, kind: mode, ...rest } as never, c.at);
		},
	},
	"idea.override_owner_minutes": {
		by: CEO,
		does: "let an idea in Screen past the owner-time limit, with your reason",
		fields: { idea: id("idea"), reason: text() },
		run: (c) => overrideOwnerMinutes(pool(c), c.ctx, c.x as never, c.at),
	},
	"idea.override_budget": {
		by: CEO,
		does: "let an idea past the fundable figure, up to an amount, for the evidence pack or model record its launch cost comes from",
		fields: { idea: id("idea"), record: text(60), up_to_cents: whole(), reason: text() },
		run: (c) => overrideBudget(pool(c), c.ctx, c.x as never, c.at),
	},
	"pitch.file": {
		by: LEAD,
		does: "file the pitch of an idea in Pitch. A later pitch replaces it",
		fields: { pitch: own(`{ idea, name, stack_budget_cents, offer_kind, partners, readiness (a physical offer's, else null), owner_minutes, packets }, where packets holds, ${PACKETS}`) },
		run: (c) => filePitch(pool(c), c.ctx, c.x.pitch, c.at),
	},
	"pitch.challenge": {
		by: REVIEWER,
		does: "record your independent challenge of the idea's latest pitch, after your challenge.evidence report",
		fields: { idea: id("idea"), changed_outcome: flag },
		run: async (c) => {
			const p = (await pool(c).query("select filed_by, filed_at from pitch where idea = $1 and entity = $2 order by id desc limit 1", [c.x.idea, c.by.entity])).rows[0];
			if (!p) return refuse("no_pitch");
			const ch = await challenge(c, { role: p.filed_by, at: p.filed_at });
			return ch.ok ? challengePitch(pool(c), c.ctx, { ...ch.value, ...c.x }, c.at) : ch;
		},
	},
	"pitch.readiness": {
		by: ["compliance", "controller"],
		does: "review a physical offer's readiness plan, naming the adviser you consulted",
		fields: { idea: id("idea"), outcome: oneOf(["approved", "rejected"]), advisor: text(200), notes: text() },
		run: (c) => reviewReadiness(pool(c), c.ctx, c.x as never, c.at),
	},
	"idea.incubate": {
		by: CEO,
		does: "open the venture of an idea whose pitch you funded, with its tranche",
		fields: { idea: id("idea") },
		run: async (c) => incubate(pool(c), c.ctx, c.cfg.research.policy, c.x as never, await c.cfg.research.manifests(), c.at),
	},
	"capital.draft": {
		by: CEO,
		does: "have control rank your options by expected cash per dollar committed, with holding cash in the ranking. It files nothing: the capital.memo report does",
		fields: { options: own("[{ subject (an idea_ or biz_ id), commitment_cents, cases: { low, base, high: { cash_cents, probability_bps } }, max_cash_at_risk_cents, next_evidence_days, research?: { test_cost_cents, prevented_commitment_cents } }]") },
		run: async (c) => (Array.isArray(c.x.options) ? draftCapitalMemo(pool(c), c.by.entity, c.cfg.research.policy, c.x.options, c.at) : refuse("bad_input", "options is a list")),
	},

	// Requests a role challenges (docs/spec/04-authority.md#independent-challenge)
	"request.challenge": {
		by: REVIEWER,
		does: "record your independent challenge of a material request, after your challenge.evidence report",
		fields: { request: id("action_request"), changed_outcome: flag },
		run: async (c) => {
			const q = (await pool(c).query("select q.requester, (select min(at) from event e where e.type = 'action.requested' and e.payload ->> 'action_request' = q.id) as at from action_request q where q.id = $1 and q.action ->> 'entity' = $2", [c.x.request, c.by.entity])).rows[0];
			if (!q) return refuse("unknown_request");
			const ch = await challenge(c, { role: q.requester, at: q.at ?? new Date(c.at) });
			return ch.ok ? c.cfg.authority.recordChallenge({ request: c.x.request, challenge: { challenger: c.by.role, ...ch.value, changed_outcome: c.x.changed_outcome } as never }) : ch;
		},
	},

	// Staffing (docs/spec/06-agents-and-models.md#hiring-workers)
	"staffing.assign": {
		by: ["ceo", "director"],
		does: "set one route's staffing allowance for a director's pool, a venture (from a pool, or your own) or a department",
		fields: { route: text(100), amount_bps: whole() },
		optional: { director: id("role"), business: id("business"), pool: id("role"), department: oneOf(DEPARTMENTS) },
		run: async (c) => {
			const { director, business, department, pool: from, route, amount_bps } = c.x;
			if ([director, business, department].filter((v) => v !== undefined).length !== 1 || (from !== undefined && business === undefined)) return refuse("bad_input", "name one of director, business or department, and a pool only with a business");
			const target = director ? { kind: "director", director } : business ? { kind: "venture", business, ...(from ? { pool: from } : {}) } : { kind: "department", department };
			return c.cfg.staffing.assign({ by: c.by.role, target: target as never, route, amount_bps, at: c.at });
		},
	},
	"staffing.hire": {
		by: HOLDERS,
		does: "hire a worker for your venture or department inside its staffing allowance",
		fields: { skill: text(100), task_types: list(text(100)), route: text(100), allowance_bps: whole(1) },
		run: async (c) => c.cfg.staffing.hire({ ...(c.x as { skill: string; task_types: string[]; route: string; allowance_bps: number }), by: c.by.role, holder: await holder(c), at: c.at }),
	},
	"staffing.resize": {
		by: HOLDERS,
		does: "change one of your workers' weekly allowance",
		fields: { worker: id("role"), allowance_bps: whole(1) },
		run: (c) => c.cfg.staffing.resize({ ...(c.x as { worker: RoleId; allowance_bps: number }), by: c.by.role, at: c.at }),
	},
	"staffing.retire": {
		by: HOLDERS,
		does: "retire one of your workers, which returns its allowance",
		fields: { worker: id("role") },
		run: (c) => c.cfg.staffing.retire({ worker: c.x.worker as RoleId, by: c.by.role, at: c.at }),
	},
	"staffing.request": {
		by: HOLDERS,
		does: "ask for a hire or an allowance beyond your own authority. control names who decides it",
		fields: { act: oneOf(["hire", "allowance"]), route: text(100), allowance_bps: whole(1), justification: shape({ accepted_per_month: whole(), queued_tasks: whole() }), expires_at: instant },
		optional: { skill: text(100), task_types: list(text(100)) },
		run: async (c) => c.cfg.staffing.request({ ...(c.x as any), by: c.by.role, task: c.by.task, holder: await holder(c), at: c.at }),
	},
	"staffing.input": {
		by: ["controller"],
		does: "answer a staffing request that waits on the CEO or the owner with your recommendation. control adds the request's own numbers",
		fields: { request: id("staffing_request"), recommendation: oneOf(["approve", "reject"]), reason: text() },
		run: async (c) => {
			const facts = (await pool(c).query("select facts from staffing_request where id = $1 and entity = $2", [c.x.request, c.by.entity])).rows[0]?.facts;
			return facts === undefined ? refuse("unknown_request") : c.cfg.staffing.input({ by: c.by.role, request: c.x.request, input: { facts, recommendation: c.x.recommendation, reason: c.x.reason }, at: c.at });
		},
	},

	// Objectives (docs/spec/16-objectives-and-delivery.md#objectives)
	"objective.propose": {
		by: ["ceo", ...HOLDERS],
		does: "propose an objective at your own level with one to three key results, each on a registered metric. The level above approves it",
		fields: { statement: text(500), deadline: instant, key_results: list(shape({ metric: text(100), baseline: whole(null), target: whole(null), deadline: instant }), 3) },
		optional: { parent: id("objective") },
		run: async (c) => {
			const h = (await title(c)) === "ceo" ? null : await holder(c);
			const level = h === null ? LEVELS[0] : h.kind;
			return c.cfg.delivery.propose({ entity: c.by.entity, by: c.by.role, level, department: h?.kind === "department" ? h.department : null, business: c.business, parent: c.x.parent ?? null, statement: c.x.statement, deadline: c.x.deadline, key_results: c.x.key_results, at: c.at });
		},
	},

	// Ventures (docs/spec/03-domain-model.md#venture-lifecycle)
	"venture.recovery": {
		by: DIRECTOR,
		does: "authorize a watched venture's recovery experiment, with its loss cap and the exit thresholds it must reach by the deadline",
		fields: { business: id("business"), hypothesis: text(), deadline: instant, spend_ceiling_cents: whole(1), exit_contribution_cents: whole(null), exit_refund_rate_bps: whole(0, 10_000) },
		run: (c) => c.cfg.ventures.authorizeRecovery({ ...(c.x as any), entity: c.by.entity, by: c.by.role, at: c.at }),
	},
	"venture.owner_capital": {
		by: CEO,
		does: "ask the owner for more cash for an operating venture that is an option of your latest capital memo, at the option's commitment. The owner answers on the weekly batch, and an approval raises the venture's tranche",
		fields: { business: id("business"), use: shape({ purpose: text(), stop_condition: text() }) },
		run: (c) => c.cfg.ventures.ownerCapital({ entity: c.by.entity, business: c.x.business, by: c.by.role, use: c.x.use }) as Promise<Done | Refused>,
	},

	"venture.propose_move": {
		by: signersOf(0),
		does: "propose a venture's move that another role verifies: its launch or a close. control checks the move's guards when the verifier decides it",
		fields: { event: oneOf(TWO_SIGNERS) },
		optional: { business: id("business") },
		run: async (c) => {
			const b = await named(c);
			if (!b.ok) return b;
			await append(c, "venture.move_proposed", b.business, { business: b.business, event: c.x.event });
			return { ok: true, value: { business: b.business, event: c.x.event } };
		},
	},

	// Money (docs/spec/05-treasury.md#moving-authority-between-envelopes)
	"envelope.move": {
		by: CEO,
		does: "move unspent authority from one envelope to another, with your reason",
		fields: { from: oneOf(CATEGORIES), to: oneOf(CATEGORIES), amount_cents: whole(1), reason: text() },
		run: async (c) => {
			const { from, to, amount_cents: amount, reason } = c.x;
			const event = newId("event");
			const { outcome: r } = await inTx(c, (db) => within(db, c.by.entity, c.by.role).move({ type: "envelope.moved", id: event as never, from, to, amount, approver: "ceo", at: c.at }, reason));
			return r.kind === "applied" ? { ok: true, value: { from, to, amount_cents: amount } } : refuse("reason" in r ? String(r.reason) : r.kind);
		},
	},

	// Tickets and holds
	"ticket.file": {
		by: ["qa", "gm", "worker"],
		does: "file a ticket against your venture's product. A support worker files only a support_case one. The summary and evidence name what happened, never the customer",
		fields: { type: oneOf(TICKET_KINDS), severity: oneOf(SEVERITIES), breaks: list(oneOf(BREAKS)), summary: text(200), source: oneOf(SOURCES.filter((x) => x !== "synthetic_check" && x !== "image_build")), found_by: text(200), evidence: own("an object with what shows the problem, such as { task, steps, expected, actual }") },
		optional: { business: id("business"), key_result: id("key_result") },
		run: async (c) => {
			const b = await named(c);
			if (!b.ok) return b;
			const { type, key_result, business: _, ...x } = c.x;
			if (typeof x.evidence !== "object" || x.evidence === null || Array.isArray(x.evidence)) return refuse("bad_input", "evidence is an object");
			return c.cfg.delivery.file({ ...(x as any), kind: type, key_result: key_result ?? null, entity: c.by.entity, business: b.business, by: c.by.role, at: c.at });
		},
	},
	// An incident moves the task type that caused it one level down the automation ladder, and holds it there until a role
	// that never did that work reviews it once it is settled (docs/spec/14-operating-loop.md#the-automation-ladder).
	"incident.record": {
		by: ["gm", "qa", "controller", "compliance", "platform_lead", "independent_reviewer"],
		does: "record that a task type's work caused a money or data incident, which an S1 ticket or a compliance case shows. The task type goes down a level and stays there until the incident's review",
		fields: { incident: either("ticket", "compliance_case"), task_type: text(80), class: oneOf(["money", "data"]) },
		run: async (c) => {
			const i = await incident(c);
			if (!i.ok) return i;
			if (i.severity !== "S1" && i.severity !== null) return refuse("not_an_incident", "a ticket is an incident only at S1");
			if (!(await pool(c).query("select from agent_run r join task t on t.id = r.task join task_type k on k.id = t.task_type where k.name = $1 and r.entity = $2 and t.business is not distinct from $3 limit 1", [c.x.task_type, c.by.entity, i.business])).rowCount) return refuse("never_ran", `no ${c.x.task_type} task ran ${i.business ? "in that venture" : "for the company"}`);
			return c.cfg.tasks.ladder({ task_type: c.x.task_type, entity: c.by.entity, business: i.business }, { kind: "incident", class: c.x.class, ref: c.x.incident }, c.by.role) as Promise<Done | Refused>;
		},
	},
	"incident.review": {
		by: REVIEWS_INCIDENTS,
		does: "review a settled incident that holds a task type, from a role that never did that work: what went wrong and what now prevents it. The task type may move up again",
		fields: { incident: either("ticket", "compliance_case"), task_type: text(80), finding: text(2_000) },
		run: async (c) => {
			const i = await incident(c);
			if (!i.ok) return i;
			if (!i.settled) return refuse("incident_open", "review it once its ticket is closed or its case is decided");
			return c.cfg.tasks.ladder({ task_type: c.x.task_type, entity: c.by.entity, business: i.business }, { kind: "incident_reviewed", ref: c.x.incident }, c.by.role, c.x.finding) as Promise<Done | Refused>;
		},
	},
	// Work no task type fits. Its owner works it under its own role skill.
	"task.adhoc": {
		by: ["ceo", "director", ...HOLDERS],
		does: "plan one-off work that no task type fits. Its owner does it under its own skill with half the usual budget, and a reviewer reads the result. Work you expect again needs a task type: propose_improvement",
		fields: { owner: id("role"), description: text(500), key_result: id("key_result"), deadline: instant },
		optional: { business: id("business"), priority: oneOf(["P1", "P2", "P3"]) },
		run: async (c) => {
			const { owner, business, ...x } = c.x;
			const who = (await pool(c).query("select r.name, w.skill from role r left join worker w on w.role = r.id and w.retired_at is null where r.id = $1", [owner])).rows[0];
			if (!who) return refuse("unknown_role");
			if (who.name === "worker" && !who.skill) return refuse("retired");
			const skill = who.skill ?? who.name.replaceAll("_", "-");
			const r = await c.cfg.tasks.openAdhoc({ ...(x as any), entity: c.by.entity, business: business ?? c.business, owner, creator: c.by.role, identity: skill, skill });
			return r.ok ? { ok: true, value: { task: r.task, nth: r.nth, improvement: r.improvement } } : r;
		},
	},
	"hold.place": {
		by: ["compliance", "controller"],
		does: "place a hold of your class, compliance's or treasury's, on one action kind of a business, a connector, a business or the company",
		fields: { scope: oneOf(["action_class", "connector", "business", "entity"]) },
		optional: { business: id("business"), kind_of_action: oneOf(Object.keys(ACTION_KINDS)), connector: id("connector"), except: list(oneOf(Object.keys(ACTION_KINDS))) },
		run: async (c) => {
			const { scope, business, connector, except, kind_of_action: kind } = c.x;
			const takes = { action_class: ["business", "kind_of_action"], connector: ["connector"], business: ["business"], entity: [] }[scope as "entity"] as string[];
			const given = Object.keys(c.x).filter((k) => k !== "scope" && !(k === "except" && scope === "business"));
			if (given.sort().join() !== takes.sort().join()) return refuse("bad_input", `a hold on ${scope} names ${takes.join(" and ") || "nothing else"}`);
			if (business && !(await inEntity(c, business))) return refuse("unknown_business");
			if (connector && !(await pool(c).query("select from connector k join business b on b.id = k.business where k.id = $1 and b.entity = $2", [connector, c.by.entity])).rowCount) return refuse("unknown_connector");
			const at = scope === "action_class" ? { scope, business, kind } : scope === "connector" ? { scope, connector } : scope === "business" ? { scope, business, except: except ?? [] } : { scope, entity: c.by.entity };
			const r = await c.cfg.authority.placeHold({ scope: at as never, class: (await title(c)) === "compliance" ? "compliance" : "treasury", by: c.by.role, at: c.at });
			return r.ok ? { ok: true, value: { hold: r.value } } : r;
		},
	},
	// The audit job puts the hold on the stored transcript, and the purge keeps it until the last hold's release
	// (docs/spec/17-audit-and-transcripts.md).
	"transcript.hold": {
		by: ["compliance", "independent_reviewer"],
		does: "keep a run's transcript past its thirty days, with the reason. Compliance may name its open case that cites the run, and the independent reviewer an open request it challenged: the view transcript then reads the run to you, and the hold ends with the case or the request. A hold that names neither is yours to release",
		fields: { run: id("agent_run"), reason: text() },
		optional: { case: id("compliance_case"), request: id("action_request") },
		run: async (c) => {
			if (c.x.case && c.x.request) return refuse("bad_input", "name the case or the request, not both");
			const cites = c.x.case ? { type: "compliance_case", id: c.x.case as string } : c.x.request ? { type: "challenge", id: c.x.request as string } : null;
			if (!(await pool(c).query("select from agent_run where id = $1 and entity = $2 and transcript_sha256 is not null", [c.x.run, c.by.entity])).rowCount) return refuse("no_transcript");
			if (cites) {
				if (!CITING[await title(c)]?.includes(cites.type)) return refuse("not_yours", "Compliance cites a run in a case, and the independent reviewer in a request it challenged");
				if (!(await citable(pool(c), c.by.entity, cites, c.by.role))) return refuse("no_open_record", "name a case that is still open, or a request you challenged that has not ended");
				await recordCitation(pool(c), c.x.run, cites, c.by.role);
			}
			const hold = newId("hold");
			await append(c, "transcript.held", null, { run: c.x.run, hold, reason: c.x.reason, ...(cites ? { cites } : {}) });
			return { ok: true, value: { run: c.x.run, hold } };
		},
	},
	"transcript.release": {
		by: ["compliance", "independent_reviewer"],
		does: "release a transcript hold your own role placed",
		fields: { run: id("agent_run"), hold: id("hold") },
		run: async (c) => {
			const open = await pool(c).query(
				`select from event h where h.entity = $1 and h.type = 'transcript.held' and h.payload ->> 'run' = $2 and h.payload ->> 'hold' = $3 and h.actor like $4 || '@%'
				and not exists (select from event x where x.type = 'transcript.released' and x.payload ->> 'run' = $2 and x.payload ->> 'hold' = $3)`,
				[c.by.entity, c.x.run, c.x.hold, c.by.role],
			);
			if (!open.rowCount) return refuse("no_open_hold");
			await append(c, "transcript.released", null, { run: c.x.run, hold: c.x.hold });
			return { ok: true, value: { run: c.x.run, released: true } };
		},
	},
	"standing.propose": {
		by: ["ceo"],
		does: "ask the owner to sign a standing authorization in place of an approval the owner keeps giving, for one kind of action, business and counterparty. `standing` lists what went to the owner. It is refused when its terms would have covered none of it. `days` is how long it lasts, 90 at most, and the two plan fields together keep a purchase to one monthly price and term",
		fields: { kind_of_action: oneOf(COVERABLE), business: id("business"), counterparty: text(200), per_action_cents: whole(1), period_cents: whole(1), period_days: whole(1, STANDING_MAX_DAYS), days: whole(1, STANDING_MAX_DAYS), reason: text(1_000) },
		optional: { plan_cents_a_month: whole(1), plan_min_term_months: whole() },
		run: async (c) => {
			const b = await named(c);
			if (!b.ok) return b;
			const { kind_of_action: kind, plan_cents_a_month: unit_cents, plan_min_term_months: min_term_months, business: _, ...x } = c.x as any;
			if ((unit_cents === undefined) !== (min_term_months === undefined)) return refuse("bad_input", "plan_cents_a_month and plan_min_term_months go together");
			return inTx(c, (db) => proposeStanding(db, { entity: c.by.entity, role: c.by.role, task: c.by.task, policyVersion: c.ctx.policyVersion, at: c.at }, { ...x, kind, business: b.business, ...(unit_cents === undefined ? {} : { plan: { unit_cents, min_term_months } }) }));
		},
	},
	"owner.exception": {
		by: ANYONE,
		does: "ask the owner for an act only a person can do, such as signing a form. Say exactly what to do and why. It waits in the owner's console",
		fields: { act: text(1_000), deadline: instant },
		optional: { business: id("business") },
		run: async (c) => {
			const b = c.business || c.x.business ? await named(c) : { ok: true as const, business: null };
			if (!b.ok) return b;
			if (Date.parse(c.x.deadline) <= Date.parse(c.at)) return refuse("past_deadline");
			const ox = newId("owner_exception");
			await pool(c).query("insert into owner_exception (id, business, deadline, act) values ($1, $2, $3, $4)", [ox, b.business, c.x.deadline, c.x.act]);
			await append(c, "owner.exception_opened", b.business, { owner_exception: ox, act: c.x.act, task: c.by.task });
			return { ok: true, value: { owner_exception: ox } };
		},
	},

	// The company library (docs/spec/19-company-library.md)
	"library.submit": {
		by: ANYONE,
		does: "submit a version of a library item for its review. You search the library before you submit a new item, and say what the search found in your report",
		fields: { item_kind: oneOf(LIBRARY_KINDS), slug: text(80), version: text(40), title: text(200), description: text(), license: text(100), from: list(id("library_item")) },
		optional: { files: own("[{ path, text }], which a brand, vendor or support item needs, or [{ path }] under playbooks/, which a legal one needs. A design or code item's file is its tag at `commit`, and an infra item's is its template"), business: id("business"), owner_role: id("role"), terms_case: id("compliance_case"), variables: list(text(100)), fits: own("{ dimension: [values] }"), commit: text(40), states_policy: flag, dependencies: own("[{ name, version, license, terms_case? }]"), template: own("an infra item's JSON template") },
		run: async (c) => {
			const { item_kind: kind, from, business, owner_role, files, ...x } = c.x;
			const held = submitted(kind, files, x);
			if (!("files" in held)) return held;
			return c.cfg.library.submit({ ...(x as any), ...held, kind, business: business ?? null, owner_role: owner_role ?? "", role: c.by.role, provenance: { task: c.by.task, from }, at: c.at });
		},
	},
	"library.use": {
		by: ["gm", "worker", "qa"],
		does: "record that your venture takes an approved version of a library item, with a legal template's variables",
		fields: { item: id("library_item"), version: text(40), variables: own("{ name: value }, empty unless the item takes variables") },
		run: async (c) => {
			if (!c.business) return refuse("not_your_venture");
			const v = c.x.variables;
			if (typeof v !== "object" || v === null || Array.isArray(v) || Object.values(v).some((s) => typeof s !== "string")) return refuse("bad_input", "variables maps names to strings");
			return c.cfg.library.record({ role: c.by.role, business: c.business, item: c.x.item, version: c.x.version, variables: v, task: c.by.task, at: c.at });
		},
	},

	// Change plans and provisioning (docs/spec/18-venture-infrastructure.md)
	"change.plan": {
		by: ["platform_lead", "gm"],
		does: "submit a change plan to the review board outside a provisioning plan",
		fields: { plan: own(CHANGE_PLAN), category: oneOf(CATEGORIES) },
		optional: { ceilings: list(id("ceiling"), 10) },
		run: async (c) => {
			const plan = planned(c, c.x.plan, c.business);
			return plan.ok ? (c.cfg.infra.submit({ requester: c.by.role, task: c.by.task, plan: plan.body, category: c.x.category, ceilings: c.x.ceilings ?? [], at: c.at }) as Promise<Done | Refused>) : plan;
		},
	},
	"change.delegate": {
		by: ["ceo", "director", "gm"],
		does: "delegate a reserved change plan to one worker, for exactly its region and resources",
		fields: { plan: id("change_plan"), worker: id("role"), expires_at: instant },
		run: (c) => c.cfg.infra.delegate({ ...(c.x as any), by: c.by.role, at: c.at }),
	},
	"provisioning.change": {
		by: ["platform_lead", "gm", "worker"],
		does: "start a change plan step of a provisioning plan you are accountable for, with the change plan's body",
		fields: { plan: id("provisioning_plan"), step: text(100), body: own(`${CHANGE_PLAN}, which costs what the step committed`), category: oneOf(CATEGORIES) },
		optional: { ceilings: list(id("ceiling"), 10) },
		run: async (c) => {
			const { plan, step, body, category, ceilings } = c.x;
			// startChange prices the body before the board's parser reads it.
			if (typeof body?.cost?.terms !== "object" || body.cost.terms === null) return refuse("invalid_plan", "the body states its cost's terms");
			const of = (await pool(c).query("select business from provisioning_plan where id = $1", [plan])).rows[0]?.business ?? null;
			const full = planned(c, body, of);
			return full.ok ? (c.cfg.provisioning.startChange({ plan, step, by: c.by.role, body: full.body as typeof body, task: c.by.task, category, ceilings: ceilings ?? [], at: c.at }) as Promise<Done | Refused>) : full;
		},
	},
	"provisioning.purchase": {
		by: ["platform_lead", "gm", "worker", "controller"],
		does: "start a purchase step you are accountable for with the purchase request you submitted for it",
		fields: { plan: id("provisioning_plan"), step: text(100), request: id("action_request") },
		run: (c) => c.cfg.provisioning.startPurchase({ ...(c.x as any), by: c.by.role, at: c.at }) as Promise<Done | Refused>,
	},
	"connector.propose": {
		by: ["gm"],
		does: "propose a connector to a provider the company has no adapter for: the hours or the dollars it saves a month, how you will use it, and the least it must be allowed to do. The Platform lead compares providers and decides. One the company has an adapter for is a step of a provisioning.plan instead",
		fields: { provider: matching(/^[a-z][a-z0-9-]{1,39}$/u), purpose: text(500), hours_saved_month: whole(0, 744), saved_cents_month: whole(0, 100_000_000), projected_use: text(500), scopes: list(text(200), 20) },
		run: (c) => inTx(c, (db) => connectors.propose(db, { entity: c.by.entity, role: c.by.role, at: c.at }, c.business!, c.x as never)),
	},
	"provisioning.teardown": {
		by: ["gm"],
		does: "start the teardown of your closing venture's plan, or start it again once a removal plan ended without applying. control takes each step down after every step that needs it",
		fields: { plan: id("provisioning_plan") },
		run: (c) => c.cfg.provisioning.startTeardown({ plan: c.x.plan, by: c.by.role, task: c.by.task, at: c.at }),
	},
	"provisioning.torn_down": {
		by: ANYONE,
		does: "report that a teardown step you are accountable for is done, such as a closed account. control takes down a step that made a connector itself",
		fields: { plan: id("provisioning_plan"), step: text(100) },
		run: (c) => c.cfg.provisioning.tornDown({ ...(c.x as any), by: c.by.role, at: c.at }) as Promise<Done | Refused>,
	},
	"subscription.used": {
		by: ANYONE,
		does: "report the day a subscription you are accountable for was last used",
		fields: { subscription: id("subscription"), on: day },
		run: (c) => c.cfg.provisioning.used({ subscription: c.x.subscription, on: c.x.on, by: c.by.role }) as Promise<Done | Refused>,
	},
	"subscription.cancel": {
		by: ANYONE,
		does: "cancel a subscription you are accountable for at its term's end",
		fields: { subscription: id("subscription") },
		run: (c) => c.cfg.provisioning.cancel({ subscription: c.x.subscription, by: c.by.role, at: c.at }) as Promise<Done | Refused>,
	},

	// Compliance (docs/spec/11-legal-compliance.md)
	"case.open": {
		by: ANYONE,
		does: "open a compliance case for a business, which holds the affected action kind until Compliance decides. The review of a new vendor's terms has the reason vendor_terms",
		fields: { business: id("business"), reason: text(), activity: text(100), authorities: list(text(200)), review_on: day },
		optional: { affected: oneOf(Object.keys(ACTION_KINDS)) },
		run: async (c) => {
			if (c.business && c.x.business !== c.business) return refuse("not_your_venture");
			const { business, affected, ...facts } = c.x;
			return onCase(c, (db, ctx) => openCase(db, ctx, business, { ...(facts as any), affected: affected ?? null }, c.at));
		},
	},
	"offer.file": {
		by: ["gm"],
		does: "file the terms your venture sells on. control writes the published documents from them, which the launch_gate view shows, and Compliance runs the launch gate once QA passed the site. Nothing sells before it passes",
		fields: {
			offer_kind: oneOf(["digital", "service"]),
			name: text(100),
			price_cents: whole(1),
			refund_window_days: whole(1, 365),
			contact: matching(/^[^\s@]+@[^\s@]+\.[^\s@]+$/u),
			collects: list(text(100), 20),
			messages: list(shape({ channel: oneOf(["email", "chat"]), text: text() }), 50),
		},
		optional: {
			service: shape({ deliverable: text(500), deadline_days: whole(1, 365), remedy: text(500) }),
			reviews: shape({ shown: list(shape({ written_by: oneOf(["customer", "business", "agent"]), verified_purchase: flag })), incentive: oneOf(["none", "any_review", "sentiment"]), suppression: oneOf(["none", "by_sentiment"]) }),
		},
		run: async (c) => {
			if (!c.business) return refuse("not_your_venture");
			const business = c.business;
			return onCase(c, (db, ctx) => fileOffer(db, ctx, business, c.x as never, c.at));
		},
	},
	"case.launch_check": {
		by: ["compliance"],
		does: "run the launch gate on the terms a launch case's GM filed, naming the release check in which QA passed the site, and in differs each place where the site does not say or do what the terms and documents in the launch_gate view say. Any difference blocks",
		fields: { case: id("compliance_case"), preview_check: matching(/^[1-9]\d{0,15}$/u) },
		optional: { differs: list(text(500), 20) },
		run: (c) => onCase(c, (db, ctx) => checkOffer(db, ctx, c.x as never, c.at)),
	},
	"case.refund_sales": {
		by: ["compliance"],
		does: "answer your task's venture's open cases of a sale billed outside the checkout countries: control asks for the refund of what each charge has left, which its approver decides, and decides the case under the playbook",
		fields: { expires_at: instant },
		run: async (c) => {
			const business = (await pool(c).query("select business from task where id = $1", [c.by.task])).rows[0]?.business as BusinessId | null;
			if (!business) return refuse("no_venture", "your task names no venture: its inbox task does");
			return { ok: true, value: await refundCountryCases(pool(c), { ...c.ctx, tz: c.cfg.tz } as never, c.cfg.authority, { task: () => c.by.task, business, at: c.at, expires_at: c.x.expires_at }) };
		},
	},
};

// What `decide` takes for an item, by its id's prefix. A row's `decision` is one of its shapes: the first whose keys
// are all known and whose required keys are all there.
type Verdict = Omit<Row, "run"> & { run: (c: Call & { item: string }) => Promise<Done | Refused> };
export const DECISIONS: Readonly<Record<string, readonly Verdict[]>> = {
	idea: [
		{
			by: CEO,
			does: "sign the pitch of the idea: fund, defer, retest or decline, citing your latest capital memo",
			fields: { outcome: oneOf(OUTCOMES), memo: id("event"), reason: text() },
			run: async (c) => {
				const who = (await pool(c).query("select f.challenger from pitch p join funding_challenge f on f.pitch = p.id where p.idea = $1 and p.id = (select max(id) from pitch where idea = $1) order by f.recorded_at desc limit 1", [c.item])).rows[0]?.challenger;
				return decideFunding(pool(c), c.ctx, c.cfg.research.policy, { idea: c.item, ...c.x, challenger: who ?? null }, c.at);
			},
		},
	],
	obj: [
		{ by: ["owner", "ceo", "director"], does: "approve an objective one level below you", fields: { outcome: oneOf(["approved"]) }, run: (c) => c.cfg.delivery.approve({ entity: c.by.entity, objective: c.item, by: c.by.role, at: c.at }) },
		{ by: ["ceo", "director", ...HOLDERS], does: "drop an objective, or turn a draft down, with the reason", fields: { outcome: oneOf(["dropped"]), reason: text() }, run: (c) => c.cfg.delivery.drop({ entity: c.by.entity, objective: c.item, by: c.by.role, reason: c.x.reason, at: c.at }) },
	],
	chg: [
		{
			by: ANYONE,
			does: "vote your board seat on a change plan. A rejection names the failed checks, a return the fields",
			fields: { vote: oneOf(["approve", "reject", "return"]) },
			optional: { checks: list(text(200)), fields: list(text(60)) },
			run: async (c) => {
				const { vote, checks, fields } = c.x;
				if ((vote === "reject") !== !!checks?.length || (vote === "return") !== !!fields?.length) return refuse("bad_input", "a reject names checks, a return names fields, and an approve neither");
				return c.cfg.infra.vote({ plan: c.item as never, by: c.by.role, ballot: { vote, ...(checks ? { checks } : {}), ...(fields ? { fields } : {}) } as never, at: c.at });
			},
		},
		{ by: CEO, does: "approve alone a change plan that cites an open S1 ticket. The board reviews it a business day later", fields: { outcome: oneOf(["incident_approved"]) }, run: (c) => c.cfg.infra.approveIncident({ plan: c.item as never, by: c.by.role, at: c.at }) },
	],
	con: [
		{
			by: ["platform_lead"],
			does: "approve a proposed connector: its provider beside at least one other way, each with its monthly cost, the source you read it in and a note, doing without counted as the provider none; the decided vendor_terms case that lets agents use it; and, when it costs money, the venture's approved purchase",
			fields: { outcome: oneOf(["approved"]), comparison: list(shape({ provider: text(60), monthly_cents: whole(0, 100_000_000), source: text(300), note: text(500) }), 10), terms_case: id("compliance_case") },
			optional: { request: id("action_request") },
			run: (c) => inTx(c, (db) => connectors.approve(db, { entity: c.by.entity, role: c.by.role, at: c.at }, c.item, c.x as never)),
		},
		{
			by: ["platform_lead"],
			does: "record what the adapter's sandbox tests with synthetic data showed, for an approved connector of a venture past its launch tests. It goes live once they pass and the owner has put its secrets in the vault. Three failures revoke it",
			fields: { outcome: oneOf(["tested", "failed"]), evidence: text(1_000) },
			run: (c) => inTx(c, (db) => connectors.tested(db, { entity: c.by.entity, role: c.by.role, at: c.at }, c.item, c.x.outcome === "tested", c.x.evidence)),
		},
		{
			by: ["platform_lead", "compliance"],
			does: "revoke a connector, or turn a proposed one down, with the reason. Nothing goes through it from then on, and the owner is asked to take its access away at the provider",
			fields: { outcome: oneOf(["revoked"]), reason: text(1_000) },
			run: (c) => inTx(c, (db) => connectors.revoke(db, { entity: c.by.entity, role: c.by.role, at: c.at }, c.item, c.x.reason)),
		},
	],
	sub: [{ by: ANYONE, does: "renew or cancel a subscription whose review is due and that you are accountable for", fields: { decision: oneOf(["renew", "cancel"]) }, run: (c) => c.cfg.provisioning.decide({ subscription: c.item as never, by: c.by.role, decision: c.x.decision, at: c.at }) as Promise<Done | Refused> }],
	case: [
		{
			by: ["compliance"],
			does: "decide an open case under the reviewed playbooks you applied, each as id@version. A vendor_terms case you allow says what the terms allow",
			fields: { outcome: oneOf(["allow", "allow_with_conditions", "block"]), conditions: list(text(500)), review_on: day, playbooks: list(text(100)) },
			optional: { terms: shape({ data_classes: list(text(100)), automated_access: flag, agent_use: flag, commercial_use: flag }) },
			run: (c) => onCase(c, (db, ctx) => decideTerms(db, ctx, c.item, c.x as never, c.at)),
		},
		{ by: ["compliance"], does: "refer an open case no playbook decides to counsel, the accountant or the owner", fields: { refer_to: oneOf(["counsel", "accountant", "owner"]), reason: text() }, run: (c) => onCase(c, (db, ctx) => referCase(db, ctx, c.item, { to: c.x.refer_to, reason: c.x.reason }, c.at)) },
		{ by: ["compliance"], does: "reopen a decided case, with the reason", fields: { outcome: oneOf(["reopened"]), reason: text() }, run: (c) => onCase(c, (db, ctx) => reopenCase(db, ctx, c.item, c.x.reason, c.at)) },
	],
	lib: [
		{ by: ANYONE, does: "approve a submitted version as its kind's reviewer. You never approve your own", fields: { version: text(40), outcome: oneOf(["approved"]) }, run: (c) => c.cfg.library.approve({ role: c.by.role, item: c.item, version: c.x.version, at: c.at }) },
		{ by: ANYONE, does: "withdraw an approved version, or turn a draft you would review down, with the reason", fields: { version: text(40), outcome: oneOf(["withdrawn"]), reason: text() }, run: (c) => c.cfg.library.withdraw({ role: c.by.role, item: c.item, version: c.x.version, reason: c.x.reason, at: c.at }) },
	],
	tkt: [
		{
			by: ["qa"],
			does: "review the merge request of a ticket in review whose fix you wrote no part of, at the head commit you read. approved has the executor merge that commit once its CI is green, and changes sends the ticket back to its developer with your notes",
			fields: { outcome: oneOf(["approved", "changes"]), commit, notes: text(4_000) },
			run: (c) => c.cfg.delivery.reviewFix({ entity: c.by.entity, ticket: c.item, by: c.by.role, commit: c.x.commit, approved: c.x.outcome === "approved", notes: c.x.notes, at: c.at }),
		},
	],
	cst: [
		{ by: ASKED, does: "answer a question another role asked you. An answer is guidance: it approves nothing", fields: { answer: text(8_000) }, run: (c) => inTx(c, (db) => answer(db, { entity: c.by.entity, consult: c.item, by: c.by.role, answer: c.x.answer, at: c.at })) },
		{ by: ASKED, does: "pass a question you cannot answer up one level", fields: { outcome: oneOf(["escalated"]) }, run: (c) => inTx(c, (db) => escalate(db, { entity: c.by.entity, consult: c.item, by: c.by.role, at: c.at, tz: c.cfg.tz })) },
	],
	biz: [
		{
			by: [...signersOf(1), "ceo"],
			does: "verify a venture's move that another role proposed. control checks every guard of the move",
			fields: { verify: oneOf(TWO_SIGNERS) },
			run: async (c) => {
				// The proposal since the venture's last move, by a role other than the verifier.
				const p = (
					await pool(c).query(
						`select split_part(p.actor, '@', 1) as by from event p where p.entity = $1 and p.type = 'venture.move_proposed' and p.business = $2 and p.payload ->> 'event' = $3
						and p.seq > coalesce((select max(t.seq) from event t where t.business = $2 and t.type = 'venture.transitioned'), 0) order by p.seq desc limit 1`,
						[c.by.entity, c.item, c.x.verify],
					)
				).rows[0];
				if (!p) return refuse("not_proposed");
				if (p.by === c.by.role) return refuse("own_proposal");
				return c.cfg.ventures.move({ entity: c.by.entity, business: c.item as BusinessId, event: c.x.verify as VentureEvent, by: p.by, verifiedBy: c.by.role, at: c.at }) as Promise<Done | Refused>;
			},
		},
		{ by: DIRECTOR, does: "move a venture back to operating: recovered from watch, or its turnaround's exit met", fields: { event: oneOf(DIRECTORS) }, run: (c) => c.cfg.ventures.move({ entity: c.by.entity, business: c.item as BusinessId, event: c.x.event, by: c.by.role, at: c.at }) as Promise<Done | Refused> },
	],
	clm: [
		{
			by: ANYONE,
			does: "verify, reject, contest, revalidate, supersede or withdraw a memory claim in a scope you verify. You never verify your own",
			fields: { act: oneOf(Object.keys(ACTS).filter((a) => (ACTS[a as keyof typeof ACTS].by as readonly string[]).includes("verifier"))) },
			optional: { review_by: day, by: id("memory_claim") },
			run: async (c) => (c.cfg.brain ? (c.cfg.brain.transition({ role: c.by.role, claim: c.item as never, at: c.at, ...(c.x as any) }, { db: c.db, onRollback: c.onRollback }) as Promise<Done | Refused>) : refuse("unavailable", "control serves no brain here")),
		},
	],
};

// The results control files as records when `report` attaches them, by the task type whose result it is. `about` names
// the fields a record takes from its task's input, so a run never files a record on another task's idea.
type Filing = { about: readonly string[]; file: (c: Call) => Promise<Done | Refused> };
export const FILINGS: Readonly<Record<string, Filing>> = {
	"research.idea_card": { about: [], file: (c) => allOf(c, c.x.cards, (card) => fileIdeaCard(pool(c), c.ctx, card, c.at)) },
	"research.pattern_card": { about: [], file: (c) => filePatternCard(pool(c), c.ctx, c.x, c.at) },
	"research.evidence_pack": { about: ["idea"], file: (c) => fileEvidencePack(pool(c), c.ctx, c.x, c.at) },
	"research.model_record": { about: ["idea"], file: (c) => fileModelRecord(pool(c), c.ctx, c.x, c.at) },
	"research.simulation_report": { about: ["idea", "model"], file: (c) => fileSimulationReport(pool(c), c.ctx, c.cfg.research.policy, c.x, c.at) },
	"ceo.capital_review": {
		about: [],
		file: (c) => fileCapitalMemo(pool(c), c.ctx, c.cfg.research.policy, { options: c.x.options, ranking: c.x.ranking, review: c.x.treasury_review === "none" ? null : c.x.treasury_review }, c.at),
	},
};
// Several filings of one report: all of them or none.
async function allOf(c: Call, xs: readonly unknown[], file: (x: unknown) => Promise<Done | Refused>): Promise<Done | Refused> {
	let stop: Refused | null = null;
	const value: unknown[] = [];
	await inTx(c, async () => {
		for (const [n, x] of xs.entries()) {
			const r = await file(x);
			if (!r.ok) throw (stop = { ...r, message: `item ${n + 1}` });
			value.push(r.value);
		}
	}).catch((e) => (e === stop ? null : Promise.reject(e)));
	return stop ?? { ok: true, value };
}

// The table's use -----------------------------------------------------------------------------------------------------

export const isRecord = (kind: unknown): kind is string => typeof kind === "string" && Object.hasOwn(SUBMITS, kind);
const prefixOf = (item: unknown): string | null => {
	const p = typeof item === "string" ? /^([a-z]+)_/.exec(item)?.[1] : undefined;
	return p !== undefined && Object.hasOwn(DECISIONS, p) ? p : null;
};
export const isDecidable = (item: unknown): item is string => prefixOf(item) !== null;

const problems = (r: Pick<Row, "fields" | "optional">, x: Record<string, unknown>): string[] => {
	const all: Fields = { ...r.fields, ...r.optional };
	return [
		...Object.keys(r.fields).filter((k) => x[k] === undefined).map((k) => `${k} is missing`),
		...Object.entries(x).flatMap(([k, v]) => {
			if (!Object.hasOwn(all, k)) return [`${k} is not a field`];
			const s = all[k]!;
			return isOwn(s) ? [] : validate(s, v, k);
		}),
	];
};
const described = (r: Pick<Row, "does" | "fields" | "optional">) => ({ does: r.does, fields: Object.fromEntries([...Object.entries(r.fields).map(([k, s]) => [k, say(s)]), ...Object.entries(r.optional ?? {}).map(([k, s]) => [`${k}?`, say(s)])]) });

// The `records` view: what a title may submit and decide, with each field's shape, and with `request_action` what it may
// ask for. A role reads its own title's rows.
export function recordsOf(t: RoleTitle, asks: boolean) {
	return {
		submit: [...Object.entries(SUBMITS).filter(([, r]) => r.by.includes(t)).map(([kind, r]) => ({ kind, ...described(r) })), ...plansOf(t)],
		decide: Object.entries(DECISIONS).flatMap(([prefix, rows]) => rows.filter((r) => r.by.includes(t)).map((r) => ({ request: `a ${prefix}_ id`, ...described(r) }))),
		...(asks ? { request_action: draftsOf(t) } : {}),
	};
}

export function records(cfg: RecordsConfig) {
	const no = (refused: string, message: string): Answer => ({ ok: false, refused, message });

	function run(by: Caller, db: pg.PoolClient, onRollback: OnRollback, at: Instant, r: Verdict | Row, what: string, x: Record<string, unknown>, item: string | null): Promise<Answer> {
		const bad = problems(r, x);
		return bad.length ? Promise.resolve(no("bad_input", `${what}: ${bad.join("; ")}`)) : call(by, db, onRollback, at, r.run, what, x, item);
	}
	function call(by: Caller, db: pg.PoolClient, onRollback: OnRollback, at: Instant, body: (c: Call & { item: string }) => Promise<Done | Refused>, what: string, x: Record<string, unknown>, item: string | null): Promise<Answer> {
		return cfg.joined.within(db, async () => {
			const policyVersion = (await cfg.joined.pool.query("select id from policy_version where entity = $1 order by version desc limit 1", [by.entity])).rows[0]?.id;
			const business = (await cfg.joined.pool.query("select business from role where id = $1", [by.role])).rows[0]?.business ?? null;
			const done = await body({ x, cfg, by, business, ctx: { entity: by.entity, policyVersion, role: by.role }, at, db, onRollback, item: item ?? "" });
			if (done.ok) {
				const { ok: _, value, ...rest } = done;
				return { ok: true, result: value === undefined ? rest : value };
			}
			const reason = done.reason ?? done.reasons?.join(", ") ?? "refused";
			const why = [done.message, done.field, ...(done.fields ?? []), ...(done.errors ?? [])].filter((s) => typeof s === "string" && s !== "").join("; ");
			return no(reason, `control refused ${what}: ${why ? `${reason} (${why})` : reason}`);
		});
	}
	const titleOf = async (by: Caller, db: pg.PoolClient): Promise<RoleTitle> => (await db.query("select name from role where id = $1", [by.role])).rows[0].name;

	return {
		entity: cfg.entity,
		// What a run's report comes to: a refusal, the records control filed from it, or null when it files none. A result
		// that does not fit its schema is refused here, so the session corrects it while it still holds its work.
		report: async (by: Caller, kind: string, body: Record<string, unknown>, at: Instant, db: pg.PoolClient, onRollback: OnRollback): Promise<Answer | null> => {
			const t = (await db.query("select tt.name, t.input, a.role, a.skill from task t join task_type tt on tt.id = t.task_type left join adhoc_work a on a.task = t.id where t.id = $1", [by.task])).rows[0];
			const type = typeNamed(cfg.registry, t.name, t.role ? { role: t.role, skill: t.skill } : null);
			if (!type || type.output.kind !== kind) return null;
			const bad = badReport(type, kind, body);
			if (bad) return no("bad_report", bad);
			const filing = Object.hasOwn(FILINGS, type.name) ? FILINGS[type.name]! : null;
			if (!filing) return null;
			const other = filing.about.find((k) => body[k] !== t.input?.[k]);
			if (other) return no("not_your_task", `the report's ${other} is ${JSON.stringify(body[other])}, and your task's is ${JSON.stringify(t.input?.[other])}`);
			if ((await db.query("select from task_report where run = $1 and kind = $2", [by.id, kind])).rowCount) return no("already_reported", `your run's ${kind} is filed, and a filed record never changes`);
			return call(by, db, onRollback, at, filing.file, kind, body, null);
		},
		submit: async (by: Caller, kind: string, x: Record<string, unknown>, at: Instant, db: pg.PoolClient, onRollback: OnRollback): Promise<Answer> => {
			const r = SUBMITS[kind]!;
			const t = await titleOf(by, db);
			return r.by.includes(t) ? run(by, db, onRollback, at, r, kind, x, null) : no("not_yours", `${kind} is not a ${t}'s record`);
		},
		decide: async (by: Caller, item: string, decision: unknown, at: Instant, db: pg.PoolClient, onRollback: OnRollback): Promise<Answer> => {
			const rows = DECISIONS[prefixOf(item)!]!;
			const t = await titleOf(by, db);
			const mine = rows.filter((r) => r.by.includes(t));
			if (!mine.length) return no("not_yours", `no decision on ${item} is a ${t}'s`);
			if (typeof decision !== "object" || decision === null || Array.isArray(decision)) return no("bad_input", "the decision is an object");
			const x = decision as Record<string, unknown>;
			// The row the decision fits, or the nearest one, whose problems the refusal names.
			const r = mine.map((row) => ({ row, n: problems(row, x).length })).sort((a, b) => a.n - b.n)[0]!.row;
			return run(by, db, onRollback, at, r, `the decision on ${item}`, x, item);
		},
	};
}
export type Records = ReturnType<typeof records>;
