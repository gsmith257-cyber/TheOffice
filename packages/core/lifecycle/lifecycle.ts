export interface Row<S extends string, E extends string> {
	from: S | "none";
	event: E;
	to: S;
	actor: string;
	guard: string;
}

export interface Lifecycle<S extends string = string, E extends string = string> {
	name: string;
	states: Record<S, { terminal: boolean }>;
	events: readonly E[];
	rows: readonly Row<S, E>[];
}

export type LifecycleError =
	| { code: "unknown_state"; row: number; state: string }
	| { code: "unknown_event"; row: number; event: string }
	| { code: "terminal_exit"; row: number; state: string }
	| { code: "unused_event"; event: string }
	| { code: "unreachable_state"; state: string }
	| { code: "dead_end"; state: string };

function closure(start: string[], edges: [string, string][]): Set<string> {
	const seen = new Set(start);
	for (const node of seen) for (const [a, b] of edges) if (a === node) seen.add(b);
	return seen;
}

export function checkLifecycle(lifecycle: Lifecycle): LifecycleError[] {
	const errors: LifecycleError[] = [];
	const states = Object.keys(lifecycle.states);
	const terminal = (state: string) => lifecycle.states[state]?.terminal === true;
	lifecycle.rows.forEach(({ from, event, to }, row) => {
		if (from !== "none" && !states.includes(from)) errors.push({ code: "unknown_state", row, state: from });
		if (!states.includes(to)) errors.push({ code: "unknown_state", row, state: to });
		if (!lifecycle.events.includes(event)) errors.push({ code: "unknown_event", row, event });
		if (terminal(from)) errors.push({ code: "terminal_exit", row, state: from });
	});
	for (const event of lifecycle.events) if (!lifecycle.rows.some((r) => r.event === event)) errors.push({ code: "unused_event", event });
	const reached = closure(["none"], lifecycle.rows.map((r) => [r.from, r.to]));
	const live = closure(states.filter(terminal), lifecycle.rows.map((r) => [r.to, r.from]));
	for (const state of states) {
		if (!reached.has(state)) errors.push({ code: "unreachable_state", state });
		if (!terminal(state) && !live.has(state)) errors.push({ code: "dead_end", state });
	}
	return errors;
}
