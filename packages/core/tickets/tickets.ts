// Tickets (build plan PR-12d, docs/spec/16-objectives-and-delivery.md#qa-and-tickets): the lifecycle, who may move a
// ticket, severity and due times, the S1 rules and gate G-54. Pure: packages/control/delivery applies it, and
// migration 0025's triggers and checks refuse the same changes when a caller skips control.
import type { Lifecycle } from "../lifecycle/lifecycle.ts";

export const TICKET_STATES = ["new", "triaged", "in_progress", "in_review", "verifying", "closed", "duplicate", "wont_fix"] as const;
export type TicketState = (typeof TICKET_STATES)[number];
export const SEVERITIES = ["S1", "S2", "S3", "S4"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const KINDS = ["bug", "feature", "chore"] as const;
export type Kind = (typeof KINDS)[number];
export const SOURCES = ["synthetic_check", "error_monitoring", "support_case", "release_check", "rehearsal", "image_build"] as const;
export type Source = (typeof SOURCES)[number];
// What an S1 breaks. Checkout and customer data hold checkout; security alone does not.
export const BREAKS = ["checkout", "customer_data", "security"] as const;
export type Breaks = (typeof BREAKS)[number];
export type TicketEvent = "file" | "triage" | "mark_duplicate" | "claim" | "open_review" | "request_changes" | "ship" | "verify" | "reopen" | "wont_fix";

// The ticket table of docs/spec/16, one row per from state.
export const ticketLifecycle: Lifecycle<TicketState, TicketEvent> = {
	name: "ticket",
	states: {
		new: { terminal: false }, triaged: { terminal: false }, in_progress: { terminal: false }, in_review: { terminal: false },
		verifying: { terminal: false }, closed: { terminal: false }, duplicate: { terminal: true }, wont_fix: { terminal: true },
	},
	events: ["file", "triage", "mark_duplicate", "claim", "open_review", "request_changes", "ship", "verify", "reopen", "wont_fix"],
	rows: [
		{ from: "none", event: "file", to: "new", actor: "qa, gm or a check", guard: "a source with evidence" },
		{ from: "new", event: "triage", to: "triaged", actor: "qa or gm", guard: "sets severity and owner" },
		{ from: "new", event: "mark_duplicate", to: "duplicate", actor: "qa or gm", guard: "links a ticket of the same venture" },
		{ from: "triaged", event: "mark_duplicate", to: "duplicate", actor: "qa or gm", guard: "links a ticket of the same venture" },
		{ from: "triaged", event: "claim", to: "in_progress", actor: "the owner", guard: "the ticket's owner claims it" },
		{ from: "in_progress", event: "open_review", to: "in_review", actor: "the claimant", guard: "the fix's pull request is open" },
		{ from: "in_review", event: "request_changes", to: "in_progress", actor: "qa or control", guard: "a review by no fixer asks for changes, or the approved merge was refused" },
		{ from: "in_review", event: "ship", to: "verifying", actor: "control", guard: "the fix is merged and released" },
		{ from: "verifying", event: "verify", to: "closed", actor: "qa", guard: "not a fixer, and the check that found it passes on the released code" },
		{ from: "verifying", event: "reopen", to: "triaged", actor: "qa, gm or a check", guard: "the check fails again" },
		{ from: "closed", event: "reopen", to: "triaged", actor: "qa, gm or a check", guard: "the check fails again" },
		{ from: "new", event: "wont_fix", to: "wont_fix", actor: "gm", guard: "a reason" },
		{ from: "triaged", event: "wont_fix", to: "wont_fix", actor: "gm", guard: "a reason" },
	],
};

export const next = (from: TicketState | "none", event: TicketEvent): TicketState | null => ticketLifecycle.rows.find((r) => r.from === from && r.event === event)?.to ?? null;

// The states between filing and the fix shipping. An S1 is a P0 task's work in them, and one that breaks checkout or
// customer data holds checkout in them.
export const UNSHIPPED: readonly TicketState[] = ["new", "triaged", "in_progress", "in_review"];
export const OPEN: readonly TicketState[] = [...UNSHIPPED, "verifying"];
export const needsP0 = (t: { severity: Severity; state: TicketState }) => t.severity === "S1" && UNSHIPPED.includes(t.state);
// An S1's P0 task stays P0 work while the ticket is an open S1, until QA closes it. A move that leaves S1, or ends the
// ticket as a duplicate, won't fix or closed, ends a live P0 task.
export const p0Work = (t: { severity: Severity; state: TicketState }) => t.severity === "S1" && OPEN.includes(t.state);
export const holdsCheckout = (t: { severity: Severity; state: TicketState; breaks: readonly Breaks[] }) =>
	needsP0(t) && t.breaks.some((b) => b === "checkout" || b === "customer_data");

// Due times, the `tickets` section of spec/policy/operating.launch.json, counted from filing. S4 is due at the next
// planned release, which has no time yet.
export type TicketPolicy = { s1_due_hours: number; s2_due_days: number; s3_due_days: number };
export function dueAt(severity: Severity, filedAt: string, p: TicketPolicy): string | null {
	const hours = { S1: p.s1_due_hours, S2: p.s2_due_days * 24, S3: p.s3_due_days * 24, S4: null }[severity];
	return hours === null ? null : new Date(Date.parse(filedAt) + hours * 3_600_000).toISOString();
}

export type Problem = { reason: string; message: string };
const problem = (reason: string, message: string): Problem => ({ reason, message });

// A severity and what it breaks agree: an S1, and only an S1, names what is broken.
export function checkSeverity(severity: unknown, breaks: unknown): Problem | null {
	if (!SEVERITIES.includes(severity as Severity)) return problem("bad_severity", "a severity is S1, S2, S3 or S4");
	if (!Array.isArray(breaks) || !breaks.every((b) => BREAKS.includes(b)) || new Set(breaks).size !== breaks.length) return problem("bad_breaks", "an S1 names checkout, customer_data or security");
	return (severity === "S1") === (breaks.length > 0) ? null : problem("bad_breaks", "an S1, and only an S1, names whether checkout, customer data or security is broken");
}

// Who acts: a role, with its title and business, or null for control and the checks it runs.
export type Actor = { role: string; title: string; business: string | null } | null;
export type TicketView = { business: string; state: TicketState; owner_role: string; claimed_by: string | null; fixers: readonly string[]; released_in: string | null };
const of = (by: Actor, t: { business: string }, ...titles: string[]) => by !== null && titles.includes(by.title) && (by.business === null || by.business === t.business);

// Filing: a check (null), QA or the GM of the venture, and the support worker for a support case it classified as a
// bug (16's ticket sources). Only the hourly checks file a synthetic check's ticket, which they file once per open
// problem under the venture's lock, and only control files a failed image build's (L141); QA triages both.
export function mayFile(by: Actor, business: string, source: Source): Problem | null {
	if (by === null) return null;
	if (source === "synthetic_check") return problem("not_a_check", "only the hourly synthetic checks file a synthetic_check ticket");
	if (source === "image_build") return problem("not_a_check", "only control files an image_build ticket, from the build that failed");
	const own = by.business === null || by.business === business;
	return own && (by.title === "qa" || by.title === "gm" || (by.title === "worker" && source === "support_case")) ? null : problem("not_qa_or_gm", "a check, QA, the GM or a support case files a venture's tickets");
}

// G-54 and the ticket lifecycle's actors. `check` is the verifying check's result on a release.
export function may(event: TicketEvent, t: TicketView | null, by: Actor, check?: { passed: boolean; on: string }): Problem | null {
	const to = next(t?.state ?? "none", event);
	if (!to) return problem("wrong_state", `a ${t?.state ?? "new"} ticket cannot ${event.replace("_", " ")}`);
	const venture = t ?? { business: by?.business ?? "" };
	switch (event) {
		case "file":
			return mayFile(by, venture.business, "release_check");
		case "reopen":
			return by === null || of(by, venture, "qa", "gm") ? null : problem("not_qa_or_gm", "QA, the GM or a check reopens a ticket");
		case "triage":
		case "mark_duplicate":
			return of(by, venture, "qa", "gm") ? null : problem("not_qa_or_gm", "QA or the GM triages a ticket");
		case "wont_fix":
			return of(by, venture, "gm") ? null : problem("not_gm", "the GM decides not to fix a ticket");
		case "claim":
			return by !== null && by.role === t!.owner_role ? null : problem("not_owner", "the ticket's owner claims it");
		case "open_review":
			return by !== null && by.role === t!.claimed_by ? null : problem("not_claimant", "the developer who claimed the ticket opens its review");
		case "request_changes":
			// SOD-11: control sends a fix back when its merge was refused, and otherwise a QA worker who wrote none of it.
			if (by === null) return null;
			if (t!.fixers.includes(by.role)) return problem("self_review", "the developer who wrote the fix never reviews it (SOD-11)");
			return of(by, venture, "qa") ? null : problem("not_qa", "the QA worker reviews a fix");
		case "ship":
			return by === null ? null : problem("not_control", "control records that the fix shipped");
		case "verify":
			// SOD-11: a developer never verifies its own fix.
			if (by !== null && t!.fixers.includes(by.role)) return problem("self_verification", "the developer who wrote the fix never verifies it (SOD-11)");
			if (!of(by, venture, "qa")) return problem("not_qa", "the QA worker verifies a fix");
			if (!check?.passed || check.on !== t!.released_in) return problem("check_not_passed", "a ticket closes only when the check that found it passes on the released code");
			return null;
	}
}
