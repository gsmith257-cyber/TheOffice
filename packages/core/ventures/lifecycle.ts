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
// A venture in one of these takes on nothing new, and what it has comes down.
export const CLOSING: readonly string[] = ["winding_down", "commercially_closed", "financially_closed"] satisfies VentureState[];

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

// A role title that may sign a move. `control` is the automatic trigger, which no role decides.
export type Title = "ceo" | "director" | "gm" | "controller" | "compliance" | "control";
// What control checks from records before a move; each guard's refusal is its own reason.
export type Guard = "first_paid_order" | "launch_tested" | "wind_down_approved" | "watch_evaluation" | "in_band" | "recovery" | "exit_met" | "closed_commercially" | "closed_financially" | "partners_recoverable" | "connectors_live";

// Who signs a move, as pairs: the decider (`by`) holds the first title, and the verifier (`verifiedBy`) the second, or
// there is no verifier when it is null.
export type Signers = readonly (readonly [Title, Title | null])[];
export type VentureRow = Row<VentureState, VentureEvent> & { signers: Signers; guards: readonly Guard[] };

const row = (from: VentureState | "none", event: VentureEvent, to: VentureState, signers: Signers, guards: readonly Guard[], guard: string): VentureRow => ({
	from,
	event,
	to,
	actor: signers.map(([by, verifier]) => (verifier ? `${by}, verified by ${verifier}` : by)).join(" or "),
	guard,
	signers,
	guards,
});
const alone = (t: Title): Signers => [[t, null]];
const VERIFIED: Signers = [["gm", "director"]];
const WIND_DOWN = ["wind_down_approved"] as const;

const ROWS: readonly VentureRow[] = [
		row("none", "funded", "incubating", alone("ceo"), [], "the CEO moves a funded pitch into Incubate, which creates the business"),
		row("incubating", "launched", "operating", VERIFIED, ["partners_recoverable", "first_paid_order", "launch_tested", "connectors_live"], "every partner in the recovery inventory verified owner-recoverable, a paid order, checkout, fulfillment, support and refund each tested, and every connector the launch plan made live"),
		row("incubating", "pilot_failed", "winding_down", alone("ceo"), WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("operating", "watch_triggered", "watch", alone("control"), ["watch_evaluation"], "control's evaluation returned watch"),
		row("watch", "recovered", "operating", alone("director"), ["in_band"], "the next sufficiently sampled window is back inside the band"),
		row("watch", "recovery_authorized", "turnaround", alone("director"), ["recovery"], "a dated recovery experiment with a spend ceiling and exit thresholds"),
		row("watch", "no_testable_cause", "winding_down", alone("ceo"), WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("turnaround", "exit_met", "operating", alone("director"), ["exit_met"], "the exit thresholds met by the deadline"),
		row("turnaround", "turnaround_failed", "winding_down", alone("ceo"), WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("operating", "thesis_falsified", "winding_down", alone("ceo"), WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("watch", "thesis_falsified", "winding_down", alone("ceo"), WIND_DOWN, "an approved venture.wind_down, after its challenge"),
		row("winding_down", "commercially_closed", "commercially_closed", VERIFIED, ["closed_commercially"], "the close records of commercially_closed"),
		row("commercially_closed", "financially_closed", "financially_closed", [["controller", "compliance"], ["compliance", "controller"]], ["closed_financially"], "the close records of financially_closed"),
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
	| "partner_unrecoverable"
	| "connector_not_live"
	| CloseProblem;
export type CloseProblem = "live_checkout" | "live_campaign" | "live_subscription" | "notice_missing" | "dispute_window_open" | "holdback_open" | "refund_open" | "suspense_open" | "live_connector";

export const rowOf = (from: VentureState | "none", event: VentureEvent): VentureRow | undefined => ROWS.find((r) => r.from === from && r.event === event);

// The checks in order: the move exists, its decider and verifier sign as a pair of the row's, no hold stops it, and
// each guard passed. A guard control did not compute refuses the move, so a guard added to a row cannot pass
// unchecked. `by` and `verifiedBy` are the titles of the roles that signed, with the CEO standing as director while the
// venture is in the CEO pool (docs/spec/04-authority.md). From `none`, the funded row opens a venture: research's move
// into Incubate decides it before the business exists.
export type Signed = { by: readonly Title[]; verifiedBy?: readonly Title[] };
export function decide(
	from: VentureState | "none",
	event: VentureEvent,
	x: Signed & { held: boolean; guards: Partial<Record<Guard, MoveRefusal | null>> },
): { ok: true; to: VentureState } | { ok: false; reason: MoveRefusal } {
	const r = rowOf(from, event);
	if (!r) return { ok: false, reason: "no_transition" };
	if (!r.signers.some(([by, verifier]) => x.by.includes(by) && (verifier === null ? !x.verifiedBy : !!x.verifiedBy?.includes(verifier)))) return { ok: false, reason: "not_decider" };
	// docs/spec/03-domain-model.md#holds: a venture under a business hold can still move to winding_down.
	if (x.held && r.to !== "winding_down") return { ok: false, reason: "held" };
	for (const g of r.guards) {
		const v = x.guards[g];
		if (v === undefined) return { ok: false, reason: "guard_unchecked" };
		if (v !== null) return { ok: false, reason: v };
	}
	return { ok: true, to: r.to };
}
