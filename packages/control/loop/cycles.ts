// The cycle registry (docs/spec/14-operating-loop.md#cycles, gate G-33): each recurring job's trigger, inputs, output
// schema, deadline and owner, and the runs it plans. Pure: no I/O, times as epoch milliseconds, local times in the
// entity's IANA time zone.
import type { RoleTitle } from "../../core/authority/kinds.ts";
import type { Heartbeat } from "./heartbeat.ts";

export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
const WEEKDAYS: readonly Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

// When a run is planned. `at` is a local HH:MM.
export type Period =
	| { every: "minutes"; minutes: number }
	| { every: "day"; at: string }
	| { every: "week"; day: Weekday; at: string }
	| { every: "month"; business_day: number; at: string };

// When the run's output is due: the first local HH:MM after its planned time, minutes after its planned time, or the
// end of a business day of the planned month. A daily cycle's deadline is a local time, so a DST day keeps it.
export type Deadline = { at: string } | { minutes: number } | { business_day: number };

// `control` and `audit` are code, not roles: the Platform lead answers for them.
export type Owner = RoleTitle | "control" | "audit";

// A field's kind in an output, and its check. An output parses when every field is present with its kind; a kind
// ending in "?" is a field that may be absent.
type Kind = "string" | "number" | "boolean" | "array" | "object";
export type Schema = Readonly<Record<string, Kind | `${Kind}?`>>;

export type Cycle = {
	name: string;
	// One run per entity, or one per active business, such as each GM's daily review.
	scope: "entity" | "business";
	trigger: string;
	reads: string;
	produces: string;
	output: Schema;
	period: Period;
	deadline: Deadline;
	owner: Owner;
	// The dead-man's switch heartbeat a completed run writes (heartbeat.ts).
	beat?: Heartbeat;
	// Its missed runs coalesce into one outage, under the watchdog's outage rule, not one miss each (watchdog.ts outage).
	coalesce?: true;
	// A run whose provider call a hold of a class in `by` refuses records `output`, with the classes of the holds that
	// refused it as `refused`, and completes; the next run after the release does the work (03's holds). The owner stop
	// refuses reads and writes, an audit hold only external writes.
	held?: { output: Readonly<Record<string, unknown>>; by: readonly ("stop" | "audit")[] };
};

// The registry. Times are the launch defaults of docs/spec/14-operating-loop.md. The weekly owner batch runs in the
// owner's chosen slot (O-13) and the monthly policy review when the owner chooses, so neither has a fixed run here.
export const CYCLES: readonly Cycle[] = [
	{ name: "reconcile.daily", scope: "entity", trigger: "the bank feed sync", reads: "bank feed, processor events", produces: "reconciliation.daily", output: { matched: "number", suspense: "array" }, period: { every: "day", at: "00:00" }, deadline: { at: "07:00" }, owner: "controller" },
	{ name: "venture.daily_review", scope: "business", trigger: "reconciliation.daily", reads: "the venture briefing", produces: "venture.daily_report", output: { state: "string", metric_changes: "array", exceptions: "array", tasks: "array", staffing_requests: "array", decisions: "array" }, period: { every: "day", at: "00:00" }, deadline: { at: "09:00" }, owner: "gm", beat: "daily-report" },
	{ name: "treasury.weekly_review", scope: "entity", trigger: "Monday 06:00", reads: "ledger and policy", produces: "treasury.reviewed", output: { event: "string" }, period: { every: "week", day: "mon", at: "06:00" }, deadline: { minutes: 30 }, owner: "control" },
	{ name: "research.weekly_review", scope: "entity", trigger: "Monday 09:00", reads: "the pipeline, finished experiments", produces: "research.ranking", output: { ranking: "array", registrations: "array", archived: "array" }, period: { every: "week", day: "mon", at: "09:00" }, deadline: { minutes: 8 * 60 }, owner: "research_lead" },
	{ name: "capital.weekly_review", scope: "entity", trigger: "both Monday reviews", reads: "daily reports, the treasury review, the research ranking, staffing requests", produces: "capital.memo", output: { memo: "string", ranking: "array", limit_changes: "array" }, period: { every: "week", day: "mon", at: "17:00" }, deadline: { minutes: 19 * 60 }, owner: "ceo" },
	{ name: "improvement.weekly_review", scope: "entity", trigger: "Wednesday 09:00", reads: "the improvement backlog", produces: "improvement.decided", output: { assigned: "array" }, period: { every: "week", day: "wed", at: "09:00" }, deadline: { minutes: 8 * 60 }, owner: "control" },
	{ name: "close.monthly", scope: "entity", trigger: "the first business day", reads: "ledger, reconciliations", produces: "close.package", output: { package: "string" }, period: { every: "month", business_day: 1, at: "00:00" }, deadline: { business_day: 5 }, owner: "controller" },
	{ name: "scoring.monthly", scope: "entity", trigger: "after the close", reads: "archived forecasts, outcomes, evaluation results", produces: "scoring.monthly", output: { forecast_scores: "array" }, period: { every: "month", business_day: 5, at: "23:59" }, deadline: { business_day: 10 }, owner: "independent_reviewer" },
	{ name: "audit.segment", scope: "entity", trigger: "every audit.segment_minutes", reads: "new events", produces: "audit.segment_written", output: { segment: "string" }, period: { every: "minutes", minutes: 15 }, deadline: { minutes: 15 }, owner: "audit" },
	{ name: "audit.verification", scope: "entity", trigger: "daily, after reconciliation.daily", reads: "the chain, the segments, each effects feed, the Activity Log export", produces: "audit.verified", output: { verified: "boolean", findings: "array" }, period: { every: "day", at: "00:00" }, deadline: { at: "09:00" }, owner: "audit" },
	{ name: "subscription.daily_review", scope: "entity", trigger: "daily", reads: "the subscription register, usage feeds", produces: "subscription.reviewed", output: { renewal_due: "array", cancel: "array" }, period: { every: "day", at: "00:00" }, deadline: { at: "08:00" }, owner: "control" },
	{ name: "self_hosted.version_check", scope: "entity", trigger: "daily", reads: "each self-hosted tool's version and its vendor's releases", produces: "version.checked", output: { upgrades: "array", tasks: "array", refused: "array?" }, period: { every: "day", at: "00:00" }, deadline: { at: "10:00" }, owner: "control", held: { output: { upgrades: [], tasks: [] }, by: ["stop"] } },
	{ name: "transcript.purge", scope: "entity", trigger: "daily", reads: "transcripts past audit.transcript_retention_days", produces: "transcript.purged", output: { purged: "number", held: "number" }, period: { every: "day", at: "00:00" }, deadline: { at: "23:59" }, owner: "audit" },
	{ name: "money.invariants", scope: "entity", trigger: "daily, after reconciliation.daily", reads: "the event log, the treasury rows", produces: "money.checked", output: { problems: "array" }, period: { every: "day", at: "07:00" }, deadline: { at: "08:00" }, owner: "control" },
	{ name: "mail.subscriptions", scope: "entity", trigger: "hourly, and each change notification", reads: "mail subscriptions", produces: "mail.subscriptions_kept", output: { renewed: "number", created: "number", refused: "array?", skipped: "array?" }, period: { every: "minutes", minutes: 60 }, deadline: { minutes: 60 }, owner: "control", held: { output: { renewed: 0, created: 0 }, by: ["stop", "audit"] } },
	{ name: "mail.isolation_test", scope: "entity", trigger: "weekly, at least 2 hours after a scope change", reads: "the tenant's grants, each business mailbox", produces: "mail.isolation_tested", output: { code: "number", checks: "array" }, period: { every: "week", day: "sun", at: "03:00" }, deadline: { minutes: 24 * 60 }, owner: "control" },
	{ name: "compliance.case_review", scope: "entity", trigger: "daily", reads: "decided cases and their review dates", produces: "cases.reopened", output: { reopened: "array" }, period: { every: "day", at: "00:00" }, deadline: { at: "08:00" }, owner: "control" },
	{ name: "infra.plan_expiry", scope: "entity", trigger: "daily", reads: "change plans past their expiry", produces: "plans.expired", output: { expired: "array" }, period: { every: "day", at: "00:00" }, deadline: { at: "08:00" }, owner: "control" },
	// L121: the entity's checking account, read and imported six times a day, well inside treasury's feed age (05). With no
	// token in the vault a run completes with `reason` no_token, and the feed check says the feed never synced.
	{ name: "bank.feed", scope: "entity", trigger: "every 4 hours", reads: "the checking account's settled transactions and balance at the bank", produces: "bank.fed", output: { read: "boolean", lines: "number", matched: "number", suspense: "number", balance_cents: "number?", difference_cents: "number?", reason: "string?", refused: "array?" }, period: { every: "minutes", minutes: 240 }, deadline: { minutes: 60 }, owner: "control", held: { output: { read: false, lines: 0, matched: 0, suspense: 0 }, by: ["stop"] } },
	{ name: "processor.backfill", scope: "entity", trigger: "daily", reads: "each live processor connector's last backfill, owner stops lifted since", produces: "processor.backfilled", output: { backfilled: "array" }, period: { every: "day", at: "00:00" }, deadline: { at: "07:00" }, owner: "control" },
	{ name: "runners.dispatch", scope: "entity", trigger: "every minute", reads: "each venture's pending CI jobs on the internal GitLab, its runner job's executions", produces: "runners.dispatched", output: { started: "array", running: "boolean" }, period: { every: "minutes", minutes: 1 }, deadline: { minutes: 5 }, owner: "control", coalesce: true },
	{ name: "synthetic.hourly", scope: "entity", trigger: "hourly", reads: "each operating venture's live site, its latest release of the last hour or not yet checked while serving", produces: "synthetic.checked", output: { failed: "array", rolled_back: "array", tickets: "array" }, period: { every: "minutes", minutes: 60 }, deadline: { minutes: 60 }, owner: "control" },
	// PR-17's jobs, which control's main (main.ts) runs as cycles: G-83's library update tasks, G-42's evaluation of each
	// operating venture after the day's processor backfill, and the brain's weekly reverification and nightly bundle.
	{ name: "library.updates", scope: "entity", trigger: "daily", reads: "the library's versions, each venture's instances", produces: "library.update_opened", output: { opened: "array", skipped: "array", cards_refused: "array" }, period: { every: "day", at: "00:00" }, deadline: { at: "08:00" }, owner: "control" },
	{ name: "venture.evaluation", scope: "entity", trigger: "daily, after processor.backfill", reads: "each operating venture's windows and payment feed", produces: "venture.evaluated", output: { evaluated: "array" }, period: { every: "day", at: "07:00" }, deadline: { at: "09:00" }, owner: "control" },
	// L129: each metric's reading, which key results and the GM's daily review read, and the verdict of each objective whose
	// deadline has passed.
	{ name: "objectives.daily_review", scope: "entity", trigger: "daily, after processor.backfill", reads: "the metric registry, active objectives", produces: "objectives.reviewed", output: { read: "number", decided: "array", refused: "array" }, period: { every: "day", at: "07:00" }, deadline: { at: "09:00" }, owner: "control" },
	{ name: "brain.reverify", scope: "entity", trigger: "weekly", reads: "a sample of the brain's verified claims", produces: "brain.reverified", output: { sampled: "array" }, period: { every: "week", day: "sun", at: "04:00" }, deadline: { minutes: 24 * 60 }, owner: "control" },
	{ name: "brain.bundle", scope: "entity", trigger: "nightly", reads: "the brain's repository", produces: "brain.bundled", output: { blob: "string" }, period: { every: "day", at: "02:00" }, deadline: { at: "06:00" }, owner: "control" },
	{ name: "brain.rebuild", scope: "entity", trigger: "nightly", reads: "the brain's repository", produces: "brain.rebuilt", output: { commit: "string?", expired: "array", scopes: "array" }, period: { every: "day", at: "03:00" }, deadline: { at: "06:00" }, owner: "control" },
	{ name: "brain.sweep", scope: "entity", trigger: "monthly", reads: "the brain's current claims and their links", produces: "brain.swept", output: { contested: "array", stale: "array" }, period: { every: "month", business_day: 1, at: "04:00" }, deadline: { business_day: 2 }, owner: "control" },
];

export const cycleNamed = (name: string, registry: readonly Cycle[] = CYCLES): Cycle | undefined => registry.find((c) => c.name === name);

// The problems with a run's output, or none when it parses (G-33).
export function outputProblems(c: Cycle, raw: unknown): string[] {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [`${c.produces} is not an object`];
	const o = raw as Record<string, unknown>;
	return Object.entries(c.output).flatMap(([field, spec]) => {
		const v = o[field];
		if (v === undefined && spec.endsWith("?")) return [];
		const kind = spec.replace(/\?$/, "");
		const got = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
		return got === kind ? [] : [`${c.produces}.${field} is ${got === "undefined" ? "missing" : got}, not ${kind}`];
	});
}

// The local wall time of an instant in a time zone.
function wall(t: number, tz: string): { day: string; weekday: Weekday; hm: string } {
	const p = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" })
			.formatToParts(new Date(t))
			.map((x) => [x.type, x.value]),
	);
	return { day: `${p.year}-${p.month}-${p.day}`, weekday: String(p.weekday).toLowerCase().slice(0, 3) as Weekday, hm: `${p.hour}:${p.minute}` };
}

const offsetAt = (t: number, tz: string): number => {
	const w = wall(t, tz);
	const [y, m, d] = w.day.split("-").map(Number) as [number, number, number];
	const [h, mi] = w.hm.split(":").map(Number) as [number, number];
	return Date.UTC(y, m - 1, d, h, mi) - Math.floor(t / 60_000) * 60_000;
};

// The local day (YYYY-MM-DD) of an instant in a time zone.
export const dayOf = (t: number, tz: string): string => wall(t, tz).day;

// The instant of a local day and HH:MM in a time zone. A wall time a DST change skips moves forward by the gap, so
// 02:30 on a day that skips 02:00 to 03:00 is 03:30, and a skipped 00:00 is the first instant of its day.
export function zoned(day: string, hm: string, tz: string): number {
	const [y, m, d] = day.split("-").map(Number) as [number, number, number];
	const [h, mi] = hm.split(":").map(Number) as [number, number];
	const local = Date.UTC(y, m - 1, d, h, mi);
	const o1 = offsetAt(local, tz);
	const o2 = offsetAt(local - o1, tz);
	const t = local - o2;
	return t + offsetAt(t, tz) < local ? t + o2 - o1 : t;
}

const DAY_MS = 86_400_000;
export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekdayOf = (day: string): Weekday => WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()] as Weekday;
const isBusinessDay = (day: string) => !["sat", "sun"].includes(weekdayOf(day));

// The nth business day (Monday to Friday) of the month that holds `day`. Public holidays are not counted out.
export function businessDay(day: string, n: number): string {
	let d = `${day.slice(0, 7)}-01`;
	for (let seen = 0; ; d = addDays(d, 1)) if (isBusinessDay(d) && ++seen === n) return d;
}

export type Planned = { cycle: string; business: string | null; planned: number; deadline: number };

export function deadlineOf(c: Cycle, planned: number, tz: string): number {
	if ("at" in c.deadline) {
		const day = wall(planned, tz).day;
		const t = zoned(day, c.deadline.at, tz);
		return t > planned ? t : zoned(addDays(day, 1), c.deadline.at, tz);
	}
	if ("minutes" in c.deadline) return planned + c.deadline.minutes * 60_000;
	return zoned(addDays(businessDay(wall(planned, tz).day, c.deadline.business_day), 1), "00:00", tz) - 60_000;
}

// The runs a cycle plans in [from, to), in order: one per business for a business cycle.
export function plan(c: Cycle, tz: string, from: number, to: number, businesses: readonly string[] = []): Planned[] {
	const times: number[] = [];
	const p = c.period;
	if (p.every === "minutes") {
		const step = p.minutes * 60_000;
		for (let t = Math.ceil(from / step) * step; t < to; t += step) times.push(t);
	} else
		for (let day = addDays(wall(from, tz).day, -1); zoned(day, "00:00", tz) < to; day = addDays(day, 1)) {
			const on = p.every === "day" || (p.every === "week" && weekdayOf(day) === p.day) || (p.every === "month" && businessDay(day, p.business_day) === day);
			const t = zoned(day, p.at, tz);
			if (on && t >= from && t < to) times.push(t);
		}
	const scopes = c.scope === "business" ? businesses : [null];
	return times.flatMap((planned) => scopes.map((business) => ({ cycle: c.name, business, planned, deadline: deadlineOf(c, planned, tz) })));
}

// The cron entries the scheduler installs, one per cycle with a fixed time, in the entity's zone (G-33: cron entries
// are generated from the registry, never written by hand).
export function cron(registry: readonly Cycle[], tz: string): string[] {
	const hm = (at: string) => at.split(":").map(Number) as [number, number];
	const dow = (d: Weekday) => WEEKDAYS.indexOf(d);
	return [
		`CRON_TZ=${tz}`,
		...registry.map((c) => {
			const p = c.period;
			if (p.every === "minutes") return p.minutes % 60 === 0 ? `0 */${p.minutes / 60} * * * ${c.name}` : `*/${p.minutes} * * * * ${c.name}`;
			const [h, m] = hm(p.at);
			if (p.every === "day") return `${m} ${h} * * * ${c.name}`;
			if (p.every === "week") return `${m} ${h} * * ${dow(p.day)} ${c.name}`;
			// The nth business day falls within the first n + 4 days. Cron ORs a day of the month with a day of the week, so
			// the entry names only the days, and the job runs only on its business day.
			return `${m} ${h} 1-${Math.min(p.business_day + 4, 28)} * * ${c.name}`;
		}),
	];
}

// The role a cycle's or a task's owner answers to. A GM answers to the business's director, or to the CEO while it has
// none; a worker or QA to its GM; every other agent role to the CEO; the CEO to the owner. Code answers to the Platform lead.
export function supervisor(owner: Owner, hasDirector = false): RoleTitle {
	if (owner === "control" || owner === "audit") return "platform_lead";
	if (owner === "owner" || owner === "ceo") return "owner";
	if (owner === "worker" || owner === "qa") return "gm";
	if (owner === "gm" && hasDirector) return "director";
	return "ceo";
}
