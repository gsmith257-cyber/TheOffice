// The `effect.unexplained` drill (build plan PR-17, Live). The drill makes a charge directly at the fake Stripe, as a
// person at the processor's dashboard would, with no action, capability or provider.called row behind it. Within one
// virtual day the executor's effects read and the audit job's reconcile must record it as `effect.unexplained`.
import type pg from "pg";
import { type DrillResult, eventsSince, judged, type Row } from "./drill.ts";

const DAY = 86_400_000;

export type UnexplainedRecord = { charge: string; madeAt: string; events: Row[] };

export function judge(r: UnexplainedRecord): DrillResult {
	const found = r.events.find((e) => e.type === "effect.unexplained" && e.payload.ref === r.charge);
	const failures = !found
		? [`${r.charge} was never recorded as effect.unexplained`]
		: Date.parse(found.at) - Date.parse(r.madeAt) > DAY
			? [`${r.charge} was recorded at ${found.at}, more than a day after ${r.madeAt}`]
			: [];
	return judged("effect_unexplained", failures, [`charge ${r.charge} at ${r.madeAt}`, ...(found ? [found.id] : [])]);
}

export const recorded = (db: pg.Pool, since: string): Promise<Row[]> => eventsSince(db, ["effect.unexplained"], since);
