// The executor's Azure applier (build plan PR-12h) on a fake Resource Manager: no test calls Azure. It runs control's
// check right before the deployment's PUT, deploys the change's template, and records each deployment's end.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ApplyCall, Recheck, Refused } from "../../core/infra/grant.ts";
import type { ResourceId } from "../../core/infra/plan.ts";
import { virtualClock } from "../fake.ts";
import { templateSha } from "../../core/infra/plan.ts";
import { azureApplier, type Deployed, deployment, deploymentName } from "./applier.ts";
import { FakeAzure } from "./fake.ts";
import { DEPLOYMENTS, direct } from "./send.ts";

const TOKEN = "arm-token";
const GROUP = "/subscriptions/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/resourceGroups/rg-office-tools";
const template = { $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#", parameters: { vmSize: { type: "string" } }, resources: [] };
const ref = { item: "lib_01MA6A0000000000000000000A", version: "1.0.0", sha256: templateSha(template), variables: { vmSize: "Standard_B2ms" } };
const call: ApplyCall = { resource: `${GROUP}/providers/Microsoft.Compute/virtualMachines/vm-gitlab` as ResourceId, change: "create", size: "Standard_B2ms", region: "eastus2", idempotency_key: "plan_1:vm-gitlab:create", template: { ...ref, body: template } };

function world() {
	const clock = virtualClock("2026-12-11T00:00:00.000Z");
	const azure = new FakeAzure(clock, TOKEN);
	const recorded: Deployed[] = [];
	const applier = azureApplier({ send: direct(DEPLOYMENTS, azure, { credential: () => TOKEN, stopped: () => false }), clock, record: async (d) => void recorded.push(d) });
	const puts = () => azure.received.filter((r) => r.method === "PUT");
	return { clock, azure, recorded, applier, puts };
}
const pass: Recheck = async () => null;

test("PR-12h: a change control's check lets go is deployed once as the plan's template, and its end is recorded", async () => {
	const w = world();
	let before = -1;
	const applied = await w.applier.apply(call, async () => ((before = w.azure.received.length), null));
	assert.equal(before, 0, "the check runs before any call");
	const id = `${GROUP}/providers/Microsoft.Resources/deployments/${deploymentName(call.idempotency_key)}`;
	assert.deepEqual(applied, { receipt: id.replace("resourceGroups", "resourcegroups"), outcome: "succeeded" });
	assert.equal(w.puts().length, 1);
	assert.deepEqual(w.puts()[0]!.query, { "api-version": "2024-03-01" });
	assert.deepEqual(w.puts()[0]!.body, { properties: { mode: "Incremental", template, parameters: { vmSize: { value: "Standard_B2ms" } } } });
	assert.deepEqual(
		w.recorded.map((d) => [d.idempotency_key, d.name, d.state]),
		[[call.idempotency_key, deploymentName(call.idempotency_key), "Succeeded"]],
	);
});

test("PR-12h: a hold, a stop or a failed treasury recheck that control's check finds at the call stops the deployment before any request", async () => {
	for (const refused of [{ reason: "blocked", blockers: [] }, { reason: "recheck_failed", recheck: "open_suspense" }, { reason: "no_delegation" }] as Refused[]) {
		const w = world();
		assert.deepEqual(await w.applier.apply(call, async () => refused), { outcome: "refused", refused });
		assert.deepEqual([w.azure.received.length, w.recorded.length], [0, 0], refused.reason);
	}
});

test("PR-12h: a failed deployment fails the change, and a change with no template fails with no call", async () => {
	const w = world();
	w.azure.failDeployments = true;
	assert.equal((await w.applier.apply(call, pass)).outcome, "failed");
	assert.deepEqual(w.recorded.map((d) => d.state), ["Failed"]);
	const none = world();
	let checked = false;
	assert.equal((await none.applier.apply({ ...call, template: null }, async () => ((checked = true), null))).outcome, "failed");
	assert.deepEqual([none.azure.received.length, checked], [0, false]);
});

test("L48: the executor deploys only a template that hashes to the plan's SHA-256, with exactly its parameters", async () => {
	const changed = { ...template, resources: [{ type: "Microsoft.App/containerApps", name: "x" }] };
	for (const [why, t] of [
		["a template that is not the plan's", { ...ref, body: changed }],
		["a SHA-256 that is not the template's", { ...ref, sha256: templateSha(changed), body: template }],
		["a parameter the template lacks", { ...ref, variables: { vmSize: "Standard_B2ms", image: "x" }, body: template }],
		["a parameter left out", { ...ref, variables: {}, body: template }],
	] as const) {
		const w = world();
		const applied = await w.applier.apply({ ...call, template: t }, pass);
		assert.equal(applied.outcome, "failed", why);
		assert.equal(w.azure.received.length, 0, why);
	}
	assert.deepEqual(deployment(call), { template, parameters: { vmSize: { value: "Standard_B2ms" } } });
});

test("PR-12h: a deployment that outlasts apply's patience stays in flight, and reconciliation's lookup tells running from ended and from never landed", async () => {
	const w = world();
	w.azure.deployMs = 2 * 60 * 60_000;
	await assert.rejects(w.applier.apply(call, pass), /still Running/);
	assert.equal(await w.applier.lookup(call), "running");
	w.clock.advance(2 * 60 * 60_000);
	const ended = await w.applier.lookup(call);
	assert.equal(typeof ended === "object" && ended.outcome, "succeeded");
	assert.deepEqual([w.puts().length, w.recorded.map((d) => d.state)], [1, ["Succeeded"]]);
	assert.equal(await world().applier.lookup(call), "not_found", "no deployment of that name: the call never landed");
});

test("PR-12h: the applier runs control's check at its own clock's time of the call", async () => {
	const w = world();
	const seen: (string | undefined)[] = [];
	w.clock.advance(5 * 60_000);
	const t = w.clock.now();
	await w.applier.apply(call, async (at) => {
		seen.push(at);
		return null;
	});
	assert.deepEqual(seen, [new Date(t).toISOString()]);
});
