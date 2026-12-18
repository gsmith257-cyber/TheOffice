// The reconciliation job over change attempts with no result (build plan PR-17, packages/control/infra/README.md). A
// change whose deployment call never answered stays in flight, and its plan keeps its cost, until this job settles it:
// it runs the applier's `lookup` for each attempt, by the deployment name the attempt's idempotency key gives, and
// records what it finds. An ended deployment is recorded as succeeded or failed with its deployment id. A deployment
// that does not exist once the deployments manifest's max_landing_seconds have passed since the attempt started can no
// longer land, so the attempt is withdrawn. A running one, or a missing one still inside the bound, is left for the next
// run. office_executor reads no change_attempt row and writes no change_result, so `pending` and `record` are control's
// (lane C's port); the job only asks Azure. One attempt whose lookup throws stops none after it, and the run throws
// those errors together at the end, as recover() does.
import type { Applied, ApplyCall } from "../../core/infra/grant.ts";
import { DEPLOYMENTS } from "./send.ts";

export type Attempt = { call: ApplyCall; started_at: number };
export type Settled = { call: ApplyCall; outcome: "succeeded" | "failed"; receipt: string } | { call: ApplyCall; outcome: "withdrawn" };
export type Reconciled = Settled | { call: ApplyCall; outcome: "running" | "may_land" };

export const LANDING_MS = DEPLOYMENTS.retry.max_landing_seconds * 1000;

export function reconcileChanges(cfg: {
	lookup: (call: ApplyCall) => Promise<Applied | "running" | "not_found">;
	pending: () => Promise<readonly Attempt[]>;
	record: (s: Settled) => Promise<void>;
	now: () => number;
	landingMs?: number;
}): () => Promise<Reconciled[]> {
	const landingMs = cfg.landingMs ?? LANDING_MS;
	const settle = async (a: Attempt): Promise<Reconciled> => {
		const found = await cfg.lookup(a.call);
		if (found === "running") return { call: a.call, outcome: "running" };
		if (found === "not_found") {
			if (cfg.now() - a.started_at < landingMs) return { call: a.call, outcome: "may_land" };
			const s: Settled = { call: a.call, outcome: "withdrawn" };
			await cfg.record(s);
			return s;
		}
		if (found.outcome === "refused") throw new Error(`${a.call.idempotency_key}: a lookup answered refused`);
		const s: Settled = { call: a.call, outcome: found.outcome, receipt: found.receipt };
		await cfg.record(s);
		return s;
	};
	return async () => {
		const out: Reconciled[] = [];
		const threw: Error[] = [];
		for (const a of await cfg.pending()) {
			try {
				out.push(await settle(a));
			} catch (e) {
				threw.push(new Error(`${a.call.idempotency_key}: ${e instanceof Error ? e.message : String(e)}`, { cause: e }));
			}
		}
		if (threw.length) throw new AggregateError(threw, `reconcile: ${threw.map((e) => e.message).join("; ")}`);
		return out;
	};
}
