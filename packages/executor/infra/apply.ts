// The executor's end of control's apply driver (L45, L48): the internal port's /infra/apply and /infra/reconcile.
// control/infra's minute driver runs the stops and treasury's recheck, commits the change's in-flight row, then hands
// over one resource's change with its `infra` library template. /infra/apply runs it on the Azure applier with the
// executor's own credentials, which control never holds: the deployment's PUT is the one call that changes anything,
// and nothing else is called before it. Right before that PUT the applier asks whether an owner stop over the company's
// tools is in force, and under one the change is refused with no call, as the Send seam would refuse it too.
// /infra/reconcile runs the reconciliation job's lookups over the attempts control hands it and returns what each found,
// for control to record, since office_executor writes no change_result.
import type { Applied, Applier, ApplyCall, CallTemplate } from "../../core/infra/grant.ts";
import type { HoldId } from "../../core/ids.ts";
import { parseResourceId } from "../../core/infra/plan.ts";
import { type Attempt, type Reconciled, reconcileChanges } from "./reconcile.ts";

const text = (raw: unknown, what: string): string => {
	if (typeof raw !== "string" || raw === "") throw new Error(`the change's ${what} is not text`);
	return raw;
};
const record = (raw: unknown, what: string): Readonly<Record<string, unknown>> => {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`the change's ${what} is not an object`);
	return raw as Record<string, unknown>;
};

// One resource's change as control's port sends it.
export function callOf(raw: unknown): ApplyCall {
	const c = record(raw, "call");
	const t = c.template === null ? null : record(c.template, "template");
	const variables = t ? record(t.variables, "template variables") : {};
	const template: CallTemplate | null = t && {
		item: text(t.item, "template item"),
		version: text(t.version, "template version"),
		sha256: text(t.sha256, "template SHA-256"),
		variables: Object.fromEntries(Object.entries(variables).map(([k, v]) => [k, text(v, `variable ${k}`)])),
		body: record(t.body, "template body"),
	};
	const resource = parseResourceId(c.resource, "resource");
	if (!resource.ok) throw new Error(`the change's ${resource.errors.join("; ")}`);
	return { resource: resource.value, change: text(c.change, "change") as ApplyCall["change"], size: text(c.size, "size"), region: text(c.region, "region"), idempotency_key: text(c.idempotency_key, "idempotency key"), template };
}

export function infraPort(cfg: { applier: Applier & { lookup(call: ApplyCall): Promise<Applied | "running" | "not_found"> }; stop: () => Promise<HoldId | null>; now: () => number }) {
	return {
		apply: async (raw: unknown): Promise<Applied> =>
			cfg.applier.apply(callOf(raw), async () => {
				const hold = await cfg.stop();
				return hold ? { reason: "blocked", blockers: [{ blocker: "owner_stop", hold }] } : null;
			}),
		reconcile: async (raw: unknown): Promise<Reconciled[]> => {
			if (!Array.isArray(raw)) throw new Error("the attempts are not a list");
			const attempts: Attempt[] = raw.map((a) => ({ call: callOf(record(a, "attempt").call), started_at: Number((a as { started_at?: unknown }).started_at) }));
			return reconcileChanges({ lookup: (c) => cfg.applier.lookup(c), pending: async () => attempts, record: async () => {}, now: cfg.now })();
		},
	};
}
