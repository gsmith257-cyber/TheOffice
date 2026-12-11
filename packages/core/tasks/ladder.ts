// The automation ladder (docs/spec/14-operating-loop.md#the-automation-ladder, gate G-35) as a transition table: for
// each level, what each event does to a task type's rung in one business. The thresholds come from the operating
// policy's `loop.ladder`, never from this file. control applies step() and records each effect with its event.

export const LEVELS = ["L1", "L2", "L3"] as const;
export type Level = (typeof LEVELS)[number];

// spec/policy/operating.launch.json `loop.ladder`.
export type LadderPolicy = { l2_min_runs: number; l2_min_accepted_bps: number; l2_sample_bps: number; l3_replay_runs: number };

// A task type's place in one business. `runs` and `accepted` count the judged runs since it entered `level`.
// `incident` is the ref of the incident that holds it: set by an incident, and cleared only by that incident's review.
// A held rung never moves up. An incident at L1 stays at L1 and is held, and its effect still says so.
export type Rung = { level: Level; runs: number; accepted: number; incident: string | null };

export type LadderEvent =
	| { kind: "judged"; accepted: boolean }
	| { kind: "incident"; class: "money" | "data"; ref: string }
	| { kind: "incident_reviewed"; ref: string }
	// The code built for an L2 task type was replayed on its last runs and run on its evaluation set.
	| { kind: "replayed"; runs: number; matched: number; eval_passed: boolean };

export type Effect =
	| { kind: "promoted"; from: Level; to: Level }
	| { kind: "demoted"; from: Level; to: Level; incident: string }
	// Entering L2 files an improvement item to turn the task type into code.
	| { kind: "file_improvement"; why: "turn_into_code" };

export type Step = { rung: Rung; effects: Effect[] };
type Transition<E extends LadderEvent> = (r: Rung, e: E, p: LadderPolicy) => Step;
type On<K extends LadderEvent["kind"]> = Transition<Extract<LadderEvent, { kind: K }>>;
type Table = { [L in Level]: { [K in LadderEvent["kind"]]: On<K> } };

const at = (level: Level, incident: string | null): Rung => ({ level, runs: 0, accepted: 0, incident });
const stay = (r: Rung): Step => ({ rung: r, effects: [] });
const count: On<"judged"> = (r, e) => stay({ ...r, runs: r.runs + 1, accepted: r.accepted + (e.accepted ? 1 : 0) });
const down = (to: Level): On<"incident"> => (r, e) => ({ rung: at(to, e.ref), effects: [{ kind: "demoted", from: r.level, to, incident: e.ref }] });
const release: On<"incident_reviewed"> = (r, e) => stay(e.ref === r.incident ? { ...r, incident: null } : r);
const noReplay: On<"replayed"> = stay;

export const LADDER: Table = {
	L1: {
		judged: (r, e, p) => {
			const n = count(r, e, p).rung;
			return n.incident !== null || n.runs < p.l2_min_runs || n.accepted * 10_000 < p.l2_min_accepted_bps * n.runs ? stay(n) : { rung: at("L2", null), effects: [{ kind: "promoted", from: "L1", to: "L2" }, { kind: "file_improvement", why: "turn_into_code" }] };
		},
		incident: down("L1"),
		incident_reviewed: release,
		replayed: noReplay,
	},
	L2: {
		judged: count,
		incident: down("L1"),
		incident_reviewed: release,
		replayed: (r, e, p) => (r.incident === null && e.eval_passed && e.runs >= p.l3_replay_runs && e.matched === e.runs ? { rung: at("L3", null), effects: [{ kind: "promoted", from: "L2", to: "L3" }] } : stay(r)),
	},
	L3: { judged: count, incident: down("L2"), incident_reviewed: release, replayed: noReplay },
};

export const step = (r: Rung, e: LadderEvent, p: LadderPolicy): Step => (LADDER[r.level][e.kind] as Transition<LadderEvent>)(r, e, p);

// Where a task type starts in a business. One that touches money or customer data starts at L1 whatever its history
// elsewhere; any other starts at the lowest level it holds in the entity's other businesses, or L1.
export function initialLevel(touches: { money: boolean; customer_data: boolean }, elsewhere: readonly Level[]): Level {
	if (touches.money || touches.customer_data || !elsewhere.length) return "L1";
	return LEVELS.find((l) => elsewhere.includes(l)) ?? "L1";
}

// Whether a run at this level goes to the reviewer: every run at L1, a sample of l2_sample_bps at L2 and L3. `draw` is
// a uniform whole number in [0, 10000), recorded with the acceptance.
export const sampled = (level: Level, draw: number, p: LadderPolicy): boolean => level === "L1" || draw < p.l2_sample_bps;
