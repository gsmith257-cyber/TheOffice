// The reconciliation job over change attempts with no result (build plan PR-17), on the fake Resource Manager: an ended
// deployment is recorded with its outcome, one that can no longer land is withdrawn, and a running one, or a missing
// one still inside the landing bound, is left for the next run.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ApplyCall } from "../../core/infra/grant.ts";
import type { ResourceId } from "../../core/infra/plan.ts";
import { virtualClock } from "../fake.ts";
import { azureApplier, deploymentName } from "./applier.ts";
import { FakeAzure } from "./fake.ts";
import { type Attempt, LANDING_MS, reconcileChanges, type Settled } from "./reconcile.ts";
import { DEPLOYMENTS, direct } from "./send.ts";

const TOKEN = "arm-token-a";
const SUB = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const GROUP = `/subscriptions/${SUB}/resourceGroups/rg-office-tools`;
const callOf = (key: string): ApplyCall => ({ resource: `${GROUP}/providers/Microsoft.Compute/virtualMachines/vm-gitlab` as ResourceId, change: "create", size: "Standard_B2ms", region: "eastus2", idempotency_key: key });

function world() {
	const clock = virtualClock("2026-12-17T00:00:00.000Z");
	const azure = new FakeAzure(clock, TOKEN);
	const send = direct(DEPLOYMENTS, azure, { credential: () => TOKEN, stopped: () => false });
	const applier = azureApplier({ send, clock, deployment: () => null, record: async () => {} });
	const put = (key: string) => send({ operation: "deployment.put", params: { subscription: SUB, group: "rg-office-tools", deployment: deploymentName(key) }, query: {}, body: { properties: { mode: "Incremental", template: {}, parameters: {} } }, key });
	return { clock, azure, applier, put };
}

test("an ended deployment is recorded with its outcome, and one that can no longer land is withdrawn", async () => {
	const w = world();
	await w.put("plan_a:ended");
	w.clock.advance(w.azure.deployMs + 1);
	w.azure.deployMs = 2 * 3_600_000;
	await w.put("plan_a:running");
	const now = w.clock.now();
	const attempts: Attempt[] = [
		{ call: callOf("plan_a:running"), started_at: now },
		{ call: callOf("plan_a:ended"), started_at: now - 200_000 },
		{ call: callOf("plan_a:young"), started_at: now - LANDING_MS + 1 },
		{ call: callOf("plan_a:lost"), started_at: now - LANDING_MS },
	];
	const recorded: Settled[] = [];
	const run = reconcileChanges({ lookup: w.applier.lookup, pending: async () => attempts, record: async (s) => void recorded.push(s), now: w.clock.now });
	const out = await run();
	assert.deepEqual(
		out.map((o) => [o.call.idempotency_key, o.outcome]),
		[
			["plan_a:running", "running"],
			["plan_a:ended", "succeeded"],
			["plan_a:young", "may_land"],
			["plan_a:lost", "withdrawn"],
		],
	);
	assert.deepEqual(
		recorded.map((s) => [s.call.idempotency_key, s.outcome, "receipt" in s ? s.receipt : null]),
		[
			["plan_a:ended", "succeeded", `/subscriptions/${SUB}/resourcegroups/rg-office-tools/providers/Microsoft.Resources/deployments/${deploymentName("plan_a:ended")}`],
			["plan_a:lost", "withdrawn", null],
		],
	);
	assert.equal(LANDING_MS, 1_800_000, "the deployments manifest's max_landing_seconds");
});

test("one attempt whose lookup throws stops none after it, and the run reports it", async () => {
	const w = world();
	const recorded: Settled[] = [];
	const lookup = (c: ApplyCall) => (c.idempotency_key === "plan_b:broken" ? Promise.reject(new Error("arm: 500 InternalServerError")) : w.applier.lookup(c));
	const attempts = [{ call: callOf("plan_b:broken"), started_at: 0 }, { call: callOf("plan_b:lost"), started_at: 0 }];
	const run = reconcileChanges({ lookup, pending: async () => attempts, record: async (s) => void recorded.push(s), now: w.clock.now });
	await assert.rejects(run(), (e: unknown) => e instanceof AggregateError && /plan_b:broken: arm: 500/.test(e.message));
	assert.deepEqual(recorded.map((s) => [s.call.idempotency_key, s.outcome]), [["plan_b:lost", "withdrawn"]]);
});
