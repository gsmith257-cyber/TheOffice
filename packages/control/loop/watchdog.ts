// The watchdog (docs/spec/14-operating-loop.md#watchdog): plain code in control, no model. Each check reads a snapshot
// of rows and the clock and returns the alerts it raises, with what control must do about each. Pure: the database
// side is store.ts. An alert's key names what it is about, so a later pass that finds the same thing raises nothing
// new, and a pass that no longer finds it clears it.
import type { RoleTitle } from "../../core/authority/kinds.ts";
import type { Trouble } from "../../runner/usage.ts";
import { type Owner, type Planned, supervisor } from "./cycles.ts";

export type Priority = "P0" | "P1" | "P2" | "P3";
export type Recipient = { title: RoleTitle | "owner_batch"; business: string | null };
export type Act =
	// missed: for a coalescing cycle, the runs missed since its last completed one, which this one record stands for.
	| { act: "record_missed"; run: Planned; missed?: number }
	| { act: "treasury_hold" }
	// G-69: the audit hold on the entity's new commitments, which only the owner releases.
	| { act: "audit_hold" }
	// G-71: the Controller's P0 task for one unexplained provider effect.
	| { act: "controller_task"; effect: { ref: string; connector: string; kind: string } }
	| { act: "retire"; role: string }
	| { act: "leave_routing"; account: string };
export type CheckName = "cycles" | "p0" | "tasks" | "routes" | "feed" | "owner_queue" | "caps" | "staffing" | "money" | "backups" | "audit" | "actions" | "sandbox" | "subscriptions" | "tickets" | "brain" | "evaluations";
export type Alert = { check: CheckName; key: string; to: readonly Recipient[]; subject: string; acts: readonly Act[] };

// A planned run whose deadline may have passed, with what was recorded for it: null while nothing was. A coalescing
// cycle's runs are those since its last completed one.
export type Run = Planned & { owner: Owner; state: "completed" | "missed" | null; coalesce?: boolean };
// type: its task type's name, which says what the task is: tasks carry no title. owner: its owner role's title, and
// role: that role's id. created: when its task.created event was written; null for a task with none.
export type Task = { id: string; type: string; business: string | null; owner: RoleTitle; role: string; priority: Priority | null; state: string; created: number | null; deadline: number };
// A plan account as the runner counts it (packages/runner/usage.ts usedBps). week_start: when its week began, by the
// reset its tool last reported; null with no known week (usage.ts weekStart). warning, suspended: the runner took it out of routing.
// trouble: why the provider turned its last session away, until one gets an answer again.
export type Account = { id: string; used_bps: number; week_start: number | null; warning: boolean; suspended: boolean; trouble?: Trouble };

export type Snapshot = {
	now: number;
	// The control plane's day at now, in its time zone, as task.capped names its day.
	day: string;
	runs: readonly Run[];
	// Businesses that have a director, to whom their GM answers.
	directors: ReadonlySet<string>;
	tasks: readonly Task[];
	accounts: readonly Account[];
	// What agents used this month on API keys, once an account is one and control set the month's cap (ledger/inference.ts).
	spend?: { month: string; used_cents: number; cap_cents: number; signed_cents: number } | null;
	// The bank feed (05): when it last synced; the cents its latest read was off the bank's own balance by, so it
	// posted nothing; and the bank lines still in suspense, by the time the oldest was opened.
	feed: { as_of: number | null; difference?: number; suspense?: { since: number; lines: number } | null };
	exceptions: readonly { id: string; opened: number }[];
	// Each task.capped in the lookback: the cap, the role at it, and the control plane's day it was hit.
	caps: readonly { cap: string; role: string; day: string }[];
	requests: readonly { id: string; opened: number; answered: boolean }[];
	workers: readonly { role: string; business: string | null; last_task: number }[];
	// The latest daily money check's output.
	money: { planned: number; problems: readonly string[] } | null;
	// Each self-hosted tool's latest backup, from its backup.finished event. `since` is the first of the failures in
	// a row that a failed one ends, and its own time otherwise.
	backups: readonly { tool: string; at: number; ok: boolean; command: string; since: number }[];
	// The minutes each self-hosted tool's VM was seen running since its latest good backup (`since`, null with none),
	// by the runner dispatch's runs.
	ran: readonly { tool: string; since: number | null; minutes: number }[];
	// The audit job's open findings (store.ts auditOpen): each chain whose latest verdict is a break, and each
	// unexplained provider effect no released treasury hold has answered.
	audit?: AuditOpen;
	// Each action whose capability the executor claimed and that has not ended (store.ts stuckActions): it has no receipt,
	// or control has not yet moved it past `ready`, `executing` or `ambiguous`. outcome: whether it has a receipt.
	actions?: readonly { request: string; kind: string; state: string; expires: number; outcome: boolean }[];
	// The ventures control recorded the executor found no GitLab project for, and no gitlab.create_project has made
	// one since (store.ts noProjects).
	noProject?: readonly string[];
	// The connectors the latest mail.subscriptions run skipped that no revoke or open hold explains (store.ts).
	skipped?: readonly { connector: string; business: string | null }[];
	// Each open ticket of the entity's ventures with a due time, by when it is due (store.ts dueTickets, G-54).
	tickets?: readonly { id: string; business: string; severity: string; due: number }[];
	// The brain's latest nightly rebuild, one entry per scope (store.ts brainRebuild, G-47).
	brain?: readonly { scope: string; chunks: number; seconds: number; p95_ms: number | null }[];
	// Each task type whose latest evaluation record says a changed version of it failed on live work (store.ts
	// stoppedTypes, G-36).
	stopped?: readonly { type: string; key: string; stage: string; at: number }[];
};
export type AuditOpen = { broken: readonly { chain: string; seq: number; reason: string; at: number }[]; unexplained: readonly { ref: string; connector: string; kind: string; at: number }[] };

export type Limits = {
	p0_ceo_hours: number;
	p0_owner_hours: number;
	owner_queue_days: number;
	staffing_wait_business_days: number;
	route_switch_bps: number;
	route_early_bps: number;
	route_early_days: number;
	second_miss_days: number;
	// A coalescing cycle's outage: the Platform lead once no run has completed for this many minutes, the owner too after
	// this many hours.
	outage_alert_minutes: number;
	outage_owner_hours: number;
	idle_worker_days: number;
	feed_max_age_hours: number;
	open_tasks_per_role: number;
};

type Operating = {
	loop: { watchdog: Omit<Limits, "route_switch_bps" | "idle_worker_days" | "feed_max_age_hours" | "open_tasks_per_role">; wip: { open_tasks_per_role: number } };
	plan_usage: { switch_at_bps: number };
	staffing: { idle_days_before_retirement: number };
};

// The thresholds, from the signed operating policy and the treasury policy's feed age (never from the spec's text).
export function limitsOf(o: Operating, treasury: { bank_feed_max_age_hours: number }): Limits {
	return { ...o.loop.watchdog, route_switch_bps: o.plan_usage.switch_at_bps, idle_worker_days: o.staffing.idle_days_before_retirement, feed_max_age_hours: treasury.bank_feed_max_age_hours, open_tasks_per_role: o.loop.wip.open_tasks_per_role };
}

const H = 3_600_000;
const DAY = 24 * H;
const OPEN = new Set(["open", "claimed", "waiting"]);
const at = (r: RoleTitle | "owner_batch", business: string | null = null): Recipient => ({ title: r, business });
const iso = (t: number) => new Date(t).toISOString();
// A time as a subject or a run's reason shows it, to the minute in UTC. Keys keep iso(), so a subject's wording
// never changes a key.
export const when = (t: number) => `${iso(t).slice(0, 16).replace("T", " ")} UTC`;

// Missed cycles. Every run past its deadline with nothing recorded is recorded missed. While a cycle's latest due run
// is missed, its owner's supervisor has an alert, and the owner too when the cycle missed another run in the week before.
function cycles(s: Snapshot, l: Limits): Alert[] {
	const due = s.runs.filter((r) => r.deadline <= s.now);
	const latest = new Map<string, Run>();
	for (const r of due) {
		const k = `${r.cycle}/${r.business ?? "-"}`;
		if ((latest.get(k)?.planned ?? -Infinity) < r.planned) latest.set(k, r);
	}
	const out: Alert[] = [];
	for (const [k, last] of latest) {
		if (last.state === "completed") continue;
		const same = due.filter((r) => `${r.cycle}/${r.business ?? "-"}` === k);
		if (last.coalesce) {
			out.push(outage(s, l, k, same, last));
			continue;
		}
		const missed = same.filter((r) => r.state !== "completed" && r.planned > last.planned - l.second_miss_days * DAY);
		const to = [at(supervisor(last.owner, last.business !== null && s.directors.has(last.business)), last.business)];
		if (missed.length >= 2 && !to.some((r) => r.title === "owner")) to.push(at("owner"));
		const acts: Act[] = same.filter((r) => r.state === null).map(({ cycle, business, planned, deadline }) => ({ act: "record_missed", run: { cycle, business, planned, deadline } }));
		out.push({ check: "cycles", key: `cycles/${k}/${iso(last.planned)}`, to, subject: `${last.cycle} missed its deadline at ${when(last.deadline)}`, acts });
	}
	return out;
}

// A coalescing cycle, such as the every-minute runner dispatch, whose runs since the last completed one all missed: an
// outage. The pass records one run missed, the latest, with the count it stands for, not one row a minute. The
// Platform lead is alerted once no run has completed for outage_alert_minutes, keyed by the outage's start, so later
// passes raise nothing new; the owner is added once it lasts outage_owner_hours. Before that the alert has no
// recipient: the pass only records the run.
function outage(s: Snapshot, l: Limits, k: string, open: readonly Run[], last: Run): Alert {
	const start = open.reduce((a, r) => Math.min(a, r.planned), last.planned);
	const age = s.now - start;
	const owner = age >= l.outage_owner_hours * H;
	const to = age < l.outage_alert_minutes * 60_000 ? [] : owner ? [at(supervisor(last.owner)), at("owner")] : [at(supervisor(last.owner))];
	const { cycle, business, planned, deadline } = last;
	const acts: Act[] = last.state === null ? [{ act: "record_missed", run: { cycle, business, planned, deadline }, missed: open.length }] : [];
	return { check: "cycles", key: `cycles/${k}/outage/${iso(start)}${owner ? "/owner" : ""}`, to, subject: `${last.cycle} has completed no run since ${when(start)}: ${open.length} missed`, acts };
}

// The oldest P0 task still open: the CEO after p0_ceo_hours, the owner as well after p0_owner_hours.
function p0(s: Snapshot, l: Limits): Alert[] {
	const oldest = s.tasks.filter((t): t is Task & { created: number } => t.priority === "P0" && OPEN.has(t.state) && t.created !== null).sort((a, b) => a.created - b.created)[0];
	if (!oldest) return [];
	const age = s.now - oldest.created;
	if (age <= l.p0_ceo_hours * H) return [];
	const owner = age > l.p0_owner_hours * H;
	return [{ check: "p0", key: `p0/${oldest.id}/${owner ? "owner" : "ceo"}`, to: owner ? [at("ceo"), at("owner")] : [at("ceo")], subject: `P0 task ${oldest.id} has waited ${Math.floor(age / H)} hours`, acts: [] }];
}

function tasks(s: Snapshot): Alert[] {
	return s.tasks
		.filter((t) => OPEN.has(t.state) && t.deadline < s.now)
		.map((t) => ({ check: "tasks", key: `tasks/${t.id}`, to: [at(supervisor(t.owner, t.business !== null && s.directors.has(t.business)), t.business)], subject: `${t.type} task ${t.id} passed its deadline at ${when(t.deadline)}`, acts: [] }));
}

// Plan routes. A warned or suspended account is out of routing for good, so it counts toward neither the every-account
// check nor the early one, and its own alert stays open while its row says so. An account with no current report has
// no known week, so it leaves the early check; the every-account check counts it by what the ledger holds.
function routes(s: Snapshot, l: Limits): Alert[] {
	const out: Alert[] = [];
	const live = s.accounts.filter((a) => !a.warning && !a.suspended);
	if (live.length && live.every((a) => a.used_bps >= l.route_switch_bps)) {
		const starts = live.flatMap((a) => (a.week_start === null ? [] : [a.week_start]));
		out.push({ check: "routes", key: `routes/all/${starts.length ? iso(Math.min(...starts)) : "unreported"}`, to: [at("ceo")], subject: "every plan account passed its switch threshold", acts: [] });
	}
	for (const a of s.accounts) {
		if (!a.warning && !a.suspended && a.week_start !== null && a.used_bps >= l.route_early_bps && s.now - a.week_start < l.route_early_days * DAY)
			out.push({ check: "routes", key: `routes/early/${a.id}/${iso(a.week_start)}`, to: [at("ceo")], subject: `plan account ${a.id} used ${a.used_bps / 100}% of its week in its first ${l.route_early_days} days`, acts: [] });
		if (a.warning || a.suspended)
			out.push({ check: "routes", key: `routes/${a.suspended ? "suspended" : "warning"}/${a.id}`, to: [at("ceo"), at("owner")], subject: `plan account ${a.id} reports a ${a.suspended ? "suspension" : "warning"}`, acts: [{ act: "leave_routing", account: a.id }] });
		if (a.trouble) out.push({ check: "routes", key: `routes/${a.trouble}/${a.id}`, to: [at("ceo"), at("owner")], subject: `account ${a.id} ${TROUBLE[a.trouble]}, so no session runs on it`, acts: [] });
	}
	return s.spend ? [...out, ...spend(s.spend, l)] : out;
}

const TROUBLE: Record<Trouble, string> = { no_credit: "has no credit left at its provider", sign_in_refused: "is turned away by its provider, which refuses its login or its key" };
const usd = (cents: number) => "$" + (cents / 100).toFixed(2);

// The month's cap on what API keys may cost (05's paid inference): none signed, less held than signed, or nearly used.
function spend(x: NonNullable<Snapshot["spend"]>, l: Limits): Alert[] {
	const alert = (key: string, subject: string): Alert => ({ check: "routes", key: `routes/spend/${key}`, to: [at("ceo"), at("owner")], subject, acts: [] });
	if (!x.signed_cents) return [alert("unset", "an account runs on an API key, but the treasury policy lets agents spend $0 a month, so no session starts on it")];
	const out: Alert[] = [];
	if (x.cap_cents < x.signed_cents) out.push(alert(`short/${x.month}`, `treasury holds ${usd(x.cap_cents)} of the ${usd(x.signed_cents)} agents may spend on API keys in ${x.month}, because free cash covers no more`));
	if (x.used_cents && x.used_cents * 10_000 >= x.cap_cents * l.route_switch_bps) out.push(alert(`used/${x.month}`, `agents used ${usd(x.used_cents)} of the ${usd(x.cap_cents)} they may spend on API keys in ${x.month}`));
	return out;
}

function feed(s: Snapshot, l: Limits): Alert[] {
	const { as_of: asOf, difference = 0, suspense = null } = s.feed;
	const synced = asOf === null ? "never" : iso(asOf);
	const alert = (key: string, subject: string): Alert => ({ check: "feed", key: `feed/${key}`, to: [at("controller"), at("owner")], subject, acts: [] });
	const out: Alert[] = [];
	if (asOf === null || s.now - asOf > l.feed_max_age_hours * H) out.push(alert(synced, asOf === null ? "the bank feed has never synced" : `the bank feed is stale since ${when(asOf)}`));
	// The feed time moves only when a read adds up, so one difference alerts once while it lasts.
	if (difference) out.push(alert(`difference/${synced}`, `the bank's balance is $${(Math.abs(difference) / 100).toFixed(2)} ${difference > 0 ? "above" : "below"} what its transactions add up to with the lines on file, so the feed posted nothing`));
	// Treasury commits nothing while a line waits in suspense, as it does on a stale feed, so it waits no longer.
	if (suspense && s.now - suspense.since > l.feed_max_age_hours * H)
		out.push(alert(`suspense/${iso(suspense.since)}`, `${suspense.lines === 1 ? "a bank line has" : `${suspense.lines} bank lines have`} waited in suspense since ${when(suspense.since)}, and nothing can be committed until the Controller clears ${suspense.lines === 1 ? "it" : "them"}`));
	return out;
}

function ownerQueue(s: Snapshot, l: Limits): Alert[] {
	return s.exceptions
		.filter((x) => s.now - x.opened > l.owner_queue_days * DAY)
		.map((x) => ({ check: "owner_queue", key: `owner_queue/${x.id}`, to: [at("owner_batch")], subject: `owner exception ${x.id} has waited since ${when(x.opened)}`, acts: [] }));
}

// One alert per role, cap and day, however often the role hits it: P0 work and work no role creates open past a
// per-role cap each time, and each records task.capped. The mail connector opens its tasks without control, so no
// task.capped names them: the pass counts each role's open tasks itself, and a role holding more than
// open_tasks_per_role has the open-task cap's alert for the pass's day.
function caps(s: Snapshot, l: Limits): Alert[] {
	const held = new Map<string, number>();
	for (const t of s.tasks) if (OPEN.has(t.state)) held.set(t.role, (held.get(t.role) ?? 0) + 1);
	const over = [...held].filter(([, n]) => n > l.open_tasks_per_role).map(([role]) => ({ cap: "open_tasks_per_role", role, day: s.day }));
	const keys = new Map([...s.caps, ...over].map((c) => [`caps/${c.cap}/${c.role}/${c.day}`, c]));
	return [...keys].map(([key, c]) => ({ check: "caps", key, to: [at("platform_lead")], subject: `role ${c.role} hit the ${c.cap} cap on ${c.day}`, acts: [] }));
}

// Whole business days (Monday to Friday, in UTC) that have passed since `from`.
export function businessDaysSince(from: number, now: number): number {
	let n = 0;
	for (let t = from + DAY; t <= now; t += DAY) if (![0, 6].includes(new Date(t).getUTCDay())) n++;
	return n;
}

function staffing(s: Snapshot, l: Limits): Alert[] {
	const waiting = s.requests
		.filter((r) => !r.answered && businessDaysSince(r.opened, s.now) >= l.staffing_wait_business_days)
		.map((r): Alert => ({ check: "staffing", key: `staffing/request/${r.id}`, to: [at("ceo")], subject: `staffing request ${r.id} waits for the Controller's input`, acts: [] }));
	const idle = s.workers
		.filter((w) => s.now - w.last_task >= l.idle_worker_days * DAY)
		.map((w): Alert => ({ check: "staffing", key: `staffing/idle/${w.role}`, to: [at("ceo", w.business)], subject: `worker ${w.role} has had no task since ${when(w.last_task)}`, acts: [{ act: "retire", role: w.role }] }));
	return [...waiting, ...idle];
}

function money(s: Snapshot): Alert[] {
	if (!s.money?.problems.length) return [];
	return [{ check: "money", key: `money/${iso(s.money.planned)}`, to: [at("owner")], subject: `the money invariant check failed: ${s.money.problems.join("; ")}`, acts: [{ act: "treasury_hold" }] }];
}

// The executor backs a running VM up once its last backup is 24 hours old, under the work once the idle minutes and the
// backup's own run pass after that, so a VM that has run 26 hours with no good backup means that rule failed.
const STALE_MINUTES = 26 * 60;

// G-79: a self-hosted tool whose latest backup failed, keyed by the first of the failures in a row, so failures in a row
// keep one alert and a later good backup clears it; and one whose VM has run more than 26 hours since its last good
// backup, keyed by that backup.
function backups(s: Snapshot): Alert[] {
	const failed: Alert[] = s.backups.filter((b) => !b.ok).map((b) => ({ check: "backups", key: `backups/${b.tool}/${iso(b.since)}`, to: [at("platform_lead")], subject: `the ${b.tool} backup ${b.command} failed at ${when(b.at)}`, acts: [] }));
	const stale: Alert[] = s.ran
		.filter((r) => r.minutes > STALE_MINUTES)
		.map((r) => ({ check: "backups", key: `backups/${r.tool}/stale/${r.since === null ? "-" : iso(r.since)}`, to: [at("platform_lead")], subject: `the ${r.tool} VM has run ${Math.floor(r.minutes / 60)} hours with no good backup${r.since === null ? "" : ` since ${when(r.since)}`}`, acts: [] }));
	return [...failed, ...stale];
}

// The audit job's findings (docs/spec/17-audit-and-transcripts.md, G-69 and G-71): a broken chain alerts the owner and
// places the audit hold on the entity, and an unexplained provider effect alerts the Controller and the owner, places
// a treasury hold on the entity and opens the Controller's P0 task for it.
function audit(s: Snapshot): Alert[] {
	return [
		...(s.audit?.broken ?? []).map((b): Alert => ({ check: "audit", key: `audit/broken/${b.chain}/${b.seq}/${b.reason}`, to: [at("owner")], subject: `the ${b.chain} chain is broken at seq ${b.seq}: ${b.reason}`, acts: [{ act: "audit_hold" }] })),
		...(s.audit?.unexplained ?? []).map(
			(u): Alert => ({
				check: "audit",
				key: `audit/unexplained/${u.ref}`,
				to: [at("controller"), at("owner")],
				subject: `${u.connector} reports a ${u.kind} the trail does not explain: ${u.ref}`,
				acts: [{ act: "treasury_hold" }, { act: "controller_task", effect: { ref: u.ref, connector: u.connector, kind: u.kind } }],
			}),
		),
	];
}

// The longest a call may take to land after it is sent: the largest `retry.max_landing_seconds` of any connector's
// manifest, m365-mail's and SendGrid's 3600. A unit test reads every manifest and holds this at or above each.
export const LANDING_SECONDS = 3600;

// A stuck action: the executor claimed its capability, and the request has no outcome, or has one that control has
// not applied, once the capability expired and the landing bound passed. No run of it can still be waiting on an
// answer then, so the executor was cut off before its receipt, as a crash cuts it off, or control's tick stopped
// moving it. Keyed by the request, so a later pass raises nothing new while it stays, and the alert clears once the
// request ends.
function actions(s: Snapshot): Alert[] {
	return (s.actions ?? [])
		.filter((x) => s.now > x.expires + LANDING_SECONDS * 1000)
		.map((x) => ({
			check: "actions",
			key: `actions/${x.kind}/${x.request}`,
			to: [at("platform_lead")],
			subject: x.outcome ? `${x.kind} request ${x.request} has an outcome but is still ${x.state} since its capability expired at ${when(x.expires)}` : `${x.kind} request ${x.request} has no outcome since its capability expired at ${when(x.expires)}`,
			acts: [],
		}));
}

// A venture the executor found no GitLab project for, so its sandboxed tasks wait. control's sandbox port raises this
// alert once, as its record (store.ts recordNoProject); the pass keeps it while the record stands, and clears it once
// a gitlab.create_project has made the project.
export const noProjectAlert = (business: string): Alert => ({
	check: "sandbox",
	key: `sandbox/no_project/${business}`,
	to: [at("platform_lead")],
	subject: `venture ${business} has no GitLab project, so its sandboxed tasks wait until a gitlab.create_project makes it`,
	acts: [],
});
function sandbox(s: Snapshot): Alert[] {
	return (s.noProject ?? []).map(noProjectAlert);
}

// A mail connector whose subscription the latest mail.subscriptions run skipped, because the executor no longer
// serves it, when no revoke or open hold explains why. One alert per connector, cleared once a run no longer skips it
// or a revoke or hold explains it.
function subscriptions(s: Snapshot): Alert[] {
	return (s.skipped ?? []).map((k) => ({
		check: "subscriptions",
		key: `subscriptions/skipped/${k.connector}`,
		to: [at("platform_lead")],
		subject: `the mail subscriptions run skipped connector ${k.connector}${k.business ? ` of ${k.business}` : ""}, which the executor no longer serves, and no revoke or hold explains it`,
		acts: [],
	}));
}

// G-54 (docs/spec/16-objectives-and-delivery.md): an open ticket at its due time alerts its venture's GM, and an S1 that
// passes it alerts the CEO too. One alert per ticket per due time: its key names the due time, so a reopening that
// restarts the due time raises a new alert, and the alert clears once the ticket leaves the open states.
function tickets(s: Snapshot): Alert[] {
	return (s.tickets ?? [])
		.filter((t) => t.due <= s.now)
		.map((t) => ({
			check: "tickets",
			key: `tickets/${t.business}/${t.id}/${iso(t.due)}`,
			to: t.severity === "S1" ? [at("gm", t.business), at("ceo")] : [at("gm", t.business)],
			subject: `${t.severity} ticket ${t.id} of ${t.business} passed its due time, ${iso(t.due)}, still open`,
			acts: [],
		}));
}

// G-47: the brain is near the limits ADR 0002 set for it. Its nightly rebuild took over an hour, or a scope's index is
// past the size or search time at which 09 moves it from a flat index to an IVF one.
export const BRAIN_LIMITS = { rebuild_seconds: 3_600, scope_chunks: 100_000, scope_p95_ms: 200 };
function brain(s: Snapshot): Alert[] {
	const alert = (key: string, subject: string): Alert => ({ check: "brain", key: `brain/${key}`, to: [at("platform_lead")], subject: `${subject} (ADR 0002)`, acts: [] });
	const scopes = s.brain ?? [];
	const seconds = scopes.reduce((n, x) => n + x.seconds, 0);
	return [
		...(seconds > BRAIN_LIMITS.rebuild_seconds ? [alert("rebuild", `the brain's nightly rebuild took ${Math.round(seconds / 60)} minutes`)] : []),
		...scopes
			.filter((x) => x.chunks > BRAIN_LIMITS.scope_chunks || (x.p95_ms ?? 0) > BRAIN_LIMITS.scope_p95_ms)
			.map((x) => alert(`scope/${x.scope}`, `the brain's scope ${x.scope} holds ${x.chunks} chunks and searches in ${x.p95_ms === null ? "no measured time" : `${x.p95_ms} ms`} at p95, past its flat index's limits`)),
	];
}

// G-36: a changed version of a task type failed its trials or its canary, so the runner refuses it, and the type's work
// waits. The owner hears too, since only a builder's change, or putting the old version back, starts it again. The
// alert clears once a newer version of the type has a record.
const STAGE: Record<string, string> = { shadow: "trials", canary: "first live runs" };
function evaluations(s: Snapshot): Alert[] {
	return (s.stopped ?? []).map((e) => ({
		check: "evaluations",
		key: `evaluations/${e.type}/${e.stage}/${e.key.slice(0, 12)}`,
		to: [at("platform_lead"), at("owner")],
		subject: `the changed ${e.type} failed its ${STAGE[e.stage] ?? e.stage} at ${when(e.at)}, so its tasks wait until its files or its model binding change`,
		acts: [],
	}));
}

export const CHECKS: Readonly<Record<CheckName, (s: Snapshot, l: Limits) => Alert[]>> = { cycles, p0, tasks, routes, feed, owner_queue: ownerQueue, caps, staffing, money, backups, audit, actions, sandbox, subscriptions, tickets, brain, evaluations };

export const pass = (s: Snapshot, l: Limits): Alert[] => Object.values(CHECKS).flatMap((check) => check(s, l));
