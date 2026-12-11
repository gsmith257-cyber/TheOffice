// The venture lifecycle (docs/spec/03-domain-model.md#venture-lifecycle) as a transition table, gates G-42 and G-43.
// Each row names who decides it and the guards control computes from records before the move. decide() is the order
// the checks run in; packages/control/ventures loads the records and migration 0033's trigger refuses the same moves
// when a caller skips control.
import type { Lifecycle, Row } from "../lifecycle/lifecycle.ts";

const STATES = {
	incubating: { terminal: false },
	operating: { terminal: false },
	watch: { terminal: false },
	turnaround: { terminal: false },
	winding_down: { terminal: false },
	commercially_closed: { terminal: false },
	financially_closed: { terminal: true },
} as const;
export type VentureState = keyof typeof STATES;
export const VENTURE_STATES = Object.keys(STATES) as VentureState[];

export const VENTURE_EVENTS = [
	"funded",
	"launched",
	"pilot_failed",
	"watch_triggered",
	"recovered",
	"recovery_authorized",
	"no_testable_cause",
	"exit_met",
	"turnaround_failed",
	"thesis_falsified",
	"commercially_closed",
	"financially_closed",
] as const;
export type VentureEvent = (typeof VENTURE_EVENTS)[number];

// A role title that may decide a move. `control` is the automatic trigger, which no role decides.
export type Title = "ceo" | "director" | "controller" | "compliance" | "control";
// What control checks from records before a move; each guard's refusal is its own reason.
export type Guard = "first_paid_order" | "launch_tested" | "wind_down_approved" | "watch_evaluation" | "in_band" | "recovery" | "exit_met" | "closed_commercially" | "closed_financially";

export type VentureRow = Row<VentureState, VentureEvent> & { deciders: readonly Title[]; guards: readonly Guard[] };

const row = (from: VentureState | "none", event: VentureEvent, to: VentureState, deciders: readonly Title[], guards: readonly Guard[], guard: string): VentureRow => ({
	from,
	event,
	to,
	actor: deciders.join(" and "),
	guard,
	deciders,
	guards,
});
const WIND_DOWN = ["wind_down_approved"] as const;

const ROWS: readonly VentureRow[] = [
		row("none", "funded", "incubating", ["ceo"], [], "the CEO signs a funded pitch; Incubate creates the business"),
		row("incubating", "launched", "operating", ["director"], ["first_paid_order", "launch_tested"], "a paid order, and checkout, fulfillment, support and refund each tested"),
		row("incubating", "pilot_failed", "winding_down", ["ceo"], WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("operating", "watch_triggered", "watch", ["control"], ["watch_evaluation"], "control's evaluation returned watch"),
		row("watch", "recovered", "operating", ["director"], ["in_band"], "the next sufficiently sampled window is back inside the band"),
		row("watch", "recovery_authorized", "turnaround", ["director"], ["recovery"], "a dated recovery experiment with a spend ceiling and exit thresholds"),
		row("watch", "no_testable_cause", "winding_down", ["ceo"], WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("turnaround", "exit_met", "operating", ["director"], ["exit_met"], "the exit thresholds met by the deadline"),
		row("turnaround", "turnaround_failed", "winding_down", ["ceo"], WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("operating", "thesis_falsified", "winding_down", ["ceo"], WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("watch", "thesis_falsified", "winding_down", ["ceo"], WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("winding_down", "commercially_closed", "commercially_closed", ["director"], ["closed_commercially"], "the close records of commercially_closed"),
		row("commercially_closed", "financially_closed", "financially_closed", ["controller", "compliance"], ["closed_financially"], "the close records of financially_closed"),
];
export const ventureLifecycle: Lifecycle<VentureState, VentureEvent> = { name: "venture", states: STATES, events: VENTURE_EVENTS, rows: ROWS };

export type MoveRefusal =
	| "no_transition"
	| "not_decider"
	| "held"
	| "guard_unchecked"
	| "no_paid_order"
	| "launch_untested"
	| "record_missing"
	| "no_wind_down"
	| "no_watch_evaluation"
	| "out_of_band"
	| "no_recovery"
	| "exit_not_met"
	| CloseProblem;
export type CloseProblem = "live_checkout" | "live_campaign" | "live_subscription" | "notice_missing" | "dispute_window_open" | "refund_open" | "suspense_open" | "live_connector";

export const rowOf = (from: VentureState, event: VentureEvent): VentureRow | undefined => ROWS.find((r) => r.from === from && r.event === event);

// The checks in order: the move exists, its deciders all signed, no hold stops it, and each guard passed. A guard
// control did not compute refuses the move, so a guard added to a row cannot pass unchecked. `actors` are the titles
// that decided, with the CEO standing as director while the venture has none (docs/spec/04-authority.md).
export function decide(
	from: VentureState,
	event: VentureEvent,
	x: { actors: readonly Title[]; held: boolean; guards: Partial<Record<Guard, MoveRefusal | null>> },
): { ok: true; to: VentureState } | { ok: false; reason: MoveRefusal } {
	const r = rowOf(from, event);
	if (!r || r.from === "none") return { ok: false, reason: "no_transition" };
	if (!r.deciders.every((t) => x.actors.includes(t))) return { ok: false, reason: "not_decider" };
	// docs/spec/03-domain-model.md#holds: a venture under a business hold can still move to winding_down.
	if (x.held && r.to !== "winding_down") return { ok: false, reason: "held" };
	for (const g of r.guards) {
		const v = x.guards[g];
		if (v === undefined) return { ok: false, reason: "guard_unchecked" };
		if (v !== null) return { ok: false, reason: v };
	}
	return { ok: true, to: r.to };
}
