// The night's venture lifecycle (build plan PR-17; the planner's script): one idea from the research team's memo through
// its competing recommendation and pilot, and the night's operating venture through turnaround, wind-down and close,
// then the memory review and the office replay. Each step acts through the package entry the spec names, as the role
// that owns the act, on the night's database and clock, and its evidence is a query on the event log. A main's log is
// never evidence. Where a step's path stops at a record the owner has still to name, the step fails with that reason.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import { newId, type BusinessId, type ChangePlanId, type IdeaId, type LegalEntityId, type MemoryClaimId, type RoleId, type TaskId } from "../packages/core/ids.ts";
import type { Instant } from "../packages/core/treasury/keys.ts";
import type { Authority } from "../packages/control/authority/authority.ts";
import { digestModel } from "../packages/control/research/team-fixture.ts";
import { treasury } from "../packages/control/treasury/treasury.ts";
import { referenceKey } from "../packages/control/ledger/statement.ts";
import { MERCURY } from "../packages/connectors/mercury/feed.ts";
import { officeFeed } from "../packages/console/office/read.ts";
import type { Office } from "../packages/console/office/project.ts";
import { ACTION_KINDS } from "../packages/core/authority/kinds.ts";
import { revisionOf } from "../packages/core/authority/release.ts";
import { STACK } from "../packages/control/infra/stack.ts";
import { EVIDENCE, LAUNCH_AREAS } from "../packages/control/tools/launch.ts";
import { HOSTING, PILOT_APP, PILOT_DOMAIN, PILOT_MAILBOX, PILOT_PITCH, PILOT_SENDER } from "./agents/launch.ts";
import { CONTACT_CHANGE, customer } from "./customers.ts";
import { CONTACT_SQL, DAY, HOUR, type Query, toSecond } from "./night.ts";
import type { Owner } from "./owner.ts";
import type { StepDef } from "./run.ts";
import { ACCOUNT, Refused, type Seat, type Sit, WAITING_SQL } from "./seat.ts";

// The research team's R-01 memo, which run.ts puts in control's memo folder under this name.
export const MEMO = { file: "rehearsal-digest.md", from: new URL("../packages/control/research/fixtures/data-digest.md", import.meta.url) };
const SOURCE = `research/${MEMO.file}`;
// $400 of owner cash: a $300 limit basis, so the $80 tranche is material and the pitch needs its challenge (G-28). The
// night's sales hold $166 back for refunds and disputes, and its pilot's envelope must still pay for the market test.
const FUNDING_CENTS = 40_000;
// The bank's id of the owner's deposit.
const DEPOSIT = "rehearsal-owner-deposit";
const TRANCHE_CENTS = 8_000;
// The advertising of the pilot's market test (L164): the memo's $280 test at a fourteenth of its price, with the same error
// rates, so that the tranche holds it beside the pitch's stack.
const TEST_CENTS = 2_000;
// What the pilot sells its digest at, once (hosted checkout bills no renewal, L61 B).
const PILOT_PRICE_CENTS = 4_900;
// The Platform lead's company plan for the owner's Azure account (L82 D1 a): one owner exception whose packet names
// azure, the provider whose subscription read (packages/executor/infra/subscription.json) verifies it.
const AZURE_PLAN = {
	id: "prv_company_azure",
	business: "company",
	note: "The company's Azure subscription, which the owner opens with the company card and the infra changes bill to.",
	stack_budget_cents: 0,
	steps: [
		{
			id: "azure_account",
			kind: "owner_exception",
			title: "The owner opens the company's Azure subscription",
			needs: [],
			creates: { kind: "account", name: "company Azure subscription" },
			setup_cents: 0,
			monthly_cents: 0,
			min_term_months: 0,
			owner_minutes: 10,
			owner_role: "platform-lead",
			teardown: "cancel the subscription after every resource in it is gone",
			packet: { vendor: "Microsoft Azure", provider: "azure", quote_cents: 0, cancellation: "cancel the subscription in the portal", terms_case: "case_azure_customer_agreement", steps: ["open a pay-as-you-go subscription with the company card", "grant the executor's managed identity Contributor on it", "confirm in the console"] },
		},
	],
};
// The pilot's pitch (agents/launch.ts), which the GM's launch plan session plans from.
export { PILOT_PITCH };

// The close stops here until the owner names a record for each of these (closeSources answers null for them).
export const OWNER_RECORDS = "close records wait for owner decisions (launch tests, campaigns, notice receipts, unrelated paying customers)";
// The launch's refusal (spec 10's launch tests). Its paid order is the pilot's test-mode sale, so it waits only on the
// areas with no launch test on file, each of which the GM's gm.launch_tests session records from that area's event on
// the log. Any other refusal is a defect on the launch's path.
export const LAUNCH_TESTS = "an area is on file once the GM's gm.launch_tests session names its event on the log";
export function launchRefused(reason: string, tested: readonly string[]): never {
	if (reason !== "launch_untested") throw new Error(`the launch was refused ${reason}`);
	const untested = LAUNCH_AREAS.filter((a) => !tested.includes(a));
	throw new Error(`the launch was refused launch_untested: ${untested.join(", ")} untested, ${tested.length ? `${tested.join(", ")} on file` : "none on file"}; ${LAUNCH_TESTS}`);
}

export const LOGGED_SQL = `select chain || ':' || seq || ' ' || id as ev from event
	where entity = $1 and type = $2 and at >= $3::timestamptz and (select bool_and(strpos(payload::text, r) > 0) from unnest($4::text[]) r) order by chain, seq`;

// The step's record on the event log: each event of `type` naming `ref`, or every one of several refs, since `since`.
// With none, the step fails with `why`, and quotes how often the mains' logs name the first ref, which is no evidence.
export async function onLog(q: Query, said: (ref: string) => number, x: { entity: string; type: string; ref: string | readonly string[]; since: string }, why: string): Promise<string[]> {
	const refs = typeof x.ref === "string" ? [x.ref] : [...x.ref];
	const rows = await q(LOGGED_SQL, [x.entity, x.type, toSecond(x.since), refs]);
	if (rows.length) return rows.map((r) => `${x.type} ${String(r.ev)}`);
	throw new Error(`no ${x.type} naming ${refs.join(" and ")} since ${x.since} (the mains' logs name it ${said(refs[0]!)} times, which is not evidence): ${why}`);
}

// The operating policy control runs on, and a P1 follow-up's due time from it, in days (spec 14's accountability).
const OPERATING = JSON.parse(readFileSync(new URL("../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const P1_FOLLOW_UP_DAYS = OPERATING.accountability.followup_due_hours.P1 / 24;
// The night's treasury policy (rehearsal/policy.json), whose forecast horizon a provisioning plan is costed to.
const HORIZON_MONTHS = JSON.parse(readFileSync(new URL("./policy.json", import.meta.url), "utf8")).forecast_horizon_months as number;
// The pilot's app, as its first commit holds it: package.json's main is a server that answers its page on $PORT.
const PILOT_PAGE = "<p>Pilot</p>";
const SITE_SERVER = 'require("node:http").createServer((q, s) => s.end(require("node:fs").readFileSync("index.html"))).listen(process.env.PORT);\n';

// The day 2.5 claim's review_by: the day after its proposal, the earliest G-46 allows. brain.reverify, weekly on Sunday
// at 04:00 in the night's zone, runs G-45's expire first, so its first run after that day ends expires the claim. A night
// starts on a Saturday (nightStart in run.ts), so that run is on day 8.15 (venture.test.ts).
export const claimReviewBy = (proposedAt: string): string => new Date(Date.parse(proposedAt) + DAY).toISOString().slice(0, 10);

export const BUSINESS_EVENTS_SQL = "select type from event where business = $1 and at >= $2::timestamptz and type not like 'agent.tool_%' order by chain, seq";

// The business's event types on the log since `since`, without the agents' tool calls. The bound is the whole second,
// like onLog's.
export async function businessEvents(q: Query, business: string, since: string): Promise<string[]> {
	return (await q(BUSINESS_EVENTS_SQL, [business, toSecond(since)])).map((r) => String(r.type));
}

export type Move = { ok: true; from: string; to: string } | { ok: false; reason: string };
// The commercial close's verdict: it passes only on the move itself. Until the owner names the four records it is
// refused record_missing, which is that owner decision; any other refusal is a defect on the close's path.
export function closeOutcome(m: Move): string[] {
	if (m.ok) return [`moved ${m.from} -> ${m.to}`];
	throw new Error(m.reason === "record_missing" ? OWNER_RECORDS : `the close was refused ${m.reason}, before the records the owner has to name`);
}

// The office's map and table show the same tasks: each task at one desk of one room, and each in the table once.
export function officeDisagrees(o: Pick<Office, "rooms" | "tasks">): string[] {
	const map = o.rooms.flatMap((r) => r.desks.flatMap((d) => d.tasks.map((t) => t.id as string)));
	const table = o.tasks.map((t) => t.id as string);
	const twice = (xs: string[]) => xs.filter((x, i) => xs.indexOf(x) !== i);
	return [
		...map.filter((t) => !table.includes(t)).map((t) => `${t} is on the map but not in the table`),
		...table.filter((t) => !map.includes(t)).map((t) => `${t} is in the table but not on the map`),
		...twice(map).map((t) => `${t} sits at two desks`),
		...twice(table).map((t) => `${t} is in the table twice`),
	];
}

// The brain's bare repository, its bundles and the worker's index, under the night's work folder beside the clock file.
export const brainPaths = (clockFile: string) => {
	const at = join(dirname(clockFile), "work", "brain");
	return { dir: join(at, "brain.git"), bundles: join(at, "bundles"), index: join(at, "index") };
};

export type VentureWorld = {
	q: Query;
	// The superuser: only for rows a process the night does not run would write, each named where it is used.
	admin: pg.Pool;
	control: pg.Pool;
	url(user: string): string;
	entity: LegalEntityId;
	roles: Readonly<Record<string, RoleId>>;
	// The night's operating venture, the customers' (run.ts).
	operating: string;
	// For the owner's signed delegations, whose passkey the night does not hold.
	auth: Pick<Authority, "delegate">;
	now(): Instant;
	said(ref: string): number;
	clockFile: string;
	job(task: string): Promise<Record<string, unknown>[]>;
	iso(t: number): string;
	// The executor main's fakes over IPC (mains/executor.ts), and the owner's signature on a delegation.
	executor(cmd: string, args: Record<string, unknown>): Promise<unknown>;
	ownerSign(doc: Record<string, unknown>): string;
	// The owner at the console's own process (rehearsal/owner.ts, L82 D7): every act of the owner's but a signature goes
	// through it.
	owner: Owner;
	// A role's session at control's tools (rehearsal/seat.ts).
	sit: Sit;
};

const one = async <T>(r: Promise<{ ok: true; value: T } | { ok: false; reason: string; field?: string | null }>, what: string): Promise<T> => {
	const x = await r;
	if (x.ok) return x.value;
	throw new Error(`${what} was refused: ${x.reason}${x.field ? ` (${x.field})` : ""}`);
};

export function ventureSteps(w: VentureWorld): StepDef[] {
	const log = (type: string, ref: string | readonly string[], since: number, why: string) => onLog(w.q, w.said, { entity: w.entity, type, ref, since: w.iso(since) }, why);
	const gmOf = async (b: string): Promise<RoleId> => {
		const id = (await w.q("select min(id) as id from role where business = $1 and name = 'gm'", [b]))[0]?.id;
		if (!id) throw new Error(`${b} has no GM`);
		return id as RoleId;
	};
	const INBOXES = { ceo: "ceo.inbox", controller: "controller.inbox", compliance: "compliance.inbox", platform_lead: "platform.inbox", research_lead: "research.inbox", independent_reviewer: "reviewer.inbox", gm: "gm.inbox" } as const;
	type Title = keyof typeof INBOXES;
	const isTitle = (t: string): t is Title => Object.hasOwn(INBOXES, t);
	// Every act of a role below goes through the tools its session holds (rehearsal/seat.ts), on the role's own inbox task
	// about one business or the company, unless the act has a type of its own.
	const as = async <T>(title: Title, business: string | null, act: (s: Seat) => Promise<T>): Promise<T> =>
		w.sit({ type: INBOXES[title], role: title === "gm" ? await gmOf(need(business as BusinessId | null, "business of a GM's session")) : w.roles[title]!, business }, act);
	// An approval that lasts `days` from now.
	const approved = (days = 7) => ({ outcome: "approved", expires_at: new Date(Date.parse(w.now()) + days * DAY).toISOString() });
	// The reviewer's evidence first and the conclusion after it (G-28). control refuses a challenge whose evidence is not
	// earlier than its conclusion, and its clock counts whole milliseconds.
	const challenge = async (s: Seat, evidence: Record<string, unknown>, conclude: () => Promise<unknown>): Promise<void> => {
		await s.report("challenge.evidence", evidence);
		await new Promise((r) => setTimeout(r, 20));
		await conclude();
	};
	// The staff a holder hires: the CEO gives the holder a share of the route's week, and its manager hires inside it.
	const SHARE_BPS = 500;
	const hires = async (to: { department: "research" } | { business: BusinessId }, wanted: readonly { skill: string; type: string; allowance_bps: number }[]): Promise<Record<string, RoleId>> => {
		await as("ceo", null, (s) => s.submit("staffing.assign", { ...to, route: ACCOUNT, amount_bps: SHARE_BPS }));
		const out: Record<string, RoleId> = {};
		await ("department" in to ? as("research_lead", null, hire) : as("gm", to.business, hire));
		return out;
		async function hire(s: Seat) {
			for (const h of wanted) out[h.skill] = (await s.submit("staffing.hire", { skill: h.skill, task_types: [h.type], route: ACCOUNT, allowance_bps: h.allowance_bps })).worker as RoleId;
		}
	};
	const hiredLog = async (hired: Record<string, RoleId>, day: number) => (await Promise.all(Object.entries(hired).map(([skill, role]) => log("worker.hired", role, day * DAY, `the ${skill}'s hire recorded nothing`)))).flat();

	let idea: IdeaId | null = null;
	let team: Record<string, RoleId> | null = null;
	let experiment: string | null = null;
	let memoEvent: string | null = null;
	let pilot: BusinessId | null = null;
	let gm: RoleId | null = null;
	let claim: MemoryClaimId | null = null;
	const need = <T>(x: T | null, what: string): T => {
		if (x === null) throw new Error(`no ${what}: an earlier step failed`);
		return x;
	};
	const steps: StepDef[] = [];
	// Each failed step's reason, by its name: a later step that cannot act without it fails quoting it, so that row names
	// the same owner question.
	const failed = new Map<string, string>();
	const after = (name: string) => failed.get(name) ?? `"${name}" recorded no failure, a defect`;
	const step = (day: number, name: string, act: () => Promise<string[]>) =>
		steps.push({
			name: `venture day ${Number(day.toFixed(2))}: ${name}`,
			at: day * DAY,
			act: async () => {
				try {
					return await act();
				} catch (e) {
					failed.set(name, (e as Error).message);
					throw e;
				}
			},
		});
	const LAUNCH = "pilot: the GM launches the venture";
	const WIND_DOWN = "wind-down: the GM's venture.wind_down, decided by the CEO after its challenge";

	// The owner's logins (L55): a pitch's partners, and every connector the executor serves, need the owner's word that a
	// lost login can be recovered, which the owner gives on the console's Accounts page.
	step(0.2, "accounts: the owner confirms on the Accounts page that each login the company holds can be recovered", async () => {
		const out: string[] = [];
		for (const provider of ["azure", "stripe", "sendgrid", "m365-mail", "mercury", "gitlab"]) {
			await w.owner.confirm(provider);
			out.push(...(await log("account.confirmed", `"provider": "${provider}"`, 0.2 * DAY, `the owner's word on ${provider} recorded nothing`)));
		}
		return out;
	});
	// Research memo: control imported the research team's R-01 memo at its start (L126), which filed it as an idea in Screen
	// with its forecast. The owner's deposit reaches the bank, and the CEO and the Research lead staff the research team.
	step(0.25, "research memo: control imports the team's memo as the Research lead", async () => {
		await w.executor("bankLine", { id: DEPOSIT, cents: FUNDING_CENTS, counterparty: "Rehearsal Owner" });
		const filed = await log("idea.filed", SOURCE, -DAY, "control imported no memo at its start");
		idea = (await w.q("select payload ->> 'idea' as id from event where entity = $1 and type = 'idea.filed' and payload ->> 'source' = $2", [w.entity, SOURCE]))[0]!.id as IdeaId;
		return filed;
	});
	step(0.3, "research team: the CEO gives research its share of the plan's week, and the Research lead hires a quant and a simulation analyst inside it", async () => {
		team = await hires({ department: "research" }, [
			{ skill: "quant-analyst", type: "research.model_record", allowance_bps: 200 },
			{ skill: "simulation-analyst", type: "research.simulation_report", allowance_bps: 200 },
		]);
		return hiredLog(team, 0.3);
	});

	// Bank feed (spec 05, L121): the next bank.feed cycle, at 08:00, reads the deposit. No record names it, as the owner
	// recorded none, so its line goes to suspense, control's tick opens the Controller's controller.suspense task, and the
	// Controller's session clears it to 3000. The entity's cash comes from nowhere else in the night. The week's treasury
	// review, which sets the limits, needs an empty suspense, and the night runs it here and not on Monday.
	step(0.45, "bank feed: control reads the owner's deposit from the bank, and the Controller clears it to owner financing", async () => {
		const key = referenceKey(MERCURY, DEPOSIT);
		const since = 0.25 * DAY;
		const out = [
			...(await log("statement.imported", '"source": "feed"', since, "the bank.feed cycle imported no line")),
			...(await log("suspense.opened", key, since, "the deposit's line never went to suspense")),
			...(await log("suspense.cleared", key, since, "the Controller's controller.suspense session cleared no line")),
			...(await log("deposit.cleared", key, since, "the clearing recorded no cash")),
		];
		const [financed] = await w.q("select sum(p.amount_cents)::int as cents from posting p join journal_entry j on j.id = p.entry where j.entity = $1 and p.account = '3000'", [w.entity]);
		if (financed?.cents !== -FUNDING_CENTS) throw new Error(`owner financing holds ${String(financed?.cents)} cents, not the deposit's ${-FUNDING_CENTS}`);
		// control posts the week's review itself, on Monday, and no role's tool does, so the night posts this one.
		const o = await treasury(w.control, w.entity).post({ type: "treasury.reviewed", id: `${w.entity}/venture-review`, at: w.now() } as never);
		if (o.kind !== "applied") throw new Error(`the treasury review was ${JSON.stringify(o)}`);
		return out;
	});

	// Competing recommendation: the idea goes from Screen through Model, Simulate and its registered test into Pitch, each
	// stage by the role that owns it, and spec 10's independent challenge of the pitch (G-28) weighs it against the capital
	// memo's other uses of the cash.
	const ideaIn = (s: Seat) => s.query("idea", { idea: need(idea, "idea") });
	// The CEO lets the idea past the fundable figure for the record its launch cost comes from: the memo, then its model.
	const raise = () =>
		as("ceo", null, async (s) => {
			const record = (await ideaIn(s)).model_records[0]?.model_record ?? idea;
			await s.submit("idea.override_budget", { idea, record, up_to_cents: 100_000_000, reason: "The rehearsal's pilot." });
		});
	const move = (to: string) => as("research_lead", null, (s) => s.submit("idea.move", { idea: need(idea, "idea"), to }));
	step(0.5, "competing recommendation: the idea reaches Model, and the quant's session files its model record", async () => {
		const id = need(idea, "idea");
		await raise();
		await move("model");
		await w.sit({ type: "research.model_record", role: need(team, "research team")["quant-analyst"]!, business: null, input: { idea: id } }, async (s) => {
			const { good_cac_cents, bad_cac_cents } = (await ideaIn(s)).facts.model as { good_cac_cents: number; bad_cac_cents: number };
			await s.report(
				"research.model_record",
				digestModel(id, (m) => {
					const share = TEST_CENTS / m.test.spend_ceiling_cents;
					const scaled = (cents: number) => Math.round(cents * share);
					Object.assign(m.test, { hypothesis: "Shop owners buy the digest for about $2 of advertising each, not $6.", good_cac_cents: scaled(good_cac_cents), bad_cac_cents: scaled(bad_cac_cents), spend_ceiling_cents: TEST_CENTS });
					const { low, base, high } = m.simulation.cac_cents;
					Object.assign(m.simulation, { monthly_spend_cents: TEST_CENTS / m.simulation.months, cac_cents: { ...m.simulation.cac_cents, low: scaled(low), base: scaled(base), high: scaled(high) } });
				}),
			);
		});
		return log("model_record.filed", id, 0.5 * DAY, "the quant's report filed no model record");
	});
	step(0.55, "competing recommendation: the runner runs the analyst's base run and its rerun, and the simulation report passes", async () => {
		const id = need(idea, "idea");
		await raise();
		await move("simulate");
		const model = String((await w.q("select id from model_record where idea = $1 order by filed_at desc, id desc limit 1", [id]))[0]!.id);
		await w.sit({ type: "research.simulation_report", role: need(team, "research team")["simulation-analyst"]!, business: null, input: { idea: id, model } }, async (s) => {
			const base = (await s.submit("simulation.run", { idea: id, model, mode: "base" })).run;
			const rerun = (await s.submit("simulation.run", { idea: id, model, mode: "rerun", of: base })).run;
			// As the playbook says: the session reads the idea again until the runner has finished every run.
			for (const end = Date.now() + 60_000; ; await new Promise((r) => setTimeout(r, 500))) {
				const runs = ((await ideaIn(s)).simulation_runs as { state: string; failure: string | null }[]).slice(0, 2);
				const failed = runs.find((r) => r.state === "failed");
				if (failed) throw new Error(`a simulation run failed: ${String(failed.failure)}`);
				if (runs.length === 2 && runs.every((r) => r.state === "succeeded")) break;
				if (Date.now() > end) throw new Error(`the runner finished no simulation within a minute: ${JSON.stringify(runs)}`);
			}
			await s.report("research.simulation_report", { idea: id, model, base_run: base, rerun, sensitivity: [], most_sensitive: "cac_cents", notes: "The rerun matches the base run." });
		});
		return log("simulation.reported", [id, '"passes": true'], 0.55 * DAY, "the simulation report did not pass");
	});
	// The market test (L164): nobody has bought anything yet, so the owner decides whether the venture may open to test it.
	step(0.58, "market test: the Research lead registers the idea's test, and the owner approves it on the Weekly batch", async () => {
		const id = need(idea, "idea");
		experiment = (await as("research_lead", null, (s) => s.submit("experiment.register", { idea: id }))).experiment as string;
		const [item] = await w.q("select payload ->> 'owner_exception' as exception from event where type = 'owner.exception_opened' and payload -> 'market_test' ->> 'experiment' = $1", [experiment]);
		if (!item) throw new Error(`control never asked the owner to approve ${experiment}`);
		await w.owner.clear(String(item.exception), { test_outcome: "approved", test_reason: "" });
		return log("owner.exception_cleared", [String(item.exception), '"outcome": "approved"'], 0.58 * DAY, "the owner's answer on the test recorded nothing");
	});
	step(0.6, "competing recommendation: the independent reviewer challenges the pitch the CEO's capital memo ranks", async () => {
		const id = need(idea, "idea");
		await as("research_lead", null, async (s) => {
			await s.submit("idea.move", { idea: id, to: "pitch" });
			await s.submit("pitch.file", { pitch: { idea: id, ...PILOT_PITCH } });
		});
		const options = [{ subject: id, commitment_cents: TRANCHE_CENTS, cases: { low: { cash_cents: -TRANCHE_CENTS, probability_bps: 3000 }, base: { cash_cents: TRANCHE_CENTS, probability_bps: 5000 }, high: { cash_cents: 3 * TRANCHE_CENTS, probability_bps: 2000 } }, max_cash_at_risk_cents: TRANCHE_CENTS, next_evidence_days: 30 }];
		const review = String((await w.q("select id from event where entity = $1 and type = 'treasury.reviewed' order by seq desc limit 1", [w.entity]))[0]?.id ?? "none");
		const monday = new Date(Date.parse(w.now()) - ((new Date(w.now()).getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10);
		memoEvent = await w.sit({ type: "ceo.capital_review", role: w.roles.ceo!, business: null, input: { week: monday, treasury_review: review } }, async (s) => {
			const draft = await s.submit("capital.draft", { options });
			const r = await s.report("capital.memo", { treasury_review: draft.review?.event ?? "none", options, ranking: draft.ranking.map((o: { subject: string }) => o.subject), limit_changes: [], memo: "The digest's pilot is the best use of the pilot envelope." });
			return String(r.filed.event);
		});
		await as("independent_reviewer", null, (s) => challenge(s, { idea: id, evidence: "The simulation passes its rule, nobody has bought yet, and the owner approved the $20 test the venture opens with." }, () => s.submit("pitch.challenge", { idea: id, changed_outcome: false })));
		return [...(await log("pitch.filed", id, 0.6 * DAY, "the Research lead filed no pitch")), ...(await log("pitch.challenged", id, 0.6 * DAY, "the reviewer's challenge recorded nothing"))];
	});

	// Pilot: the CEO's funding decision names the challenge, and incubate opens the venture on the lifecycle's funded row.
	step(0.75, "pilot: the CEO funds the challenged pitch and the venture enters Incubate", async () => {
		const id = need(idea, "idea");
		pilot = await as("ceo", null, async (s) => {
			await s.decide(id, { outcome: "fund", memo: need(memoEvent, "capital memo"), reason: "It is the best use of the pilot envelope." });
			return (await s.submit("idea.incubate", { idea: id })).business as BusinessId;
		});
		// Its GM, which control added with the venture.
		gm = await gmOf(pilot);
		return [...(await log("funding.decided", id, 0.75 * DAY, "the CEO's decision recorded nothing")), ...(await log("venture.transitioned", pilot, 0.75 * DAY, "incubate opened no venture"))];
	});

	// The terms the venture sells on (spec 11, L134). Its GM files them from its inbox, which names a venture with none, and
	// control writes the published documents from them. Nothing sells until Compliance has run the launch gate on them.
	step(1, "pilot: the GM files the terms its venture sells on, from the inbox task control opened for a venture with none", async () => {
		const b = need(pilot, "pilot venture");
		const opened = (await w.q(WAITING_SQL, ["gm.inbox", need(gm, "GM"), b]))[0]?.id;
		if (!opened) throw new Error(`control opened no gm.inbox for ${b}`);
		const name = String((await w.q("select name from business where id = $1", [b]))[0]!.name);
		site.case = await as("gm", b, async (s) => {
			if (s.task !== opened) throw new Error(`the GM's session took ${s.task}, not ${String(opened)}`);
			return String((await s.submit("offer.file", { offer_kind: "digital", name: `${name} digest`, price_cents: PILOT_PRICE_CENTS, refund_window_days: 14, contact: PILOT_MAILBOX, collects: ["contact details", "payment reference", "support conversations"], messages: [{ channel: "email", text: `You are talking with an AI agent of ${name}, not a person.\n\nThank you for your order.` }] })).case);
		});
		return [...(await log("task.created", String(opened), 0.75 * DAY, "control recorded no gm.inbox")), ...(await log("offer.filed", site.case, 1 * DAY, "the GM's terms recorded nothing"))];
	});

	// Pilot: the venture's deploy path (spec 16, releases), in B5's order. Every act goes through the production path: the
	// roles' acts through their tools, the owner's through the console, and control's minute tick and the executor for the
	// rest.
	const P = { app: PILOT_APP };
	// The project's day: control sends the approved gitlab.create_project at its next minute tick, within the hour in the
	// night, and the executor starts the deallocated GitLab VM for it first (L45), within power's two 15-minute start
	// bounds (packages/executor/infra/power.ts), so the project is judged an hour after that tick. The app step's change
	// plan goes to the board on the project's day, once the Platform lead reports the project. control's tick applies the
	// delegated plan at its next minute, and its connectors pass makes the step done at a minute after the apply ends
	// (L45, L52), each within the hour in the night, so the app and its connector are judged two hours after the GM's grant,
	// which waits an hour for control's minute to reserve the approved plan's cost. The change's
	// day is the app's: its preview needs the app. The preview's, judged when developer.release's run is due: the executor
	// reads the merged commit's CI and asks for its image on the first dispatch run while the VM is up (L39, L141), and reads
	// the image built on the next, each within the hour in the night, and the task is P1, due a day after it opens; and the day the release acts are judged: three P1 tasks after it, each due a
	// day after it opens.
	const PROJECT_DAY = 1.5 + 2 / 24;
	// The company's first code item, whose project mains/executor.ts makes in the library group.
	const STARTER = "site-starter";
	const GRANT_DAY = PROJECT_DAY + 1 / 24;
	const APP_DAY = GRANT_DAY + 2 / 24;
	// The domain's plan starts once its DNS zone stands, is granted an hour later, and is applied within two hours more.
	const DOMAIN_GRANT_DAY = APP_DAY + 1 / 24;
	const DOMAIN_DAY = DOMAIN_GRANT_DAY + 2 / 24;
	const CHANGE_DAY = APP_DAY;
	const PREVIEW_DAY = CHANGE_DAY + 2 / 24 + P1_FOLLOW_UP_DAYS;
	const RELEASE_ACTS_DAY = PREVIEW_DAY + 3 * P1_FOLLOW_UP_DAYS;
	// The launch gate judges the site QA passed, whose release check is due a day after the preview.
	const GATE_DAY = PREVIEW_DAY + P1_FOLLOW_UP_DAYS;
	const site: { mailbox?: string; mail?: { connector: string; cleared: string }; case?: string } = {};
	const deploy: { commit?: string; revision?: string; image?: string; request?: string; since?: string; plan?: TaskId; project?: string; starter?: { commit: string; publish: string }; stripe?: string; sale?: string; posted?: string } = {};
	// The paid order's day (L32): the GM reports the Stripe step once the gate has passed, and a test-mode customer pays on
	// the venture's own connector the same day. reconcile.daily posts the sale at 00:00 in the entity's zone, half an hour
	// before the next whole day, and the GM's gm.launch_tests opens on it at the next minute, so the launch tests are on
	// the log from before that day; the ledger's record is judged an hour after it. The launch waits for the fulfillment
	// area (L66): the second sale's delivery, which opens on the recorded sale before the posting (L69), and the GM's
	// gm.launch_tests session after the posting that records it, so the launch is four hours after the posting.
	const SALE_DAY = Math.ceil(GATE_DAY) + 0.25;
	const POSTED_DAY = Math.ceil(SALE_DAY) + 1 / 24;
	const LAUNCH_DAY = POSTED_DAY + 4 / 24;
	const SALE = "pilot: a test-mode customer signs up and pays at the venture's hosted checkout on its own stripe connector, and Stripe's webhook stores the sale";
	const releaseTasks = async (b: BusinessId) =>
		(await w.q("select y.name, t.state, count(r.id)::int as runs from task t join task_type y on y.id = t.task_type left join agent_run r on r.task = t.id where t.business = $1 and y.name in ('qa.release_check', 'developer.release', 'gm.release_approval') group by 1, 2 order by 1, 2", [b])).map((r) => `${String(r.name)} ${String(r.state)} with ${String(r.runs)} run(s)`);
	// Incubate: control's tick opens gm.launch_plan for the incubating venture's GM, and the runner's session on it turns
	// the pitch's bill of materials into the launch plan and submits it (A15, roles/gm, spec 18).
	step(1.5, "pilot: the GM submits the launch plan built from the pitch's bill of materials, in a gm.launch_plan session the runner started", async () => {
		const b = need(pilot, "pilot venture");
		const task = (await w.q("select t.id, count(r.id)::int as runs from task t join task_type y on y.id = t.task_type left join agent_run r on r.task = t.id where y.name = 'gm.launch_plan' and t.business = $1 group by t.id order by t.id limit 1", [b]))[0];
		if (!task) throw new Error(`control opened no gm.launch_plan task for ${b}`);
		deploy.plan = task.id as TaskId;
		const plan = (await w.q("select id from provisioning_plan where business = $1 order by id limit 1", [b]))[0]?.id;
		return [`gm.launch_plan ${String(task.id)} with ${String(task.runs)} run(s)`, ...(await log("provisioning.planned", String(plan ?? `a plan of ${b}`), 0.75 * DAY, "the GM's launch plan session recorded no provisioning.planned"))];
	});
	// The venture's QA and developer, for whom control opens the release tasks, and the owner's delegations to its GM.
	step(1.5, "pilot: the CEO gives the venture its staff's usage, the GM hires its QA and developer inside it, and the owner delegates the GM's approvals", async () => {
		const b = need(pilot, "pilot venture");
		const hired = await hires({ business: b }, [
			{ skill: "qa", type: "qa.release_check", allowance_bps: 200 },
			{ skill: "developer", type: "developer.release", allowance_bps: 200 },
		]);
		for (const kind of ["infra", "data", "scope"]) await delegated(need(gm, "GM"), kind, `the GM's ${kind} delegation`);
		return hiredLog(hired, 1.5);
	});
	// An infra change's spend names its provider's vendor row (authority's resolveInfra). The company's Azure account is the
	// owner's, which enters the vendor registry by the owner's exception and control's check at the provider (spec 07,
	// L82): the Platform lead's company plan asks the owner for it, and the owner makes it and clears the exception.
	// control's next minute pass reads the subscription through the executor's /verify/account, on the fake Azure, and
	// writes the vendor in the step's transaction (day 1.58).
	step(1.5, "pilot: the Platform lead's company plan asks the owner for the company's Azure account, and the owner opens it and presses Done on the Weekly batch", async () => {
		const plan = String((await as("platform_lead", null, (s) => s.submit("provisioning.plan", { plan: AZURE_PLAN }))).plan);
		const exception = String((await w.q("select owner_exception from provisioning_step where plan = $1 and step = 'azure_account'", [plan]))[0]?.owner_exception ?? "");
		await w.owner.clear(exception);
		return [...(await log("provisioning.planned", `"plan": "${plan}"`, 1.5 * DAY, "the company's Azure plan recorded nothing")), ...(await log("owner.exception_cleared", `"owner_exception": "${exception}"`, 1.5 * DAY, "the owner's clear recorded nothing"))];
	});
	step(1.58, "pilot: control verifies the company's Azure account at Azure through the executor and records it in the vendor registry", async () => [
		...(await log("provisioning.step_done", ['"step": "azure_account"', '"provider": "azure"'], 1.5 * DAY, "control's minute pass did not verify the Azure account")),
		...(await log("vendor.recorded", ['"vendor": "azure"', '"verified"'], 1.5 * DAY, "the verified Azure account did not enter the vendor registry")),
	]);
	// The standard stack's infra templates ship with the product (L156): control filed each in the library at its start, in
	// the Platform lead's name, before the driver's day 0, and the Controller, an infra reviewer who is not its author,
	// approves each (L48).
	step(1.5, "pilot: the Controller approves the standard stack's templates, which control filed in the company library at its start", async () =>
		as("controller", null, async (s) => {
			const out: string[] = [];
			for (const t of STACK) {
				const item = String((await w.q("select v.item from library_version v join library_item i on i.id = v.item where i.entity = $1 and i.kind = 'infra' and i.name = $2 and v.version = $3 and v.status = 'draft'", [w.entity, t.slug, t.version]))[0]?.item ?? "");
				if (!item) throw new Error(`control filed no draft of ${t.slug} ${t.version} in the library`);
				await s.decide(item, { version: t.version, outcome: "approved" });
				out.push(...(await log("library.submitted", item, -DAY, "the library recorded no submission")), ...(await log("library.approved", item, 1.5 * DAY, "the library recorded no approval")));
			}
			return out;
		}),
	);
	// The repository step (A14, lead decision L22, L158): the Platform lead's inbox names a plan whose repository step is
	// due, and the lead requests gitlab.create_project from that task. The venture's GM approves it, and control's minute
	// tick sends it to the executor.
	step(1.5, "pilot: the Platform lead requests the venture's gitlab.create_project from its task for the plan's repository step, and the GM approves it", async () => {
		const b = need(pilot, "pilot venture");
		const repo = (await w.q("select s.plan || '/' || s.step as item from provisioning_step s join provisioning_plan p on p.id = s.plan where p.business = $1 and s.step = 'repo' order by s.plan limit 1", [b]))[0]?.item;
		deploy.project = await as("platform_lead", b, async (s) => {
			const { waiting } = (await s.query("inbox")) as { waiting: { item: string; kind: string }[] };
			if (!waiting.some((x) => x.item === repo && x.kind === "provisioning.project")) throw new Error(`the Platform lead's inbox names no repository step of ${b}: ${JSON.stringify(waiting)}`);
			return String((await s.request({ kind: "gitlab.create_project", expires_at: approved().expires_at })).request);
		});
		await as("gm", b, (s) => s.decide(deploy.project!, approved()));
		return [...(await log("action.requested", deploy.project!, 1.5 * DAY, "the request recorded nothing")), ...(await log("approval.decided", deploy.project!, 1.5 * DAY, "the GM's approval recorded nothing"))];
	});
	step(PROJECT_DAY, "pilot: control's minute tick sends the gitlab.create_project, and the executor starts the GitLab VM and makes the project, its runner and its CI template", async () => {
		const b = need(pilot, "pilot venture");
		const request = need(deploy.project ?? null, "gitlab.create_project request");
		const out = await log("action.executed", request, 1.5 * DAY, "the executor recorded no executed gitlab.create_project");
		const p = (await w.executor("project", { business: b })) as { project: number; runners: number[]; ci: boolean } | null;
		const missing = !p ? [`no project of ${b} at the fake GitLab`] : [...(p.runners.length ? [] : [`project ${p.project} has no runner`]), ...(p.ci ? [] : [`project ${p.project} has no .gitlab-ci.yml on main`])];
		if (missing.length) throw new Error(missing.join("; "));
		return [...out, `project ${p!.project}`, `runner ${p!.runners.join(", ")}`, "the CI template on main"];
	});
	// The library's tag (L106): the Platform lead submits the company's first code item, at the commit its project in the library group holds, and the independent reviewer, who alone reviews the Platform
	// lead's code, approves it under an owner-signed infra delegation. The approval files the library.publish with that
	// decision, and control's minute tick sends it to the executor's /library/publish.
	step(1.5, "pilot: the Platform lead submits the site starter to the company library, and the independent reviewer's approval files its publish", async () => {
		const held = (await w.executor("library", { slug: STARTER, tag: "v1.0.0" })) as { commit: string; tag: string | null } | null;
		if (!held || held.tag) throw new Error(held ? `library/${STARTER} already has v1.0.0` : `no project library/${STARTER} at the fake GitLab`);
		const item = await as("platform_lead", null, async (s) => {
			await s.query("library", { kind: "code", search: "site starter" });
			return String((await s.submit("library.submit", { item_kind: "code", slug: STARTER, version: "1.0.0", title: "Site starter", description: "A static site starter with its GitLab CI pipeline.", license: "company-owned", from: [], dependencies: [], commit: held.commit, variables: ["business_name"], owner_role: w.roles.platform_lead })).item);
		});
		await delegated(w.roles.independent_reviewer!, "infra", "the independent reviewer's infra delegation");
		const publish = String((await as("independent_reviewer", null, (s) => s.decide(item, { version: "1.0.0", outcome: "approved" }))).publish ?? "");
		if (!publish) throw new Error("the approval filed no library.publish");
		deploy.starter = { commit: held.commit, publish };
		return [...(await log("library.approved", item, 1.5 * DAY, "the library recorded no approval")), ...(await log("action.requested", publish, 1.5 * DAY, "the publish recorded no request")), ...(await log("approval.decided", publish, 1.5 * DAY, "the reviewer's decision recorded nothing"))];
	});
	step(PROJECT_DAY, "pilot: control's minute tick sends the library.publish, and the executor makes the site starter's protected tag at the approved commit", async () => {
		const { commit, publish } = need(deploy.starter ?? null, "site starter's library.publish");
		const out = await log("action.executed", [`"action_request": "${publish}"`, '"trigger": "effect_confirmed"'], 1.5 * DAY, "the executor recorded no confirmed library.publish");
		const t = (await w.executor("library", { slug: STARTER, tag: "v1.0.0" })) as { tag: string | null; creators: number | null } | null;
		if (t?.tag !== commit) throw new Error(`library/${STARTER} v1.0.0 is at ${t?.tag ?? "no commit"}, not the approved ${commit}`);
		if (t.creators !== 0) throw new Error(`library/${STARTER} v1.0.0 may be made again: its protection lets access level ${t.creators ?? "any"} create it`);
		return [...out, `library/${STARTER} v1.0.0 at ${commit}, protected`];
	});
	// The operator presses Done on the Weekly batch for the owner exception a connector's step opened for its vault secrets
	// (L61 C, L67). For a provider that needs the owner's bootstrap the clear records it, so the connector goes live once a
	// landed call makes it tested (L74).
	const clearVault = async (connector: string, day: number): Promise<string[]> => {
		const exception = String((await w.q("select payload ->> 'owner_exception' as id from event where entity = $1 and type = 'owner.exception_opened' and payload ->> 'connector' = $2", [w.entity, connector]))[0]?.id ?? "");
		if (!exception) throw new Error(`no owner exception asks for the vault secrets of ${connector}`);
		await w.owner.clear(exception);
		return log("owner.exception_cleared", `"owner_exception": "${exception}"`, day * DAY, "the operator's clear recorded no owner.exception_cleared");
	};
	// The hosting steps on their own path (L32, L156): the step's role starts its change plan with the template the
	// `hosting` view lists, whose values and prices control fills in; two of the board's three seats approve the plan,
	// never its requester, each under its owner-signed infra delegation; and the spend approver authority routed decides
	// its cost, within its own limit, so the owner's batch decides nothing here. control's next minute reserves the cost,
	// then the GM delegates the plan to the venture's developer, and control's minute applies it.
	const changed: Record<string, ChangePlanId> = {};
	type Hosted = { step: string; template: string; name: string; region: string; size: string; public?: boolean; removal: string; rollback: string; test: string };
	const startHosting = async (x: Hosted): Promise<string[]> => {
		const b = need(pilot, "pilot venture");
		const s = (await w.q("select s.plan, r.name as title, (select x from jsonb_array_elements(p.body -> 'steps') x where x ->> 'id' = s.step) as def from provisioning_step s join provisioning_plan p on p.id = s.plan join role r on r.id = s.owner_role where p.business = $1 and s.step = $2 order by s.plan limit 1", [b, x.step]))[0];
		if (!s) throw new Error(`no ${x.step} step in a launch plan of ${b}`);
		const title = String(s.title);
		if (!isTitle(title)) throw new Error(`the ${x.step} step is ${title}'s, whom the night does not play`);
		const def = s.def as { monthly_cents: number; setup_cents: number; min_term_months: number };
		const sha256 = STACK.find((t) => t.slug === x.template)?.sha256;
		// The spend draws on the tranche the CEO's funding set (G-12), which the plan names, as any spend request does.
		const ceilings = (await w.q("select id from ceiling where business = $1 and kind = 'tranche'", [b])).map((r) => String(r.id));
		const since = Date.parse(w.now()) - Date.parse(w.iso(0));
		const started = await as(title, b, async (seat) => {
			const { templates, prices } = (await seat.query("hosting")) as { templates: { id: string | null; template: { item: string | null; version: string; sha256: string }; status: string; missing: string[] }[]; prices: unknown };
			const held = templates.find((t) => t.template.sha256 === sha256);
			if (held?.status !== "approved" || !held.id || held.missing.length) throw new Error(`the hosting view offers no approved ${x.template} template: ${JSON.stringify(held ?? null)}`);
			if (!prices) throw new Error("the hosting view lists no prices");
			const body = {
				provider: "azure",
				region: x.region,
				resources: [{ id: held.id.replace(/<[^>]*>$/, x.name), change: "create", size: x.size, template: { ...held.template, variables: {} } }],
				cost: { terms: { period: "month", unit_cents: def.monthly_cents, min_term_months: def.min_term_months, fees_cents: def.setup_cents, tax_cents: 0, usage_cap_cents: 0 }, price_source: "spec/provisioning/prices.json", priced_on: "2026-11-29" },
				lifetime: { removal_condition: x.removal },
				data: ["business_internal"],
				network: { public_endpoint: x.public === true, egress: [] },
				rollback: x.rollback,
				test: x.test,
				incident: null,
				expires_at: approved().expires_at,
			};
			return (await seat.submit("provisioning.change", { plan: s.plan, step: x.step, body, category: "pilot", ceilings })) as { change_plan: ChangePlanId; approvers: string[] };
		});
		const change = started.change_plan;
		changed[x.step] = change;
		for (const [seat, type] of [["controller", "controller.board_vote"], ["independent_reviewer", "reviewer.board_vote"]] as const) {
			await delegated(w.roles[seat]!, "infra", `the ${seat}'s infra delegation`);
			await w.sit({ type, role: w.roles[seat]!, business: b }, async (v) => {
				const plan = (await v.query("change_plan", { change_plan: change })) as { state?: string };
				if (!JSON.stringify(plan).includes(change)) throw new Error(`the change_plan view answers no ${change}`);
				await v.decide(change, { vote: "approve" });
			});
		}
		const spends = started.approvers[0] ?? "";
		if (!isTitle(spends)) throw new Error(`the ${x.step} step's spend routes to ${started.approvers.join(", ") || "nobody"}, whom the night does not play`);
		await delegated(spends === "gm" ? need(gm, "GM") : w.roles[spends]!, "spend", `the ${spends}'s spend delegation`);
		const request = String((await w.q("select id from action_request where action ->> 'kind' = 'infra.change' and action ->> 'plan' = $1 order by id desc limit 1", [change]))[0]?.id);
		await as(spends, b, (v) => v.decide(request, approved()));
		return [`${x.step}: spend approved by the ${spends}`, ...(await log("change.approved", change, since, `the board approved no ${x.step} step`))];
	};
	// control's minute reserves an approved plan's cost, and only then does the GM's grant to the developer stand.
	const grantHosting = async (steps: readonly string[]): Promise<string[]> => {
		const b = need(pilot, "pilot venture");
		const since = Date.parse(w.now()) - Date.parse(w.iso(0));
		const developer = String((await w.q("select role from worker where business = $1 and skill = 'developer'", [b]))[0]?.role ?? "");
		if (!developer) throw new Error(`${b} has no developer to grant a change plan`);
		await as("gm", b, async (s) => {
			for (const x of steps) await s.submit("change.delegate", { plan: need(changed[x] ?? null, `${x} step's change plan`), worker: developer, expires_at: approved(1).expires_at });
		});
		return (await Promise.all(steps.map((x) => log("change.delegated", changed[x]!, since, `the GM delegated no ${x} step`)))).flat();
	};
	// control's minute tick applies a delegated plan through the executor's /infra/apply, whose one PUT deploys the template
	// the plan pins at the fake Azure; then the connectors pass makes the step done, which writes the connector the step
	// names, approved (L45, L48, L52). No row here is written by the night.
	const hosted = async (step: string, since: number, provider?: string): Promise<string[]> => {
		const change = need(changed[step] ?? null, `${step} step's change plan`);
		const applied = await log("change.applied", change, since, `control's tick applied no ${step} step`);
		const plan = String((await w.q("select plan from provisioning_step where change_plan = $1", [change]))[0]?.plan ?? "");
		const done = await log("provisioning.step_done", [`"plan": "${plan}"`, `"step": "${step}"`], since, `the connectors pass made the ${step} step done`);
		if (!provider) return [...applied, ...done];
		const evidence = done[0]!.split(" ").pop()!;
		return [...applied, ...done, ...(await log("connector.transitioned", [`"provider": "${provider}"`, `"evidence": "${evidence}"`], since, `the ${step} step's completion wrote no ${provider} connector`))];
	};
	// control finishes the repository step once the executor made the project (L158), and then the runner, the app and the
	// domain's DNS zone can start. The domain waits for its zone.
	const WINDS_DOWN = "the venture winds down";
	step(PROJECT_DAY, "pilot: control records the venture's project on its launch plan, and the runner, app and DNS zone steps start with a change plan each on the shipped templates, two board seats approve each, and its spend is approved", async () => {
		const b = need(pilot, "pilot venture");
		const repo = (await w.q("select s.plan from provisioning_step s join provisioning_plan p on p.id = s.plan where p.business = $1 and s.step = 'repo' order by s.plan limit 1", [b]))[0];
		if (!repo) throw new Error(`no repository step in a launch plan of ${b}`);
		return [
			...(await log("provisioning.step_done", [`"plan": "${String(repo.plan)}"`, '"step": "repo"'], 1.5 * DAY, "control's minute made the repository step done for no project")),
			...(await startHosting({ step: "runner", template: "runner-job", name: "", region: HOSTING.GITLAB_LOCATION, size: "consumption", removal: WINDS_DOWN, rollback: "remove the job through a removal plan", test: "the job has a manual trigger and no execution" })),
			...(await startHosting({ step: "app", template: "venture-app", name: P.app, region: HOSTING.VENTURE_LOCATION, size: "consumption", public: true, removal: WINDS_DOWN, rollback: "remove the app through a removal plan", test: "the app serves its base revision" })),
			...(await startHosting({ step: "dns", template: "venture-dns-zone", name: PILOT_DOMAIN, region: "global", size: "public zone", public: true, removal: `${WINDS_DOWN} and its dispute window ends`, rollback: "remove the zone through a removal plan", test: "the zone lists its name servers" })),
		];
	});
	step(GRANT_DAY, "pilot: control's minute reserves the three plans' cost, and the GM delegates each to the venture's developer", () => grantHosting(["runner", "app", "dns"]));
	step(APP_DAY, "pilot: control's minute tick applies the runner and app steps through the executor's /infra/apply, the fake Azure makes the runner job and the tagged app from their deployments, and the steps' completion writes the venture's gitlab-runner and azure-containerapps connectors", async () => {
		const b = need(pilot, "pilot venture");
		const runner = await hosted("runner", GRANT_DAY * DAY, "gitlab-runner");
		const app = await hosted("app", GRANT_DAY * DAY, "azure-containerapps");
		const job = (await w.executor("job", { business: b })) as { name: string; parameters: Record<string, string> } | null;
		const state = (await w.q("select state from connector where business = $1 and provider = 'gitlab-runner'", [b]))[0]?.state;
		const r = (await w.executor("app", { business: b, app: P.app })) as { app: string; live: string; tags: Record<string, string> } | null;
		const missing = [
			...(!job ? [`no runner job of ${b} at the fake Azure`] : job.parameters.image === HOSTING.CI_IMAGE && job.parameters.identity === HOSTING.CI_IDENTITY_ID ? [] : [`the runner job runs ${JSON.stringify(job.parameters)}`]),
			...(state === "live" ? [] : [`the gitlab-runner connector is ${String(state)}, not live`]),
			...(!r ? [`no app ${P.app} at the fake Container Apps`] : [...(r.tags["office-business"] === b ? [] : [`${P.app} is tagged ${JSON.stringify(r.tags)}, not for ${b}`]), ...(r.live === `${P.app}--base` ? [] : [`${P.app} serves ${r.live}, not ${P.app}--base`])]),
		];
		if (missing.length) throw new Error(missing.join("; "));
		return [...runner, ...app, `job ${job!.name} on the CI image`, `app ${r!.app} serving ${r!.live}, tagged office-business ${b}`];
	});
	// The sending domain and the support mailbox (L61 D, L64). The domain step starts once its DNS zone stands, on the
	// path above, and registers the domain at the fake Azure. The mailbox's configure step writes the venture's m365-mail
	// connector, and the operator registers the venture's app and writes its id, secret and mailbox into the vault (m365
	// bootstrap step 1), which mains/executor.ts acts out at the fake tenant. The GM then reports the SendGrid step with
	// its sender on the new domain, which control writes as the venture's mail identity.
	step(APP_DAY, "pilot: the domain's DNS zone stands, and the GM starts the domain step with a change plan on the shipped domain template, two board seats approve it, and its spend is approved", async () => [
		...(await hosted("dns", GRANT_DAY * DAY)),
		...(await startHosting({ step: "domain", template: "venture-domain", name: PILOT_DOMAIN, region: "global", size: "domain", removal: `${WINDS_DOWN} and its dispute window ends`, rollback: "turn off auto-renew; the registration lapses at its term's end", test: "the registrar lists the domain, tagged for its business" })),
	]);
	step(DOMAIN_GRANT_DAY, "pilot: control's minute reserves the domain's cost, and the GM delegates its plan to the venture's developer", () => grantHosting(["domain"]));
	step(DOMAIN_DAY, "pilot: control's minute tick applies the domain step through the executor's /infra/apply, the fake Azure registers the domain from its deployment, and the connectors pass makes the step done", async () => {
		const b = need(pilot, "pilot venture");
		const done = await hosted("domain", DOMAIN_GRANT_DAY * DAY);
		const d = (await w.executor("domain", { domain: PILOT_DOMAIN })) as { domain: string; tags: Record<string, string>; autoRenew: boolean; privacy: boolean } | null;
		const missing = !d ? [`no domain ${PILOT_DOMAIN} at the fake registrar`] : [...(d.tags["office-business"] === b ? [] : [`${PILOT_DOMAIN} is tagged ${JSON.stringify(d.tags)}, not for ${b}`]), ...(d.autoRenew && d.privacy ? [] : [`${PILOT_DOMAIN} has auto-renew ${d.autoRenew} and privacy ${d.privacy}`])];
		if (missing.length) throw new Error(missing.join("; "));
		return [...done, `domain ${d!.domain} registered, tagged office-business ${b}, auto-renew and privacy on`];
	});
	// The operator then clears the vault exception the step opened, which is the owner's record of the bootstrap (L74), so
	// the connector goes live once its first landed call makes it tested.
	step(APP_DAY, "pilot: the GM reports the launch plan's mailbox step, which writes the venture's m365-mail connector approved, and the operator puts the venture's app and mailbox in the vault and clears the owner exception that asked for them, which records the bootstrap", async () => {
		const b = need(pilot, "pilot venture");
		const s = (await w.q("select s.plan from provisioning_step s join provisioning_plan p on p.id = s.plan where p.business = $1 and s.step = 'mailbox' order by s.plan limit 1", [b]))[0];
		if (!s) throw new Error(`no mailbox step in a launch plan of ${b}`);
		await as("gm", b, (x) => x.submit("provisioning.configured", { plan: s.plan, step: "mailbox" }));
		const done = await log("provisioning.step_done", [`"plan": "${String(s.plan)}"`, '"step": "mailbox"'], APP_DAY * DAY, "the GM's report made no mailbox step done");
		const approved = await log("connector.transitioned", ['"provider": "m365-mail"', `"evidence": "${done[0]!.split(" ").pop()!}"`], APP_DAY * DAY, "the mailbox step's completion wrote no m365-mail connector");
		const connector = String((await w.q("select id from connector where business = $1 and provider = 'm365-mail' and state = 'approved'", [b]))[0]?.id ?? "");
		if (!connector) throw new Error(`no approved m365-mail connector of ${b}`);
		site.mailbox = PILOT_MAILBOX;
		const asked = await log("owner.exception_opened", [`"connector": "${connector}"`, '"m365-mail/mailbox"'], APP_DAY * DAY, "the mailbox step opened no owner exception for the connector's vault secrets");
		await w.executor("mailboxApp", { connector, mailbox: PILOT_MAILBOX });
		const cleared = await clearVault(connector, APP_DAY);
		site.mail = { connector, cleared: cleared[0]!.split(" ").pop()! };
		return [...done, ...approved, ...asked, `the operator's app id, secret and mailbox ${PILOT_MAILBOX} for ${connector} in the vault`, ...cleared];
	});
	step(DOMAIN_DAY, "pilot: the GM reports the launch plan's SendGrid step with its sender on the new domain, which control writes as the venture's mail identity and which writes its sendgrid connector approved", async () => {
		const b = need(pilot, "pilot venture");
		const s = (await w.q("select s.plan from provisioning_step s join provisioning_plan p on p.id = s.plan where p.business = $1 and s.step = 'sendgrid' order by s.plan limit 1", [b]))[0];
		if (!s) throw new Error(`no SendGrid step in a launch plan of ${b}`);
		await as("gm", b, (x) => x.submit("provisioning.configured", { plan: s.plan, step: "sendgrid", sender: { ...PILOT_SENDER } }));
		const done = await log("provisioning.step_done", [`"plan": "${String(s.plan)}"`, '"step": "sendgrid"'], DOMAIN_DAY * DAY, "the GM's report made no SendGrid step done");
		const approved = await log("connector.transitioned", ['"provider": "sendgrid"', `"evidence": "${done[0]!.split(" ").pop()!}"`], DOMAIN_DAY * DAY, "the SendGrid step's completion wrote no sendgrid connector");
		const sender = (await w.q("select sender_email from mail_identity where business = $1 order by set_at desc, id desc limit 1", [b]))[0]?.sender_email;
		if (sender !== PILOT_SENDER.email) throw new Error(`the venture's mail identity is ${String(sender ?? "none")}, not ${PILOT_SENDER.email}`);
		// The operator puts the connector's API key in the vault under its scope (L66), as for the Stripe step, so the
		// executor can send the venture's delivery mail through it while the venture incubates.
		const connector = String((await w.q("select id from connector where business = $1 and provider = 'sendgrid' and state = 'approved'", [b]))[0]?.id ?? "");
		if (!connector) throw new Error(`no approved sendgrid connector of ${b}`);
		await w.executor("sendgridAccount", { connector });
		return [...done, ...approved, `mail_identity ${String(sender)}`, `the operator's API key for ${connector} in the vault`];
	});
	step(CHANGE_DAY, "pilot: a developer's change and its green CI on the venture's runner", async () => {
		deploy.since = w.now();
		const r = (await w.executor("change", { business: need(pilot, "pilot venture"), branch: "pilot-launch", title: "Pilot launch", files: { "package.json": JSON.stringify({ name: "pilot", private: true, main: "server.js" }), "server.js": SITE_SERVER, "tests/home.json": JSON.stringify({ file: "index.html", contains: ["Pilot"] }), "index.html": PILOT_PAGE } })) as { commit: string; status: string };
		if (r.status !== "success") throw new Error(`the pipeline of ${r.commit} ended ${r.status}`);
		deploy.commit = r.commit;
		return [`commit ${r.commit}: pipeline ${r.status} on the venture's runner`];
	});
	// The preview (L39, L141): the executor's dispatch run reads main's head, the merged commit, and its green ci_result has
	// the commit's image built in the ventures' registry; the built image opens developer.release, whose session asks for the
	// preview with submit, naming no image.
	step(PREVIEW_DAY, "pilot: the merged commit's CI read on the executor's dispatch minute gets its image built, the built image opens developer.release, and the developer's session asks for its preview, which runs that image", async () => {
		const b = need(pilot, "pilot venture");
		const commit = need(deploy.commit ?? null, "green commit");
		const revision = revisionOf(P.app, commit);
		const read = await log("ci.read", commit, CHANGE_DAY * DAY, "the executor's dispatch runs read no CI of main's head");
		const task = (await w.q("select t.id, count(r.id)::int as runs from task t join task_type y on y.id = t.task_type left join agent_run r on r.task = t.id where y.name = 'developer.release' and t.business = $1 and t.input ->> 'commit' = $2 and not t.input ? 'preview_check' group by t.id", [b, commit]))[0];
		const build = (await w.q("select state, image, detail from image_build where business = $1 and commit_sha = $2 order by id desc limit 1", [b, commit]))[0];
		if (build?.state !== "built") throw new Error(`the executor built no image of ${commit}: ${JSON.stringify(build ?? null)}`);
		const built = await log("image_build.ended", [`"commit": "${commit}"`, '"state": "built"'], CHANGE_DAY * DAY, "the built image recorded nothing");
		if (!task) throw new Error(`control opened no developer.release for ${commit}: ${[...read, ...built].join(", ")}`);
		const previewed = await log("release.previewed", revision, CHANGE_DAY * DAY, `the developer's session on ${String(task.id)} (${String(task.runs)} run(s)) recorded no preview`);
		const ran = String((await w.q("select payload ->> 'image' as image from event where type = 'release.previewed' and business = $1 and payload ->> 'revision' = $2 order by seq desc limit 1", [b, revision]))[0]?.image);
		if (ran !== build.image) throw new Error(`the preview runs ${ran}, not the built ${String(build.image)}`);
		Object.assign(deploy, { revision, image: ran });
		return [...read, ...built, `developer.release ${String(task.id)} with ${String(task.runs)} run(s)`, ...previewed];
	});
	// The release acts (A15): control's tick opens qa.release_check on the preview, developer.release once QA passes it,
	// and gm.release_approval once the request waits on the GM; the runner runs each session on control's /tool. QA's
	// and the developer's tasks are sandboxed: the runner asks control's /runner/mint, and the executor mints the token
	// on the venture's project at the fake GitLab (L30). The steps judge each act at the latest time the spec allows for it
	// (L43), never at one night's timeline: each release task is P1 and opens within the minute of the record it waits on,
	// and a P1 follow-up is due 24 hours after its task opens (spec 14), so the GM's approval, the third act, is due three
	// days after the preview. control sends the approved release at its next minute tick (spec 16); the night's clock
	// jumps up to an hour, so the dispatch is judged an hour after the acts.
	step(RELEASE_ACTS_DAY, "pilot: QA passes the preview, the developer requests deploy.release and the GM approves it, each in a session the runner started on control's release tasks", async () => {
		const b = need(pilot, "pilot venture");
		const [commit, revision] = [need(deploy.commit ?? null, "green commit"), need(deploy.revision ?? null, "preview")];
		if (revision !== revisionOf(P.app, commit)) throw new Error(`the preview ${revision} is not the commit's revision`);
		const request = (await w.q("select id from action_request where action ->> 'kind' = 'deploy.release' and action ->> 'business' = $1 and action ->> 'commit' = $2 order by id limit 1", [b, commit]))[0]?.id;
		if (!request) throw new Error(`no deploy.release of ${commit}; the release tasks: ${(await releaseTasks(b)).join(", ") || "none"}`);
		deploy.request = String(request);
		return [...(await releaseTasks(b)), ...(await log("release.checked", revision, 1.5 * DAY, "QA's decide recorded no check")), ...(await log("approval.decided", deploy.request, 1.5 * DAY, "the GM's decide recorded no approval"))];
	});
	// The release itself: control's next minute tick reserves the approved request, issues its capability and sends it to
	// the executor, which rechecks through control, reads CI again and switches traffic.
	step(RELEASE_ACTS_DAY + 1 / 24, "pilot: control's minute tick dispatches the release, and the executor deploys it", async () => {
		const b = need(pilot, "pilot venture");
		const request = need(deploy.request ?? null, "deploy.release request");
		const revision = need(deploy.revision ?? null, "preview");
		const types = await businessEvents(w.q, b, need(deploy.since ?? null, "deploy start"));
		const order = ["ci.read", "release.previewed", "release.checked", "action.requested", "approval.decided", "capability.issued", "release.deployed", "action.executed"];
		// In order as a subsequence: each type after the one before it, since the project's gitlab.create_project, in the
		// same second as the change, records its own capability.issued and action.executed first.
		let from = 0;
		const at = order.map((t) => {
			const i = types.indexOf(t, from);
			from = i < 0 ? types.length : i + 1;
			return i;
		});
		const missing: string[] = [];
		if (at.some((i) => i < 0)) missing.push(`the business's events are not in the order ${order.join(", ")}: ${types.join(", ")}`);
		const claimed = Number((await w.q("select count(*)::int as n from capability where action_request = $1 and claimed_at is not null", [request]))[0]!.n);
		if (claimed !== 1) missing.push(`${claimed} claimed capabilities for ${request}, not 1`);
		const live = (await w.executor("live", { app: P.app })) as { revision: string; image: string | null; command: unknown; page: string | null };
		if (live.revision !== revision) missing.push(`the app serves ${live.revision}, not ${revision}`);
		if (live.image !== deploy.image || live.command !== null || live.page !== PILOT_PAGE) missing.push(`the app runs ${JSON.stringify(live)}, not the image built from the commit`);
		const passed = await w.q("select id from preview_check where business = $1 and revision = $2 and passed", [b, revision]);
		if (!passed.length) missing.push(`no passed preview_check of ${revision}`);
		const lines = w.said(`deploy.release ${request}:`);
		if (!lines) missing.push(`control's log has no "control: deploy.release ${request}:" line`);
		if (missing.length) throw new Error(missing.join("; "));
		return [`events ${order.join(" < ")}`, `1 claimed capability for ${request}`, `${P.app} serves ${live.revision} from ${String(live.image)}`, `preview_check ${String(passed[0]!.id)} passed`, `control's log names the dispatch ${lines} times`, ...(await log("release.deployed", revision, 1.5 * DAY, "the executor recorded no release"))];
	});

	// The launch gate (spec 11, L134): once QA passed the site, Compliance's inbox names the venture's launch case, and its
	// session runs the gate on the terms the GM filed, naming that release check. The pass registers the offer the
	// checkout sells.
	step(GATE_DAY, "pilot: Compliance runs the launch gate on the GM's terms and the site QA passed, and the pass registers the offer", async () => {
		const b = need(pilot, "pilot venture");
		const launch = need(site.case ?? null, "launch case");
		const check = (await w.q("select id::text from preview_check where business = $1 and passed order by id desc limit 1", [b]))[0]?.id;
		if (!check) throw new Error(`QA passed no release check of ${b}: ${(await releaseTasks(b)).join(", ") || "no release task"}`);
		const ran = await as("compliance", b, async (s) => {
			const { waiting } = (await s.query("inbox")) as { waiting: { item: string }[] };
			if (!waiting.some((x) => x.item === launch)) throw new Error(`Compliance's inbox does not name ${launch}: ${JSON.stringify(waiting)}`);
			await s.query("launch_gate", { business: b });
			return (await s.submit("case.launch_check", { case: launch, preview_check: check })) as { passed: boolean; failures: { check: string; reason: string }[] };
		});
		if (!ran.passed) throw new Error(`the gate blocked the offer: ${ran.failures.map((f) => `${f.check} ${f.reason}`).join("; ")}`);
		return [...(await log("case.decided", launch, GATE_DAY * DAY, "the gate decided no case")), ...(await log("offer.registered", launch, GATE_DAY * DAY, "the pass registered no offer"))];
	});
	// The Stripe step (spec 03's connector lifecycle): the GM reports the launch plan's `stripe` configure step, the
	// venture's setup inside the company's Stripe account, which writes the venture's stripe connector `approved` in the
	// step's transaction. The operator then makes the connector's restricted key and its webhook endpoint at Stripe and
	// puts both secrets in the vault under the connector's scope (spec 07), which mains/executor.ts acts out at the fake,
	// and clears the owner exception that asked for them.
	step(SALE_DAY, "pilot: the GM reports the launch plan's Stripe step, which writes the venture's stripe connector approved, and the operator puts the connector's keys in the vault and clears the owner exception that asked for them", async () => {
		const b = need(pilot, "pilot venture");
		const s = (await w.q("select s.plan from provisioning_step s join provisioning_plan p on p.id = s.plan where p.business = $1 and s.step = 'stripe' order by s.plan limit 1", [b]))[0];
		if (!s) throw new Error(`no Stripe step in a launch plan of ${b}`);
		await as("gm", b, (x) => x.submit("provisioning.configured", { plan: s.plan, step: "stripe" }));
		const done = await log("provisioning.step_done", [`"plan": "${String(s.plan)}"`, '"step": "stripe"'], SALE_DAY * DAY, "the GM's report made no Stripe step done");
		const approved = await log("connector.transitioned", ['"provider": "stripe"', `"evidence": "${done[0]!.split(" ").pop()!}"`], SALE_DAY * DAY, "the Stripe step's completion wrote no stripe connector");
		const connector = String((await w.q("select id from connector where business = $1 and provider = 'stripe' and state = 'approved'", [b]))[0]?.id ?? "");
		if (!connector) throw new Error(`no approved stripe connector of ${b}`);
		// The same transaction asks the operator for the two secrets by name (L61 C).
		const asked = await log("owner.exception_opened", [`"connector": "${connector}"`, '"secrets": ["stripe-restricted-key", "stripe-webhook-secret"]'], SALE_DAY * DAY, "the Stripe step opened no owner exception for the connector's vault secrets");
		deploy.stripe = String(await w.executor("stripeAccount", { connector }));
		const cleared = await clearVault(connector, SALE_DAY);
		return [...done, ...approved, ...asked, `the operator's restricted key and webhook secret for ${connector} in the vault`, ...cleared];
	});
	// The paid order (L32): a test-mode customer signs up at the venture's form, then posts its checkout form to the
	// executor's public host at /checkout/<business> (L61 B). Control runs the gate's openCheckout on the offer the launch
	// gate registered and asks the executor's internal /checkout to open the session on the venture's own stripe
	// connector, and the host sends the customer to Stripe's page, where they pay. Stripe's signed webhook reaches the
	// executor's /stripe/<connector>, which serves it while the venture incubates (spec 08), and the executor stores the
	// sale under the connector's business with the order control minted.
	step(SALE_DAY, SALE, async () => {
		const b = need(pilot, "pilot venture");
		const connector = need(deploy.stripe ?? null, "the venture's stripe connector");
		const email = "first-buyer@customers.example.com";
		const form = String(await w.executor("signup", { business: b, email }));
		if (!form.startsWith("200 ")) throw new Error(`the venture's signup form answered ${form}`);
		const contact = await log("contact.recorded", b, SALE_DAY * DAY, "the signup recorded no customer");
		const customer = String((await w.q("select payload ->> 'customer' as customer from event where business = $1 and type = 'contact.recorded' order by chain, seq limit 1", [b]))[0]!.customer);
		const offer = (await w.q("select digest, price_cents from offer where business = $1 order by registered_at desc limit 1", [b]))[0];
		if (!offer) throw new Error(`no offer of ${b} is registered, which the launch gate's pass registers`);
		const charge = String(await w.executor("pay", { business: b, email, amount_cents: Number(offer.price_cents) }));
		const sale = (await w.q("select id, order_ref, offer, customer from processor_event where connector = $1 and business = $2 and type = 'charge.succeeded' and charge = $3", [connector, b, charge]))[0];
		if (!sale) throw new Error(`the executor stored no charge.succeeded of ${charge} at ${connector} for ${b}`);
		if (sale.offer !== offer.digest || sale.customer !== customer) throw new Error(`the sale names offer ${String(sale.offer)} and customer ${String(sale.customer)}, not ${String(offer.digest)} and ${customer}`);
		deploy.sale = charge;
		return [...contact, `POST /checkout/${b} opened checkout/${String(sale.order_ref)} at ${connector} for offer ${String(offer.digest)} and ${customer}`, `charge ${charge} stored as processor_event ${String(sale.id)}`];
	});
	// The ledger's record: reconcile.daily posts each stored processor event (spec 05), so the sale's journal.posted names
	// its connector and event, which is the checkout area's evidence (packages/control/tools/launch.ts EVIDENCE).
	step(POSTED_DAY, "pilot: the daily reconcile posts the venture's test-mode sale to the ledger", async () => {
		const b = need(pilot, "pilot venture");
		const charge = need(deploy.sale ?? null, "the test-mode sale");
		const rows = await w.q(`${EVIDENCE.checkout("$1", "$2")} and p.charge = $3`, [w.entity, b, charge]);
		if (!rows.length) throw new Error(`reconcile.daily posted no journal.posted of ${charge} at the venture's own connector`);
		deploy.posted = String(rows[0]!.id);
		return rows.map((r) => `journal.posted ${String(r.id)} of ${charge}`);
	});
	// The checkout area (L24, L26): control's minute tick opens gm.launch_tests for the incubating venture's GM once its
	// sale is posted, and the GM's session, which the runner started on it, records the checkout test's sale with
	// launch.tests, which control checks on the log. The task is P1, due a day after it opens.
	step(POSTED_DAY + P1_FOLLOW_UP_DAYS, "pilot: control opens gm.launch_tests on the posted sale, and the GM's session records the checkout area", async () => {
		const b = need(pilot, "pilot venture");
		const posted = need(deploy.posted ?? null, "the sale's posting");
		const task = (await w.q("select t.id, count(r.id)::int as runs from task t join task_type y on y.id = t.task_type left join agent_run r on r.task = t.id where y.name = 'gm.launch_tests' and t.business = $1 group by t.id order by t.id limit 1", [b]))[0];
		if (!task) throw new Error(`control opened no gm.launch_tests for ${b} on its posted sale ${posted}`);
		const tested = await log("launch.tested", ['"area": "checkout"', `"evidence": "${posted}"`], SALE_DAY * DAY, `the GM's session on ${String(task.id)} (${String(task.runs)} run(s)) recorded no checkout test`);
		// The session's report goes through the task type's acceptance: a refused judgment leaves the task open past its due.
		const refused = await w.q("select payload ->> 'reason' as reason from event where type = 'task.judged' and payload ->> 'task' = $1 and not (payload ->> 'accepted')::boolean", [task.id]);
		if (refused.length) throw new Error(`the GM's report on ${String(task.id)} was refused: ${refused.map((r) => String(r.reason)).join("; ")}`);
		return [`gm.launch_tests ${String(task.id)} with ${String(task.runs)} run(s)`, ...tested];
	});

	// Pilot: the venture's m365-mail connector is live before the launch (L74). Its first landed call, the GM's reply on
	// day 1.88, made it tested, and the connectors pass moved it on to live in the same transaction, naming the operator's
	// clear of its vault exception as the evidence, since that clear records the bootstrap.
	const MAIL_LIVE = "pilot: the venture's m365-mail connector goes live once its first landed call makes it tested, on the operator's clear of its vault exception";
	step(LAUNCH_DAY - 1 / 24, MAIL_LIVE, async () => {
		const mail = need(site.mail ?? null, "the operator's clear of the mailbox's vault exception");
		const state = String((await w.q("select state from connector where id = $1", [mail.connector]))[0]?.state ?? "none");
		const tested = await log("connector.transitioned", [`"connector": "${mail.connector}"`, '"to": "tested"'], APP_DAY * DAY, `the venture's m365-mail connector ${mail.connector} is ${state}: no call through it landed`);
		const live = await log("connector.transitioned", [`"connector": "${mail.connector}"`, '"to": "live"', `"evidence": "${mail.cleared}"`], APP_DAY * DAY, `the venture's m365-mail connector ${mail.connector} is ${state}, and no move to live names the operator's clear ${mail.cleared}`);
		if (state !== "live") throw new Error(`the venture's m365-mail connector ${mail.connector} is ${state} after its move to live`);
		return [...tested, ...live];
	});

	// Pilot: the GM's launch, verified by the venture's director, on the first paid order and the launch tests on file.
	// L74: control refuses it connector_not_live while a connector a launch plan step made is not live.
	step(LAUNCH_DAY, LAUNCH, async () => {
		const b = need(pilot, "pilot venture");
		await as("gm", b, (s) => s.submit("venture.propose_move", { event: "launched" }));
		const refused = await as("ceo", b, (s) => s.decide(b, { verify: "launched" }).then(() => null, (e) => (e instanceof Refused ? e.reason : Promise.reject(e))));
		if (refused === null) return log("venture.transitioned", [b, '"to": "operating"'], LAUNCH_DAY * DAY, "the launch recorded no transition");
		if (refused === "no_paid_order") throw new Error(`the launch was refused no_paid_order: ${after(SALE)}`);
		if (refused === "connector_not_live") {
			const waiting = (await w.q("select provider || ' ' || id || ' ' || state as k from connector where business = $1 and state not in ('live', 'revoked') order by id", [b])).map((k) => String(k.k));
			throw new Error(`the launch was refused connector_not_live: ${waiting.join(", ")}${waiting.some((k) => k.startsWith("m365-mail ")) ? `; the mailbox's row: ${after(MAIL_LIVE)}` : ""}`);
		}
		launchRefused(refused, (await w.q("select area from launch_test where business = $1 order by area", [b])).map((t) => String(t.area)));
	});

	// Pilot: control's hourly synthetic checks of the released site (spec 14's cycle table), each a synthetic.checked event
	// of the business. They read only operating ventures, so the pilot's site is checked once its launch has passed.
	step(LAUNCH_DAY + 1 / 24, "pilot: the hourly synthetic checks run on the venture's site", async () => {
		const b = need(pilot, "pilot venture");
		const state = String((await w.q("select state from business where id = $1", [b]))[0]!.state);
		const rows = await w.q("select chain || ':' || seq || ' ' || id as ev from event where business = $1 and type = 'synthetic.checked' order by chain, seq", [b]);
		if (rows.length) return rows.map((r) => `synthetic.checked ${String(r.ev)}`);
		throw new Error(state === "operating" ? `no synthetic.checked for ${b} while it operates: a defect` : `no synthetic.checked for ${b}: the checks read only operating ventures, and the pilot is ${state} because its launch failed: ${after(LAUNCH)}`);
	});

	// The research team through the runner: control opens the Research lead's weekly review, the runner runs it on the
	// fake CLI with rehearsal/agents' script, and the ranking lands as the cycle's output.
	step(4, "research memo: the research team's weekly ranking lands through the runner", async () =>
		log("cycle.completed", '"cycle": "research.weekly_review"', 0, "the Research lead's weekly review produced no ranking: control opens its task, and the runner's session reports the ranking through control's /tool"),
	);

	// Memory review: the CEO proposes a portfolio lesson, the independent reviewer verifies it, it expires at its review
	// date, and a current search counts its retrieval for the weekly sample. control's brain cycles run on the worker.
	step(2.5, "memory review: a claim is proposed and verified", async () => {
		const at = w.now();
		// Due early enough that a brain.reverify before day 9.5 expires it (claimReviewBy): the restore drill on day 10 stops
		// the mains, and they stay stopped while its reconciliation finds an unexplained effect.
		const source = String((await w.q("select id from event where entity = $1 and type = 'journal.posted' order by seq limit 1", [w.entity]))[0]?.id);
		claim = await as("ceo", null, async (s) => (await s.call("propose_claim", { path: "portfolio/rehearsal-refunds-early.md", scope: "portfolio", title: "Refunds arrive early", description: "Refunds arrive early.", kind: "other", data_class: "business_internal", source, observed_at: at.slice(0, 10), confidence: "medium", review_by: claimReviewBy(at), body: "Most refund requests arrive within two days of the first charge." })).claim as MemoryClaimId);
		await as("independent_reviewer", null, async (s) => {
			await s.query("claims", { claim, historical: true });
			await s.decide(claim!, { act: "verify" });
		});
		const { hits } = (await as("ceo", null, (s) => s.query("claims", { search: "refund requests first two days" }))) as { hits: { claim: string }[] };
		if (!hits.some((h) => h.claim === claim)) throw new Error(`a search finds no verified claim ${claim}: ${JSON.stringify(hits)}`);
		return [...(await log("claim.proposed", claim, 2.5 * DAY, "no claim was proposed")), ...(await log("claim.transitioned", [claim, '"act": "verify"'], 2.5 * DAY, "the claim's verify recorded nothing"))];
	});
	// The claim's expire comes from the first Sunday's brain.reverify (04:00 in the night's zone) after its review_by, on
	// day 8.15 of a night that starts on a Saturday: the step cites the expire, the reverify that completed at or after it,
	// and day 9's brain.bundle (02:00, day 9.06).
	step(9.5, "memory review: the claim expires, and the weekly re-verification and nightly bundle run", async () => {
		const c = need(claim, "claim");
		const why = (cycle: string) => `control ran no ${cycle}: it needs BRAIN_DIR, BRAIN_WORKER_URL and BRAIN_BUNDLES, and the brain worker`;
		const out = await log("claim.transitioned", [c, '"act": "expire"'], 2.5 * DAY, "G-45's expire, which brain.reverify runs first, did not expire the claim");
		const [expired] = await w.q("select at from event where entity = $1 and type = 'claim.transitioned' and strpos(payload::text, $2) > 0 and strpos(payload::text, $3) > 0 order by at limit 1", [w.entity, c, '"act": "expire"']);
		const since = new Date(expired!.at as string | Date).toISOString();
		out.push(...(await onLog(w.q, w.said, { entity: w.entity, type: "cycle.completed", ref: '"cycle": "brain.reverify"', since }, `${why("brain.reverify")} after the claim's expire`)));
		out.push(...(await log("cycle.completed", '"cycle": "brain.bundle"', 9 * DAY, `${why("brain.bundle")} on day 9`)));
		return out;
	});

	// The market test's advertising (L164), a purchase no connector can make (L163): the owner records the advertising
	// service's prepaid budget as its price. The open pilot's inbox asks its GM for the advertising, the GM asks for the
	// purchase on the test's own money, and the role above approves it. control reserves the money and asks the owner on the
	// Weekly batch, who buys it at the vendor and says so there. The next bank.feed cycle reads the card's charge and settles
	// the reservation, so nothing goes to suspense.
	const ADS = { vendor: "example-ads", merchant: "Example Ads", cents: TEST_CENTS, line: "rehearsal-card-charge" } as const;
	const BUY = { asked: 6.2, bought: 6.2 + 2 / 24, settled: 6.2 + 5 / 24 } as const;
	let bought: string | null = null;
	step(BUY.asked, "purchase: the owner records an advertising service and its price, the pilot's GM asks for its market test's advertising there, and the role above approves it", async () => {
		const b = need(pilot, "pilot venture");
		const test = need(experiment, "market test");
		const { vendor, merchant, cents } = ADS;
		await w.owner.vendor({ vendor, merchant, checkout_domain: "buy.ads.example.com", payment_ref: "Rehearsal card" }, { amount: (cents / 100).toFixed(2), source: "ads.example.com/prepaid" });
		const terms = { period: "once", unit_cents: cents, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
		const asked = await as("gm", b, async (s) => {
			const { waiting } = (await s.query("inbox")) as { waiting: { item: string; kind: string }[] };
			if (!waiting.some((x) => x.item === test && x.kind === "experiment.run")) throw new Error(`the GM's inbox does not ask for ${test}'s advertising`);
			const seen = (await s.query("venture")) as { ceilings: { ceiling: string; kind: string }[]; market_test: { loss_cap: string } };
			const ceilings = [...seen.ceilings.filter((c) => c.kind === "tranche").map((c) => c.ceiling), seen.market_test.loss_cap];
			const draft = { kind: "purchase", vendor, account: "5200", category: "pilot", ceilings, experiment: test, terms, instructions: "Prepay the budget, and place the registered advert for 30 days.", expires_at: approved().expires_at };
			return { task: s.task, request: String((await s.request(draft)).request) };
		});
		bought = asked.request;
		await decidePending(asked.task, b);
		return [...(await log("vendor.recorded", [`"vendor": "${vendor}"`, `"unit_cents": ${cents}`], BUY.asked * DAY, "the owner's price recorded nothing")), ...(await log("approval.decided", bought, BUY.asked * DAY, "nobody approved the purchase"))];
	});
	step(BUY.bought, "purchase: control asks the owner on the Weekly batch, and the owner buys it at the vendor and says so there", async () => {
		const request = need(bought, "approved purchase");
		const [item] = await w.q("select payload ->> 'owner_exception' as id from event where type = 'owner.exception_opened' and payload ->> 'by_hand' = $1", [request]);
		if (!item) throw new Error(`control never asked the owner to make purchase ${request}`);
		await w.executor("bankLine", { id: ADS.line, cents: -ADS.cents, counterparty: ADS.merchant });
		await w.owner.clear(String(item.id), { hand_outcome: "done", hand_reason: "" });
		return log("action.transitioned", [request, '"trigger": "owner_did"'], BUY.asked * DAY, "the owner's answer moved the request nowhere");
	});
	step(BUY.settled, "purchase: the bank feed reads the card's charge, which settles the purchase's reservation", async () => {
		const [held] = await w.q("select id from reservation where action_request = $1", [need(bought, "approved purchase")]);
		if (!held) throw new Error("treasury reserved nothing for the purchase");
		return log("reservation.settled", [String(held.id), referenceKey(MERCURY, ADS.line)], BUY.bought * DAY, "the card's charge settled no purchase");
	});
	// The registered window is longer than the night, so no grade can end it here: the reviewer's early one is refused.
	step(BUY.settled, "market test: the GM reads the test control started at that purchase, and the reviewer cannot grade it before its window ends", async () => {
		const test = need(experiment, "market test");
		const seen = (await as("gm", need(pilot, "pilot venture"), (s) => s.query("venture"))).market_test?.results as { started_at: string | null; ends_at: string | null; paid_orders: number; spend_cents: number } | undefined;
		// The pilot's one sale came before the advert, so it is none the test brought.
		if (!seen?.started_at || seen.spend_cents !== ADS.cents || seen.paid_orders !== 0) throw new Error(`the test's results are ${JSON.stringify(seen)}, not a window begun by ${ADS.cents} cents of advertising with no order yet`);
		const early = await as("independent_reviewer", null, (s) =>
			s.submit("experiment.grade", { experiment: test, notes: "Read before its window ended." }).then(
				() => "taken",
				(e) => {
					if (e instanceof Refused) return e.reason;
					throw e;
				},
			),
		);
		if (early !== "window_open") throw new Error(`the reviewer's early grade was ${early}, not refused window_open`);
		return [`${test} runs from ${seen.started_at} to ${String(seen.ends_at)}, with ${seen.spend_cents} cents spent and ${seen.paid_orders} orders`, `experiment.grade refused ${early}`];
	});

	// The operational miss the turnaround starts from. A 21-day night closes no 30-day window, so G-42's contribution and
	// refund-rate triggers cannot fire, and spec 10 counts "an S1 ticket filed in the window" as a material operational
	// miss: the GM files cus-b's day-5 mail, a paid order with no download link, as an S1 that breaks checkout. It comes
	// after the night's last sale, since the S1 holds the venture's checkout until its fix ships.
	step(10.5, "operational miss: the GM files cus-b's undelivered order as an S1", async () => {
		const b = w.operating;
		const asked = String((await w.q("select graph_id from mail_message where business = $1 order by received_at limit 1", [b]))[0]?.graph_id ?? "none");
		const ticket = String(
			(
				await as("gm", b, (s) =>
					s.submit("ticket.file", { type: "bug", severity: "S1", breaks: ["checkout"], summary: "A paid order sent no download link", source: "support_case", found_by: "the customer's mail of day 5", evidence: { mail: asked, expected: "the download link after the payment", actual: "no mail came" } }),
				)
			).ticket,
		);
		return log("ticket.transitioned", ticket, 10.5 * DAY, "the S1 recorded no ticket.transitioned");
	});

	// The S1's fix (L79.3, L92, L122). control opens the ticket's qa.triage_ticket, and the session on it, the GM's while the
	// venture has no QA, triages the ticket, which makes its P0 task due. The operating venture starts with no GitLab
	// project, so the runner's first try of that developer.fix_s1_ticket task meets the executor's no_project, which control records once as the Platform lead's
	// sandbox alert. The Platform lead then requests the venture's gitlab.create_project from its inbox, and each role
	// the authority routes it to approves it. control's minute tick sends it, the executor starts the GitLab VM and makes
	// the project at the fake GitLab, and confirms the effect; the watchdog's next pass clears the alert, control asks the
	// executor for the venture's sandbox tokens again, and the runner's session on the P0 task claims the ticket, names its
	// merge request and reports ticket.fix, which control's ticket.fix check accepts. Once that session ends, control opens
	// qa.review_fix for the QA the venture hired with its project (L140). The QA's session approves the commit it read, the
	// executor's hourly dispatch runs the merge request's CI on the venture's runner and merges that commit once it is green.
	// After the request and the hire every act is a process's, which the rows only read.
	const FIX = { request: 10.5 + 3 / 24, project: 10.5 + 5 / 24, cleared: 10.5 + 6 / 24, fixed: 11, merged: 11.5, built: 11.5 + 2 / 24 } as const;
	const noProject = (b: string) => `"key": "sandbox/no_project/${b}"`;
	const fix: { task?: string; request?: string } = {};
	const FIX_REQUESTED = "operational fix: control alerts the Platform lead once that the venture has no GitLab project, and the Platform lead requests its gitlab.create_project, which each role the authority routes it to approves";
	step(FIX.request, FIX_REQUESTED, async () => {
		const b = w.operating;
		const task = String((await w.q("select p0_task from ticket where business = $1 and severity = 'S1' and p0_task is not null order by filed_at, id limit 1", [b]))[0]?.p0_task ?? "");
		if (!task) throw new Error(`no S1 of ${b} has a P0 task for the project to unblock`);
		const alert = await log("watchdog.alert", [noProject(b), '"state": "open"'], 10.5 * DAY, "control recorded no sandbox alert, so the runner's try of the S1's developer.fix_s1_ticket met no no_project");
		const asked = await as("platform_lead", b, async (s) => ({ task: s.task, request: String((await s.request({ kind: "gitlab.create_project", expires_at: approved().expires_at })).request) }));
		Object.assign(fix, { task, request: asked.request });
		if (!(await decidePending(asked.task, b)).includes(asked.request)) throw new Error(`request ${asked.request} was not waiting on an approver`);
		return [...alert, ...(await log("action.requested", asked.request, FIX.request * DAY, "the request recorded nothing")), ...(await log("approval.decided", asked.request, FIX.request * DAY, "the approval recorded nothing"))];
	});
	step(FIX.project, "operational fix: control's minute tick sends the venture's gitlab.create_project, and the executor makes its project at the fake GitLab and confirms the effect", async () => {
		const request = need(fix.request ?? null, "operating venture's gitlab.create_project request");
		const executed = await log("action.executed", [`"action_request": "${request}"`, '"trigger": "effect_confirmed"'], FIX.request * DAY, "the executor recorded no confirmed gitlab.create_project");
		const p = (await w.executor("project", { business: w.operating })) as { project: number } | null;
		if (!p) throw new Error(`no project of ${w.operating} at the fake GitLab`);
		return [...executed, `project ${p.project} at the fake GitLab`];
	});
	// The operating venture had no launch plan, whose runner step makes this connector live, so the night does.
	step(FIX.project, "operational fix: the venture hires a QA, who wrote no part of the fix, and its runner goes live", async () => {
		const b = w.operating as BusinessId;
		await w.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'gitlab-runner', 'live')", [newId("connector"), b]);
		return [...(await hiredLog(await hires({ business: b }, [{ skill: "qa", type: "qa.review_fix", allowance_bps: 300 }]), FIX.project)), `connector gitlab-runner of ${b}`];
	});
	step(FIX.cleared, "operational fix: the watchdog clears the Platform lead's sandbox alert, since the venture's gitlab.create_project made its project", async () =>
		log("watchdog.alert", [noProject(w.operating), '"state": "cleared"'], FIX.request * DAY, "the watchdog kept the sandbox alert after the project was made"),
	);
	step(FIX.fixed, "operational fix: the sessions triage the S1, claim it and name its merge request from the venture's sandbox, and control's ticket.fix check accepts the fix's report", async () => {
		const task = need(fix.task ?? null, "S1's P0 task");
		const [ticket] = await w.q("select id, state from ticket where p0_task = $1", [task]);
		if (ticket?.state !== "in_review") throw new Error(`the S1 ${String(ticket?.id)} is ${String(ticket?.state)}, not in review: its sessions triage it, claim it and name its merge request`);
		const moves = (await Promise.all(["triaged", "in_progress", "in_review"].map((to) => log("ticket.transitioned", [`"ticket": "${String(ticket.id)}"`, `"to": "${to}"`], 10.5 * DAY, `no session moved the S1 to ${to}`)))).flat();
		const mr = (await w.executor("mergeRequest", { business: w.operating, iid: 1 })) as { title: string; state: string; changed: string[] } | null;
		if (!mr || !mr.changed.includes("test/delivery.test.js")) throw new Error(`the developer's session pushed no fix with its regression test to ${w.operating}'s project: ${JSON.stringify(mr)}`);
		const runs = await w.q("select id, outcome from agent_run where task = $1 order by started_at, id", [task]);
		const reported = (await w.q("select run from task_report where task = $1 and kind = 'ticket.fix' order by recorded_at, run", [task]))[0]?.run;
		if (!reported) throw new Error(`the S1's P0 task ${task} has ${runs.length} run(s) and no ticket.fix report`);
		const judged = await log("task.judged", [`"task": "${task}"`, '"via": "check"', '"accepted": true'], FIX.request * DAY, "control's ticket.fix check accepted no report");
		return [...moves, `merge request !1 (${mr.state}) "${mr.title}" changes ${mr.changed.join(", ")}`, ...runs.map((r) => `agent_run ${String(r.id)} ${String(r.outcome)}`), `task_report ticket.fix of ${String(reported)}`, ...judged, ...(await log("task.done", task, FIX.request * DAY, "the accepted fix closed no task"))];
	});
	step(FIX.merged, "operational fix: QA's session approves the commit it fetched and tested, and the executor merges that commit once its CI is green on the venture's runner", async () => {
		const [t] = await w.q("select id, state, fixers from ticket where p0_task = $1", [need(fix.task ?? null, "S1's P0 task")]);
		const [review] = await w.q("select r.id::text, r.commit_sha, r.approved, r.reviewer, m.reason, m.merge_commit from fix_review r left join fix_review_merge m on m.review = r.id where r.ticket = $1 order by r.id desc limit 1", [t?.id]);
		if (!review?.approved || (t!.fixers as string[]).includes(String(review.reviewer))) throw new Error(`no QA approved the fix of ${String(t?.id)}: ${JSON.stringify(review ?? null)}`);
		const mr = (await w.executor("mergeRequest", { business: w.operating, iid: 1 })) as { state: string; main: string } | null;
		if (mr?.state !== "merged" || !review.merge_commit) throw new Error(`the approved fix did not reach main: merge request ${JSON.stringify(mr)}, merge ${JSON.stringify(review)}`);
		if (mr.main !== review.commit_sha) throw new Error(`main is at ${mr.main}, not the reviewed ${String(review.commit_sha)}`);
		return [
			...(await log("fix.reviewed", [`"ticket": "${String(t!.id)}"`, `"commit": "${String(review.commit_sha)}"`], FIX.project * DAY, "the review recorded no fix.reviewed")),
			...(await log("fix.merged", [`"ticket": "${String(t!.id)}"`, `"commit": "${String(review.commit_sha)}"`], FIX.project * DAY, "the executor recorded no fix.merged")),
			`main at ${mr.main}, the commit ${String(review.reviewer)} reviewed`,
		];
	});
	step(FIX.built, "operational fix: the executor builds the image of the merged commit in the venture's own repository of the ventures' registry", async () => {
		const [r] = await w.q("select m.merge_commit from fix_review_merge m join fix_review r on r.id = m.review join ticket t on t.id = r.ticket where t.p0_task = $1 and m.merged order by m.review desc limit 1", [need(fix.task ?? null, "S1's P0 task")]);
		const commit = String(need(r?.merge_commit ?? null, "merge of the S1's fix"));
		const [build] = await w.q("select state, image, detail from image_build where business = $1 and commit_sha = $2 order by id desc limit 1", [w.operating, commit]);
		if (build?.state !== "built" || !String(build.image).includes(`/ventures/${w.operating.toLowerCase()}@sha256:`)) throw new Error(`the executor built no image of ${commit}: ${JSON.stringify(build ?? null)}`);
		return [...(await log("image_build.ended", [`"commit": "${commit}"`, '"state": "built"'], FIX.project * DAY, "the built image recorded nothing")), String(build.image)];
	});

	// Turnaround: control's daily evaluation moves the operating venture to watch (G-42), then its director authorizes a
	// dated recovery experiment, which moves it to turnaround.
	step(12, "turnaround: control's evaluation moves the venture to watch, and its director authorizes recovery", async () => {
		const b = w.operating;
		const watched = await w.q(LOGGED_SQL, [w.entity, "venture.transitioned", w.iso(0), ['"to": "watch"']]);
		if (!watched.some(() => true)) {
			const verdicts = await w.q("select verdict, reason, count(*)::int as n from venture_evaluation where business = $1 group by 1, 2 order by 1, 2", [b]);
			throw new Error(`control's evaluation never moved ${b} to watch; its verdicts: ${verdicts.map((r) => `${String(r.verdict)} ${String(r.reason)} x${String(r.n)}`).join(", ") || "none"}`);
		}
		await as("ceo", b, (s) => s.submit("venture.recovery", { business: b, hypothesis: "A clearer download page cuts the refund requests.", deadline: w.iso(15 * DAY), spend_ceiling_cents: 2_000, exit_contribution_cents: 0, exit_refund_rate_bps: 1_000 }));
		return [...watched.map((x) => `venture.transitioned ${String(x.ev)}`), ...(await log("venture.transitioned", '"to": "turnaround"', 0, "the recovery recorded no move"))];
	});

	// The owner's delegation of a permission kind to a role, signed once: a role that already holds one keeps it.
	const delegated = async (role: RoleId, kind: string, what: string): Promise<void> => {
		const held = (await w.q("select version, revoked from delegation where role = $1 and kind = $2 order by version desc limit 1", [role, kind]))[0];
		if (held && held.revoked === false) return;
		const version = held ? Number(held.version) + 1 : 1;
		await one(w.auth.delegate(w.ownerSign({ role, kind, scope: { entity: w.entity }, limits: {}, version, revoked: false })) as never, what);
	};

	// Customer mail (lead decision L34): the GM's mail.inbound runs answer each customer's mail through control's /tool.
	// Then the owner accepts each answered task, since mail.inbound's acceptance is a person's, and the approver the
	// authority routed each of its requests to decides it, under the owner's delegation of the kind's permission. Control's
	// minute dispatch then sends the reply and the refund through the executor's core (L42), and the customers' rows find
	// the provider calls.
	const ANSWERED_SQL = `select t.id from task t join task_type tt on tt.id = t.task_type where t.business = $1 and tt.name = 'mail.inbound'
		and exists (select from task_report r where r.task = t.id and r.kind = 'mail.handled') and not exists (select from task_acceptance a where a.task = t.id) order by t.id`;
	const PENDING_SQL = `select q.id, q.action ->> 'kind' as kind, h.approvers from action_request q
		cross join lateral (select approvers from approval_hop x where x.action_request = q.id order by hop desc limit 1) h
		where q.task = $1 and q.state = 'pending_approval' order by q.id`;
	// Each pending request of a task, approved by every title its latest hop routes it to, each in its own session, and the
	// owner on the console's Approvals page: the request ids decided.
	const decidePending = async (task: string, business: string): Promise<string[]> => {
		const decided: string[] = [];
		for (const r of await w.q(PENDING_SQL, [task])) {
			const id = String(r.id);
			for (const title of r.approvers as string[]) {
				if (title === "owner") {
					await w.owner.decide(id, "approved");
					continue;
				}
				if (!isTitle(title)) throw new Error(`${String(r.kind)} ${id} waits on ${title}, whom the night does not play`);
				await delegated(title === "gm" ? await gmOf(business) : w.roles[title]!, ACTION_KINDS[String(r.kind) as keyof typeof ACTION_KINDS].permission, `the ${title}'s delegation to decide ${String(r.kind)}`);
				await as(title, business, (s) => s.decide(id, approved()));
			}
			decided.push(id);
		}
		return decided;
	};
	// The owner's acceptance (L82 D7): the owner signs in at the console's own process and posts the Results page's
	// form, and control's acceptByPerson records task.judged with that console session. The row cites the event and the
	// session; an acceptance with no session did not come through the console.
	const JUDGED_SQL = `select chain || ':' || seq || ' ' || id as ev, payload -> 'session' ->> 'id' as session from event
		where entity = $1 and type = 'task.judged' and payload ->> 'task' = $2 and payload ->> 'via' = 'person' and at >= $3::timestamptz order by chain, seq desc limit 1`;
	const accepted = async (task: string, run: string | undefined, day: number): Promise<string[]> => {
		await w.owner.accept(task, run);
		const ev = (await w.q(JUDGED_SQL, [w.entity, task, toSecond(w.iso(day * DAY))]))[0];
		if (!ev) throw new Error(`the owner's acceptance of ${task} recorded no task.judged`);
		if (!ev.session) throw new Error(`task.judged ${String(ev.ev)} names no console session, so the acceptance of ${task} did not come through the console`);
		return [`task.judged ${String(ev.ev)} with console session ${String(ev.session)}`];
	};
	for (const day of [5.5, 6.5])
		step(day, "customer mail: the owner accepts the GM's answer, and each request's routed approver decides it", async () => {
			const b = w.operating;
			const tasks = (await w.q(ANSWERED_SQL, [b])).map((t) => String(t.id));
			if (!tasks.length) throw new Error(`no mail.inbound task of ${b} reported mail.handled for the owner to accept: the GM's answer never ran`);
			const judged: string[] = [];
			const decided: string[] = [];
			for (const task of tasks) {
				const run = String((await w.q("select run from task_report where task = $1 and kind = 'mail.handled' order by recorded_at desc, run desc, n desc limit 1", [task]))[0]?.run);
				judged.push(...(await accepted(task, run, day)));
				decided.push(...(await decidePending(task, b)));
			}
			const signed = (await Promise.all(decided.map((r) => log("approval.decided", r, day * DAY, "the approval recorded nothing")))).flat();
			return [...judged, ...signed];
		});

	// The contact change (L60, L63): on CONTACT_CHANGE.day the customer writes from a new address, the email canary
	// (run.ts), naming its order. The GM's mail.inbound run hands it to Compliance with that order and requests nothing;
	// the owner's acceptance of the GM's answer opens Compliance's compliance.contact_change task (control's onAccept), and
	// Compliance's run requests customer.change_contact naming the customer and the lead, never an address.
	const handedOff = async (b: string) =>
		w.q(
			`select t.id, m.graph_id as lead from task t join task_type tt on tt.id = t.task_type join mail_message m on m.task = t.id
			where t.business = $1 and tt.name = 'mail.inbound' and exists (select from task_report r where r.task = t.id and r.kind = 'mail.handled' and r.body ? 'contact_change') order by t.id`,
			[b],
		);
	const changeTasks = async (b: string) => w.q("select t.id, t.input from task t join task_type tt on tt.id = t.task_type where t.business = $1 and tt.name = 'compliance.contact_change' order by t.id", [b]);
	const changeFor = async () => String((await w.q(CONTACT_SQL, [w.entity, customer(CONTACT_CHANGE.customer).email]))[0]?.customer ?? "");
	step(CONTACT_CHANGE.day + 0.5, "contact change: the owner accepts the GM's hand-off, which opens Compliance's task with the customer and the lead", async () => {
		const b = w.operating;
		const handed = await handedOff(b);
		if (!handed.length) throw new Error(`no mail.inbound task of ${b} handed a contact change to Compliance: the GM's answer to ${CONTACT_CHANGE.customer}'s mail of day ${CONTACT_CHANGE.day} never ran`);
		const judged: string[] = [];
		for (const t of handed) {
			const run = String((await w.q("select run from task_report where task = $1 and kind = 'mail.handled' order by recorded_at desc, run desc, n desc limit 1", [t.id]))[0]?.run);
			judged.push(...(await accepted(String(t.id), run, CONTACT_CHANGE.day)));
		}
		const opened = await changeTasks(b);
		const want = { customer: await changeFor(), lead: String(handed[0]!.lead) };
		const input = opened[0]?.input as Record<string, unknown> | undefined;
		if (opened.length !== 1 || Object.keys(input ?? {}).length !== 2 || input?.customer !== want.customer || input?.lead !== want.lead) throw new Error(`control opened ${opened.length} compliance.contact_change tasks for ${b}, with ${JSON.stringify(opened.map((o) => o.input))}, not one with ${JSON.stringify(want)}`);
		return [...judged, ...(await log("task.created", String(opened[0]!.id), CONTACT_CHANGE.day * DAY, "Compliance's task recorded no task.created"))];
	});
	// The request waits on the GM. A pending contact refuses every new message to the customer (contact_pending), and
	// the wind-down notice of day 13 goes to each confirmed customer, so the GM approves after day 13.5 decided them.
	const changeRequest = async (b: string) =>
		(await w.q("select q.id, q.state, q.task, q.action from action_request q join task t on t.id = q.task join task_type tt on tt.id = t.task_type where t.business = $1 and tt.name = 'compliance.contact_change' and q.action ->> 'kind' = 'customer.change_contact' order by q.id", [b]))[0];
	const CHANGE_REQUESTED = "contact change: Compliance's session requests customer.change_contact naming the customer and the lead, never an address";
	step(CONTACT_CHANGE.day + 0.75, CHANGE_REQUESTED, async () => {
		const b = w.operating;
		const q = await changeRequest(b);
		if (!q) throw new Error(`Compliance's compliance.contact_change run of ${b} requested no customer.change_contact: ${(await changeTasks(b)).length} task(s) open`);
		const action = q.action as { customer?: string; lead?: string };
		const lead = String((await handedOff(b))[0]?.lead);
		if (q.state !== "pending_approval" || action.customer !== (await changeFor()) || action.lead !== lead) throw new Error(`request ${String(q.id)} is ${String(q.state)} for ${String(action.customer)} on lead ${String(action.lead)}, not pending for ${CONTACT_CHANGE.customer}'s customer on lead ${lead}`);
		// G-25: the action holds neither the new address, which the lead's sender and the contact_request row hold, nor the
		// address on file.
		const addresses = await w.q(
			"select from_address as a from mail_message where business = $1 and graph_id = $2 union select address from contact_request where business = $1 and customer = $3 union select address from customer_contact where business = $1 and customer = $3",
			[b, lead, action.customer],
		);
		if (addresses.length < 2 || addresses.some((r) => JSON.stringify(q.action).includes(String(r.a)))) throw new Error(`request ${String(q.id)}'s action holds a customer's address, or no address was found to check (G-25)`);
		return log("action.requested", String(q.id), CONTACT_CHANGE.day * DAY, "the request recorded no action.requested");
	});
	step(13.75, "contact change: the venture's GM approves it, which records the new address pending and changes no contact on file", async () => {
		const b = w.operating;
		const q = await changeRequest(b);
		if (!q) throw new Error(`no customer.change_contact of ${b} waits on the GM: ${after(CHANGE_REQUESTED)}`);
		const decided = await decidePending(String(q.task), b);
		if (!decided.includes(String(q.id))) throw new Error(`request ${String(q.id)} was not waiting on an approver: it is ${String(q.state)}`);
		const latest = (await w.q("select state from customer_contact where business = $1 and customer = $2 order by recorded_at desc, seq desc limit 1", [b, await changeFor()]))[0];
		if (latest?.state !== "pending") throw new Error(`the approval left ${CONTACT_CHANGE.customer}'s latest contact ${String(latest?.state)}, not pending`);
		return log("approval.decided", String(q.id), 13.75 * DAY, "the approval recorded nothing");
	});
	// The confirmation (L65): the GM's approval opened Compliance's compliance.contact_confirmation task in its own
	// transaction, and Compliance's run requests a mail.send with no body to the customer, which binds the old address's
	// row and the pending contact's confirmation body. It is decided after the commercial close of day 14, which counts
	// an approved message with no sale as a live campaign. The routed approver decides it, control's minute dispatch sends
	// it through the executor's SendGrid connector, and the customer posts the link from the old address's inbox.
	const confirmation = async (b: string) => {
		const tasks = await w.q("select t.id, t.input from task t join task_type tt on tt.id = t.task_type where t.business = $1 and tt.name = 'compliance.contact_confirmation' order by t.id", [b]);
		const requests = await w.q("select q.id, q.state, q.action from action_request q join task t on t.id = q.task join task_type tt on tt.id = t.task_type where t.business = $1 and tt.name = 'compliance.contact_confirmation' order by q.id", [b]);
		return { tasks, request: requests.length === 1 ? requests[0] : undefined, requests: requests.length };
	};
	const CONFIRMATION_DECIDED = "contact change: Compliance's confirmation run requests the mail with no body, bound to the old address, and its routed approver decides it";
	step(14.25, CONFIRMATION_DECIDED, async () => {
		const b = w.operating;
		const customer = await changeFor();
		const { tasks, request: q, requests } = await confirmation(b);
		if (tasks.length !== 1 || JSON.stringify(tasks[0]!.input) !== JSON.stringify({ customer })) throw new Error(`the GM's approval opened ${tasks.length} compliance.contact_confirmation tasks for ${b}, with ${JSON.stringify(tasks.map((t) => t.input))}, not one for ${CONTACT_CHANGE.customer}'s customer`);
		if (!q) throw new Error(`Compliance's compliance.contact_confirmation run of ${b} made ${requests} requests, not one mail.send`);
		const action = q.action as { kind?: string; to?: { customer?: string }; contact?: string; body_sha256?: string };
		const row = async (state: string) => (await w.q("select seq::text as seq, confirmation_sha256 from customer_contact where business = $1 and customer = $2 and state = $3 order by recorded_at desc, seq desc limit 1", [b, customer, state]))[0];
		const [old, pending] = [await row("confirmed"), await row("pending")];
		const bound = action.kind === "mail.send" && action.to?.customer === customer && action.contact === old?.seq && action.body_sha256 === pending?.confirmation_sha256;
		if (q.state !== "pending_approval" || !bound || JSON.stringify(action).includes("@")) throw new Error(`request ${String(q.id)} is ${String(q.state)}, and its action ${bound ? "holds an address" : "does not bind the old address's row and the pending contact's confirmation body"}`);
		const decided = await decidePending(String(tasks[0]!.id), b);
		if (!decided.includes(String(q.id))) throw new Error(`request ${String(q.id)} was not waiting on an approver`);
		return [...(await log("task.created", String(tasks[0]!.id), 13.75 * DAY, "the approval opened no task")), ...(await log("approval.decided", String(q.id), 14.25 * DAY, "the approval recorded nothing"))];
	});
	step(14.5, "contact change: dispatch sends the confirmation to the old address, and the customer's POST of its link confirms the new address", async () => {
		const b = w.operating;
		const { request: q } = await confirmation(b);
		if (!q) throw new Error(`no confirmation of ${b} was requested: ${after(CONFIRMATION_DECIDED)}`);
		if (q.state !== "succeeded") throw new Error(`the confirmation ${String(q.id)} is ${String(q.state)}: control's dispatch did not send it through the executor`);
		const posted = (await w.executor("confirm", {})) as { links: number; status: number | null };
		if (posted.links !== 1 || posted.status !== 200) throw new Error(`the fake SendGrid holds ${posted.links} confirmation links, and the POST of the latest answered ${String(posted.status)}`);
		const latest = (await w.q("select state from customer_contact where business = $1 and customer = $2 order by recorded_at desc, seq desc limit 1", [b, await changeFor()]))[0];
		if (latest?.state !== "confirmed") throw new Error(`the POST left ${CONTACT_CHANGE.customer}'s latest contact ${String(latest?.state)}, not confirmed`);
		return [...(await log("action.executed", String(q.id), 14.25 * DAY, "the executor recorded no executed confirmation")), `the link's POST answered ${posted.status}`];
	});
	// The pilot's refund and support launch tests (L64): the test customer who paid writes to the venture's
	// support mailbox for a refund. Graph notifies the executor's subscription on the mailbox, which control keeps for the
	// venture's own m365-mail connector while it incubates, and control opens mail.inbound for the GM, whose session
	// replies on the message's thread and requests the refund of the sale read_message lists (agents/scripts.ts). The
	// owner accepts the answer, since mail.inbound's acceptance is a person's, which is the support area's evidence, and
	// each request's routed approver decides it, so control's minute dispatch refunds the sale on the venture's own stripe
	// connector, which is the refund area's evidence. All of it lands before reconcile.daily posts the sale, so the GM's
	// gm.launch_tests session on that posting names every area the launch_tests view lists.
	const REFUND_MAIL_DAY = SALE_DAY + 1 / 24;
	const PILOT_ANSWER_DAY = SALE_DAY + 3 / 24;
	const PILOT_REFUND_DAY = SALE_DAY + 4 / 24;
	const pilotMail: { task?: string } = {};
	step(REFUND_MAIL_DAY, "pilot: the test customer writes to the venture's support mailbox asking for a refund", async () => {
		const b = need(pilot, "pilot venture");
		const buyer = (await w.q("select address from customer_contact where business = $1 order by recorded_at, seq limit 1", [b]))[0]?.address;
		if (!buyer) throw new Error(`no customer of ${b} is on file to write to its mailbox: ${after(SALE)}`);
		const sent = String(await w.executor("mail", { to: PILOT_MAILBOX, from: String(buyer), subject: "Refund, please", body: "I bought the digest yesterday and it is not for me. Please refund my order." }));
		if (sent.endsWith(" 0 notifications")) throw new Error(`Graph notified no subscription on the venture's mailbox (${sent}): control's mail.subscriptions keeps one on each mail connector the executor serves, the venture's approved m365-mail connector among them`);
		return [`mail ${sent} at the fake Graph, in the venture's support mailbox`];
	});
	step(PILOT_ANSWER_DAY, "pilot: the owner accepts the GM's answer to the test customer's refund mail, and each request's routed approver decides it", async () => {
		const b = need(pilot, "pilot venture");
		const tasks = (await w.q(ANSWERED_SQL, [b])).map((t) => String(t.id));
		if (!tasks.length) throw new Error(`no mail.inbound task of ${b} reported mail.handled for the owner to accept: the executor read nothing from the venture's mailbox, or the GM's answer never ran`);
		const judged: string[] = [];
		const decided: string[] = [];
		for (const task of tasks) {
			// The owner accepts the run the console's Results page shows.
			judged.push(...(await accepted(task, undefined, PILOT_ANSWER_DAY)));
			decided.push(...(await decidePending(task, b)));
		}
		pilotMail.task = tasks[0]!;
		const signed = (await Promise.all(decided.map((r) => log("approval.decided", r, PILOT_ANSWER_DAY * DAY, "the approval recorded nothing")))).flat();
		return [...judged, ...signed];
	});
	const PILOT_REFUND = "pilot: control's minute dispatch refunds the test sale on the venture's own stripe connector, so the refund and support areas have evidence before the sale posts";
	step(PILOT_REFUND_DAY, PILOT_REFUND, async () => {
		const b = need(pilot, "pilot venture");
		const charge = need(deploy.sale ?? null, "the test-mode sale");
		const task = need(pilotMail.task ?? null, "the owner's acceptance of the GM's answer");
		const refund = await w.q(`${EVIDENCE.refund("$1", "$2")} and q.action ->> 'charge' = $3`, [w.entity, b, charge]);
		if (!refund.length) throw new Error(`no executed refund of ${charge} for ${b}: the approved refund request was not dispatched`);
		const support = await w.q(`${EVIDENCE.support("$1", "$2")} and t.id = $3`, [w.entity, b, task]);
		if (!support.length) throw new Error(`no accepted task.judged of ${task} for ${b}`);
		// L69: Stripe's charge.refunded webhook for the venture's own refund, which the executor stores at its connector.
		const hook = await w.q("select id from processor_event where business = $1 and type = 'charge.refunded' and charge = $2", [b, charge]);
		if (!hook.length) throw new Error(`the venture's connector stored no charge.refunded of ${charge}: the fake Stripe sent no refund webhook`);
		return [...refund.map((r) => `action.executed ${String(r.id)} refunds ${charge}`), ...hook.map((r) => `processor_event ${String(r.id)} charge.refunded`), ...support.map((r) => `task.judged ${String(r.id)} accepts ${task}`)];
	});
	// The GM's gm.launch_tests session on the posted sale names the refund and support areas with the checkout (L64). The
	// fulfillment area comes from the venture.fulfill_order delivery below (L66).
	step(POSTED_DAY + P1_FOLLOW_UP_DAYS, "pilot: the GM's gm.launch_tests session records the refund and support areas", async () => {
		const b = need(pilot, "pilot venture");
		need(deploy.posted ?? null, "the sale's posting");
		const out: string[] = [];
		const tasks = (await w.q("select t.id from task t join task_type y on y.id = t.task_type where y.name = 'gm.launch_tests' and t.business = $1 order by t.id", [b])).map((t) => String(t.id));
		for (const area of ["refund", "support"]) out.push(...(await log("launch.tested", `"area": "${area}"`, SALE_DAY * DAY, `the GM's gm.launch_tests sessions (${tasks.join(", ") || "none opened"}) recorded no ${area} test; the refund's row: ${after(PILOT_REFUND)}`)));
		return out;
	});

	// Fulfillment (lead decision L66): control opens the GM's venture.fulfill_order once for each recorded, unrefunded
	// sale of a digital offer, as soon as the executor records its verified charge.succeeded and before the reconcile
	// posts it (L69), and the GM's session requests the transactional mail.send to the sale's customer naming the order.
	// So the first test sale's task opened when it was paid, before its refund, and the test customer buys again after the
	// refund. The routed approver decides each delivery, control's minute dispatch sends it through the venture's own
	// sendgrid connector, which serves it while the venture incubates, and the GM's gm.launch_tests session after the
	// posting records it as the fulfillment area against the first sale, the checkout on file. Each stage is its own step,
	// so the driver stops between them and each control tick and runner round lands before the next stage reads it.
	const REBUY_DAY = PILOT_REFUND_DAY + 1 / 24;
	const FULFILL_DAY = REBUY_DAY + 1 / 24;
	const DELIVERED_DAY = FULFILL_DAY + 1 / 24;
	const FULFILLED_DAY = Math.max(DELIVERED_DAY, POSTED_DAY) + 1 / 24;
	const REBUY = "pilot: the refunded test customer buys the venture's digital offer again, at its hosted checkout";
	const FULFILL = "pilot: control opens venture.fulfill_order on the second sale before the reconcile posts it, the GM's session requests the delivery mail to the sale's customer naming its order, and the routed approver decides it";
	const DELIVERED = "pilot: control's minute dispatch sends the delivery through the venture's sendgrid connector, the fulfillment area's evidence";
	const fulfil: { order?: string; customer?: string; task?: string; request?: string } = {};
	step(REBUY_DAY, REBUY, async () => {
		const b = need(pilot, "pilot venture");
		const connector = need(deploy.stripe ?? null, "the venture's stripe connector");
		const first = (await w.q("select customer, offer from processor_event where connector = $1 and charge = $2 and type = 'charge.succeeded'", [connector, need(deploy.sale ?? null, "the test-mode sale")]))[0];
		if (!first?.customer) throw new Error(`the test sale names no customer: ${after(SALE)}`);
		const offer = (await w.q("select digest, name, price_cents, kind from offer where business = $1 and digest = $2", [b, first.offer]))[0];
		if (offer?.kind !== "digital") throw new Error(`the test sale's offer ${String(first.offer)} is ${String(offer?.kind ?? "not registered")}, not digital`);
		// The customer posts the checkout form again with the address on file, and control's gated checkout (L61 B) mints
		// the order and names the customer it recorded for that address.
		const email = (await w.q("select address from customer_contact where business = $1 and customer = $2 and state = 'confirmed' order by recorded_at desc, seq desc limit 1", [b, first.customer]))[0]?.address;
		if (typeof email !== "string") throw new Error(`the test customer ${String(first.customer)} has no confirmed address on file to buy again with`);
		const charge = String(await w.executor("pay", { business: b, email, amount_cents: Number(offer.price_cents) }));
		const sale = (await w.q("select id, order_ref, customer, offer from processor_event where connector = $1 and business = $2 and type = 'charge.succeeded' and charge = $3", [connector, b, charge]))[0];
		if (!sale?.order_ref) throw new Error(`the executor stored no charge.succeeded of ${charge} with an order at ${connector}`);
		if (sale.customer !== first.customer || sale.offer !== offer.digest) throw new Error(`the second sale names customer ${String(sale.customer)} and offer ${String(sale.offer)}, not ${String(first.customer)} and ${String(offer.digest)}`);
		const order = String(sale.order_ref);
		[fulfil.order, fulfil.customer] = [order, String(first.customer)];
		return [`POST /checkout/${b} opened checkout/${order} at ${connector}`, `charge ${charge} stored as processor_event ${String(sale.id)}`];
	});
	step(FULFILL_DAY, FULFILL, async () => {
		const b = need(pilot, "pilot venture");
		const order = need(fulfil.order ?? null, `the second order: ${after(REBUY)}`);
		const tasks = await w.q("select t.id, t.input ->> 'order' as ord, t.input ->> 'customer' as customer, count(r.id)::int as runs from task t join task_type y on y.id = t.task_type left join agent_run r on r.task = t.id where y.name = 'venture.fulfill_order' and t.business = $1 group by t.id order by t.id", [b]);
		const task = tasks.find((t) => t.ord === order);
		if (!task) throw new Error(`control opened no venture.fulfill_order for ${order} of ${b} (${tasks.length} other(s)), ${after(REBUY)}`);
		// The first sale's task opened when it was paid, before its refund; no other sale is the pilot's.
		if (tasks.length > 2) throw new Error(`control opened ${tasks.length} venture.fulfill_order tasks for ${b}, ${tasks.map((t) => String(t.ord)).join(", ")}: one per sale is due`);
		// L69: the task opens on the recorded sale, before the reconcile posts it. event.at holds whole seconds, so two events
		// of one tick tie on it; control makes both ids, whose ULIDs carry its milliseconds, and the id breaks the tie.
		const early = await w.q(
			`with t as (select at, id from event where entity = $1 and type = 'task.created' and payload ->> 'task' = $2 order by at, id collate "C" limit 1),
			e as (select e.at, e.id from event e join processor_event p on e.payload ->> 'processor_event' = p.connector || '/' || p.id where e.entity = $1 and e.type = 'journal.posted' and p.order_ref = $3 order by e.at, e.id collate "C" limit 1)
			select case when not exists (select from t) then null when not exists (select from e) then true else (select (t.at, t.id collate "C") < (e.at, e.id collate "C") from t, e) end as early`,
			[w.entity, task.id, order],
		);
		if (early[0]?.early !== true) throw new Error(`venture.fulfill_order ${String(task.id)} opened only after the reconcile posted ${order}: the opener waits for journal.posted`);
		if (task.customer !== fulfil.customer) throw new Error(`the fulfillment task names customer ${String(task.customer)}, not the sale's ${String(fulfil.customer)}`);
		fulfil.task = String(task.id);
		const asked = await w.q("select q.id, q.state, q.action -> 'to' as to from action_request q where q.task = $1 and q.action ->> 'kind' = 'mail.send'", [task.id]);
		if (!asked.length) {
			const sender = (await w.q("select string_agg(state, ', ') as s from connector where business = $1 and provider = 'sendgrid'", [b]))[0]?.s;
			throw new Error(`the GM's session on ${String(task.id)} (${String(task.runs)} run(s)) holds no mail.send request; the venture's sendgrid connector is ${String(sender ?? "missing")}, and control's request check for a new message (authority.ts resolveMail) takes only a live one, so it answers no_sender while the venture incubates`);
		}
		if (JSON.stringify(asked[0]!.to) !== JSON.stringify({ customer: fulfil.customer })) throw new Error(`the delivery is addressed ${JSON.stringify(asked[0]!.to)}, not the sale's customer by id`);
		const decided: string[] = [];
		for (const t of tasks) decided.push(...(await decidePending(String(t.id), b)));
		fulfil.request = String(asked[0]!.id);
		const signed = (await Promise.all(decided.map((r) => log("approval.decided", r, FULFILL_DAY * DAY, "the approval recorded nothing")))).flat();
		return [`venture.fulfill_order ${String(task.id)} for ${order} with ${String(task.runs)} run(s)`, `mail.send ${fulfil.request} to customer ${String(fulfil.customer)}`, ...signed];
	});
	step(DELIVERED_DAY, DELIVERED, async () => {
		const b = need(pilot, "pilot venture");
		const request = need(fulfil.request ?? null, `the delivery request: ${after(FULFILL)}`);
		const sent = await w.q(`${EVIDENCE.fulfillment("$1", "$2")} and q.id = $3`, [w.entity, b, request]);
		if (!sent.length) throw new Error(`no executed mail.send ${request} for ${b}: the approved delivery was not dispatched`);
		return sent.map((r) => `action.executed ${String(r.id)} sends ${request}`);
	});
	step(FULFILLED_DAY, "pilot: control opens gm.launch_tests on the delivery, and the GM's session records the fulfillment area", async () => {
		const b = need(pilot, "pilot venture");
		need(fulfil.request ?? null, `the delivery: ${after(DELIVERED)}`);
		return log("launch.tested", '"area": "fulfillment"', SALE_DAY * DAY, `the GM's gm.launch_tests sessions recorded no fulfillment test; the delivery's row: ${after(DELIVERED)}`);
	});

	// Wind-down (lead decision L21): the venture's GM requests venture.wind_down, the independent reviewer challenges it,
	// and the CEO's approval moves the venture to winding_down in its own transaction.
	step(13, WIND_DOWN, async () => {
		const b = w.operating;
		const request = await as("gm", b, async (s) => String((await s.request({ kind: "venture.wind_down", reason: "The recovery did not move the refund rate.", expires_at: approved().expires_at })).request));
		await as("independent_reviewer", b, async (s) => {
			const v = await s.query("venture", { business: b });
			await challenge(s, { request, venture: v.name ?? b, evidence: "The refund rate stayed above the recovery's exit." }, () => s.submit("request.challenge", { request, changed_outcome: false }));
		});
		// venture.wind_down's permission is spend (actions.ts), so the CEO decides it under the owner's spend delegation.
		await delegated(w.roles.ceo!, "spend", "the CEO's spend delegation");
		await as("ceo", b, (s) => s.decide(request, approved()));
		return [...(await log("challenge.recorded", request, 0, "no challenge was recorded")), ...(await log("venture.transitioned", '"to": "winding_down"', 0, "no move to winding_down"))];
	});

	// The wind-down notice (lead decision L35): the move to winding_down opened the GM's gm.wind_down_notice task, whose
	// run requests one notice per confirmed customer through control's /tool, and an independent reviewer's run accepts
	// it (L33). The approver the authority routed each notice to decides it, so control's minute dispatch sends it
	// through the executor's SendGrid connector and the close finds every confirmed customer notified (G-43).
	step(13.5, "wind-down notice: the routed approver decides each customer's notice", async () => {
		const b = w.operating;
		const task = (await w.q("select t.id from task t join task_type tt on tt.id = t.task_type where t.business = $1 and tt.name = 'gm.wind_down_notice' order by t.id desc limit 1", [b]))[0]?.id;
		if (!task) throw new Error(`control opened no gm.wind_down_notice task for ${b}, since the day-13 wind-down failed: ${after(WIND_DOWN)}`);
		const decided = await decidePending(String(task), b);
		if (!decided.length) throw new Error(`the GM's notice task ${String(task)} has no request waiting on an approver: its run requested no mail.send`);
		return (await Promise.all(decided.map((r) => log("approval.decided", r, 13.5 * DAY, "the approval recorded nothing")))).flat();
	});

	// Close: the GM's commercial close, verified by the director, then the Controller's monthly close and its archive.
	step(14, "close: the venture closes commercially", async () => {
		const b = w.operating;
		const state = String((await w.q("select state from business where id = $1", [b]))[0]?.state);
		if (state !== "winding_down") throw new Error(`the venture is ${state}, not winding_down, because the day-13 wind-down failed: ${after(WIND_DOWN)}`);
		await as("gm", b, (s) => s.submit("venture.propose_move", { event: "commercially_closed" }));
		return closeOutcome(await as("ceo", b, (s) => s.decide(b, { verify: "commercially_closed" }).then((m) => ({ ok: true, ...m }) as Move, (e) => (e instanceof Refused ? { ok: false, reason: e.reason } : Promise.reject(e)))));
	});
	step(17, "close: the Controller's monthly close, and its archive", async () => {
		// close.monthly runs on the month's first business day, which nightStart puts on day 2 to 8, and its
		// package is the Controller's agent session's report, whose script the agent-cycle stage writes.
		const started = (await w.q("select count(*)::int as n from event where entity = $1 and type = 'cycle.started' and payload ->> 'cycle' = 'close.monthly'", [w.entity]))[0]?.n as number;
		const out = await log(
			"cycle.completed",
			'"cycle": "close.monthly"',
			0,
			started
				? `close.monthly started ${started} time(s), and its close.package waits on the Controller's agent session, whose script the agent-cycle stage writes`
				: "control started no close.monthly: it runs on the month's first business day, and control runs then only when the mains are up after the restore drill",
		);
		const archived = (await w.job("close")).filter((l) => l.type === "audit.close_archived");
		if (!archived.length) throw new Error(`closeArchive archived nothing: no period of the entity is closed, though the Controller's close package landed (${out.join(", ")}): the package's acceptance closes the input's month (A8), so no acceptance ran`);
		return [...out, ...archived.map((a) => `${String(a.blob)} ${String(a.sha256)}`)];
	});

	// G-36: the night recorded only the replay and the shadow (agents/evaluations.ts). The daily review runs for both
	// ventures each day, so by now control holds enough verdicts on its first runs to pass its canary.
	step(17.2, "evaluation: control passes gm.daily_review's canary on the verdicts of its first runs", () =>
		log("evaluation.recorded", ['"task_type": "gm.daily_review"', '"stage": "canary"', '"passed": true'], 0, "control recorded no passing canary of gm.daily_review"),
	);

	// Office replay: the console's projection over every event of the night, as office_console reads it.
	step(20.5, "office replay: the map and the table agree, and the lag is measured", async () => {
		const pool = new pg.Pool({ connectionString: w.url("office_console"), max: 2 });
		try {
			const feed = officeFeed(pool, w.entity);
			const head = await w.q("select chain, max(seq)::int as seq, max(at) as at from event where entity = $1 group by chain", [w.entity]);
			const started = Date.now();
			await feed.refresh();
			const lag = Date.now() - started;
			const { office } = feed.office(null, w.now());
			const bad = officeDisagrees(office);
			if (bad.length) throw new Error(`the map and the table disagree: ${bad.join("; ")}`);
			return [`replayed to g${office.cursor.general}.a${office.cursor.accounting} in ${lag} ms of wall time`, ...head.map((h) => `${String(h.chain)} head ${String(h.seq)}`), `${office.tasks.length} tasks on the map and in the table`];
		} finally {
			await pool.end();
		}
	});
	return steps;
}
