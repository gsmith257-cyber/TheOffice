// The subscription register's lifecycle and its daily review (docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses,
// gates G-75 and G-76). Pure: days are local YYYY-MM-DD strings, counted in whole days.
import type { OnNoDecision } from "./plan.ts";

export const SUBSCRIPTION_STATES = ["active", "renewal_due", "cancelled", "ended"] as const;
export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];

export type Trigger = "review_opened" | "renew" | "cancel" | "deadline_renew" | "deadline_cancel" | "term_ended" | "unbought";

// The lifecycle table of 18, row for row. Migration 0031's trigger, as migration 0058 replaces it, allows the same moves.
export const LIFECYCLE: readonly { from: SubscriptionState; trigger: Trigger; to: SubscriptionState }[] = [
	{ from: "active", trigger: "review_opened", to: "renewal_due" },
	{ from: "renewal_due", trigger: "renew", to: "active" },
	{ from: "renewal_due", trigger: "cancel", to: "cancelled" },
	{ from: "renewal_due", trigger: "deadline_cancel", to: "cancelled" },
	{ from: "renewal_due", trigger: "deadline_renew", to: "active" },
	{ from: "active", trigger: "cancel", to: "cancelled" },
	{ from: "cancelled", trigger: "term_ended", to: "ended" },
	{ from: "active", trigger: "unbought", to: "ended" },
	{ from: "renewal_due", trigger: "unbought", to: "ended" },
];

export function transition(from: SubscriptionState, trigger: Trigger): SubscriptionState | null {
	return LIFECYCLE.find((r) => r.from === from && r.trigger === trigger)?.to ?? null;
}

const DAY_MS = 86_400_000;
export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

// The same day of the month n months later, or the month's last day when it has no such day: 31 January plus one
// month is 28 or 29 February.
export function addMonths(day: string, n: number): string {
	const [y, m, d] = day.split("-").map(Number) as [number, number, number];
	const first = new Date(Date.UTC(y, m - 1 + n, 1));
	const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
	return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}

// A term is the minimum term, or one billing month when there is none.
export const termMonths = (minTermMonths: number): number => Math.max(minTermMonths, 1);

// The last day a renewal decision counts: the renewal date less the vendor's notice period, and at least the day before
// it, since the vendor bills on the renewal date.
export const noticeDeadline = (renewsOn: string, noticeDays: number): string => addDays(renewsOn, -Math.max(noticeDays, 1));

// What the daily review reads of one registered subscription.
export type Registered = {
	id: string;
	state: SubscriptionState;
	renews_on: string;
	notice_days: number;
	on_no_decision: OnNoDecision;
	ends_on: string | null;
	// The day its idle window starts: the last day the vendor or the connector reported use, the day it was registered
	// when it has none yet, or the day the review saw its last cancel task closed, whichever is latest.
	idle_since: string;
	cancel_task_open: boolean;
};

export type ReviewLimits = { renewal_review_days: number; idle_days_before_cancel: number };

export type Due =
	| { subscription: string; act: "open_review"; deadline: string }
	| { subscription: string; act: "no_decision"; trigger: "deadline_renew" | "deadline_cancel" }
	| { subscription: string; act: "end" }
	| { subscription: string; act: "idle_cancel" };

// The daily review on the local day `today`. A review opens `renewal_review_days` before the notice deadline. A decision
// counts through the deadline day, so on the day after it a review nobody decided follows on_no_decision. A cancelled
// subscription ends on its end day. A live subscription idle for `idle_days_before_cancel` whole days
// gets one cancel task for its role, and another only after a fresh idle window once that task closes.
export function review(subs: readonly Registered[], today: string, limits: ReviewLimits): Due[] {
	const out: Due[] = [];
	for (const s of subs) {
		const deadline = noticeDeadline(s.renews_on, s.notice_days);
		if (s.state === "active" && daysBetween(today, deadline) <= limits.renewal_review_days) out.push({ subscription: s.id, act: "open_review", deadline });
		if (s.state === "renewal_due" && today > deadline) out.push({ subscription: s.id, act: "no_decision", trigger: s.on_no_decision === "renew" ? "deadline_renew" : "deadline_cancel" });
		if (s.state === "cancelled" && s.ends_on !== null && today >= s.ends_on) out.push({ subscription: s.id, act: "end" });
		if ((s.state === "active" || s.state === "renewal_due") && !s.cancel_task_open && daysBetween(s.idle_since, today) >= limits.idle_days_before_cancel) out.push({ subscription: s.id, act: "idle_cancel" });
	}
	return out;
}
