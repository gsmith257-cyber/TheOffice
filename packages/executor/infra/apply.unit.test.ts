// The executor's end of control's apply driver (L45, L48) on a fake Resource Manager: no test calls Azure. /infra/apply
// runs one resource's change with nothing called before its PUT and refuses under an owner stop, and /infra/reconcile
// finds a change whose answer was lost by its deployment's name. The fake's succeeded deployment makes its template's
// container app, which the nightly rehearsal's app step needs (L52).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ApplyCall } from "../../core/infra/grant.ts";
import { type HoldId, newId } from "../../core/ids.ts";
import { type ResourceId, templateSha } from "../../core/infra/plan.ts";
import { FakeContainerApps } from "../deploy/fake.ts";
import { virtualClock } from "../fake.ts";
import { azureApplier, deploymentName } from "./applier.ts";
import { infraPort } from "./apply.ts";
import { FakeAzure } from "./fake.ts";
import { LANDING_MS } from "./reconcile.ts";
import { DEPLOYMENTS, direct } from "./send.ts";

const TOKEN = "arm-token";
const GROUP = "/subscriptions/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/resourcegroups/rg-venture-apps";
const template = { $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#", parameters: { appName: { type: "string" } }, resources: [] };
const call: ApplyCall = {
	resource: `${GROUP}/providers/microsoft.app/containerapps/app-pilot` as ResourceId,
	change: "create",
	size: "consumption",
	region: "eastus2",
	idempotency_key: "change_plan_1:app-pilot:create",
	template: { item: "lib_01MA6A0000000000000000000A", version: "1.0.0", sha256: templateSha(template), variables: { appName: "app-pilot" }, body: template },
};
// What control's port sends: the call as JSON.
const sent = (c: ApplyCall): unknown => JSON.parse(JSON.stringify(c));

function world(stop: HoldId | null = null) {
	const clock = virtualClock("2026-12-11T00:00:00.000Z");
	const azure = new FakeAzure(clock, TOKEN);
	let held = stop;
	const applier = azureApplier({ send: direct(DEPLOYMENTS, azure, { credential: () => TOKEN, stopped: () => false }), clock, record: async () => {} });
	const port = infraPort({ applier, stop: async () => held, now: () => clock.now() });
	return { clock, azure, port, lift: () => (held = null) };
}

test("L45: the executor's /infra/apply deploys one change with no call before its PUT, and refuses it under an owner stop with no call", async () => {
	const hold = newId("hold") as HoldId;
	const w = world(hold);
	assert.deepEqual(await w.port.apply(sent(call)), { outcome: "refused", refused: { reason: "blocked", blockers: [{ blocker: "owner_stop", hold }] } });
	assert.equal(w.azure.received.length, 0, "no call under the stop");
	w.lift();
	assert.equal((await w.port.apply(sent(call))).outcome, "succeeded");
	assert.equal(w.azure.received[0]!.method, "PUT", "the deployment's PUT is the first call");
	assert.deepEqual(w.azure.received[0]!.body, { properties: { mode: "Incremental", template, parameters: { appName: { value: "app-pilot" } } } });
	// A call that names no Azure resource, or whose template is not an object, is refused before any call.
	const before = w.azure.received.length;
	await assert.rejects(w.port.apply({ ...sent(call) as object, resource: "/not/azure" }), /must be an Azure resource id/);
	await assert.rejects(w.port.apply({ ...sent(call) as object, template: "{}" }), /template is not an object/);
	assert.equal(w.azure.received.length, before);
});

test("L45: the executor's /infra/reconcile finds a change whose answer was lost by its deployment's name, and one that never landed is withdrawn past the bound", async () => {
	const w = world();
	assert.equal((await w.port.apply(sent(call))).outcome, "succeeded");
	const other: ApplyCall = { ...call, resource: `${GROUP}/providers/microsoft.app/containerapps/app-other` as ResourceId, idempotency_key: "change_plan_2:app-other:create" };
	const now = w.clock.now();
	const found = await w.port.reconcile([
		{ call: sent({ ...call, template: null }), started_at: now },
		{ call: sent({ ...other, template: null }), started_at: now },
		{ call: sent({ ...other, template: null }), started_at: now - LANDING_MS },
	]);
	assert.deepEqual(
		found.map((r) => [r.call.idempotency_key, r.outcome, "receipt" in r ? r.receipt.endsWith(deploymentName(call.idempotency_key)) : null]),
		[
			[call.idempotency_key, "succeeded", true],
			[other.idempotency_key, "may_land", null],
			[other.idempotency_key, "withdrawn", null],
		],
	);
	assert.equal(w.azure.received.filter((r) => r.method === "PUT").length, 1, "a lookup changes nothing");
});

test("L52: a succeeded app deployment through /infra/apply makes the tagged container app at the fake, once, and a failed one makes none", async () => {
	const app = {
		$schema: template.$schema,
		parameters: { appName: { type: "string" }, image: { type: "string" }, business: { type: "string" } },
		resources: [
			{ type: "Microsoft.App/containerApps", apiVersion: "2024-03-01", name: "[parameters('appName')]", tags: { "office-business": "[parameters('business')]" }, properties: { template: { revisionSuffix: "base", containers: [{ name: "web", image: "[parameters('image')]" }] } } },
			{ type: "Microsoft.Storage/storageAccounts", name: "stpilot" },
		],
	};
	const variables = { appName: "app-pilot", image: "registry.example/pilot:base", business: "biz_pilot" };
	const appCall: ApplyCall = { ...call, template: { ...call.template!, sha256: templateSha(app), variables, body: app } };
	const w = world();
	const apps = new FakeContainerApps(TOKEN, () => w.clock.now());
	let deployed = 0;
	w.azure.onDeployed = (body) => {
		deployed++;
		apps.deploy(body);
	};
	assert.equal((await w.port.apply(sent(appCall))).outcome, "succeeded");
	assert.deepEqual([...apps.apps.keys()], ["app-pilot"], "only the template's container app is made");
	assert.deepEqual(apps.apps.get("app-pilot")!.tags, { "office-business": "biz_pilot" });
	assert.equal(apps.live("app-pilot"), "app-pilot--base");
	assert.equal(apps.apps.get("app-pilot")!.revisions[0]!.image, "registry.example/pilot:base");
	// Another read of the succeeded deployment makes nothing more, and a deployment of an app that exists leaves it as it is.
	await w.port.reconcile([{ call: sent({ ...appCall, template: null }), started_at: w.clock.now() }]);
	assert.equal(deployed, 1, "the deployment made its resources once");
	assert.equal(apps.apps.get("app-pilot")!.revisions.length, 1);
	assert.deepEqual(apps.deploy(w.azure.received[0]!.body), []);
	const failed = world();
	const none = new FakeContainerApps(TOKEN, () => failed.clock.now());
	failed.azure.onDeployed = (body) => void none.deploy(body);
	failed.azure.failDeployments = true;
	assert.equal((await failed.port.apply(sent(appCall))).outcome, "failed");
	assert.equal(none.apps.size, 0);
});
