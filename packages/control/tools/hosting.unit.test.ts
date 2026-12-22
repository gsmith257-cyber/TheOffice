// The `hosting` view's fixed parts (L153): the prices the standard stack's plans use, and the refusal of a half-set place.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { launchPlan, PILOT_PITCH } from "../../../rehearsal/agents/launch.ts";
import { hostingRefusals } from "./hosting.ts";

const read = (path: string) => JSON.parse(readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8"));

test("L153: the example plan, the company's GitLab plan and the pilot's launch plan cost what the price list says", () => {
	const prices = new Map<string, { plan_cents_a_month: number; min_term_months: number }>(read("spec/provisioning/prices.json").items.map((i: { type: string }) => [i.type.split("/")[1]!.toLowerCase(), i]));
	const steps = (plan: { steps: { id: string; monthly_cents: number; min_term_months: number }[] }) => new Map(plan.steps.map((s) => [s.id, s]));
	const example = steps(read("spec/provisioning/example.json"));
	const pilot = steps(launchPlan({ business: "biz", app: "pilot-web", pitch: { ...PILOT_PITCH, packets: {} } }));
	for (const [of, step] of [[example.get("app"), "containerapps"], [example.get("runner"), "jobs"], [example.get("domain"), "domains"], [example.get("dns"), "dnszones"], [pilot.get("app"), "containerapps"], [pilot.get("runner"), "jobs"], [pilot.get("domain"), "domains"], [steps(read("spec/provisioning/company-gitlab.json")).get("gitlab"), "virtualmachines"]] as const) {
		const price = prices.get(step) ?? assert.fail(`no price for ${step}`);
		assert.deepEqual([of?.monthly_cents, of?.min_term_months], [price.plan_cents_a_month, price.min_term_months], step);
	}
});

test("L153: control starts with both halves of a place or neither", () => {
	const sub = "00000000-0000-4000-8000-000000000001";
	const vm = `/subscriptions/${sub}/resourceGroups/rg-gitlab/providers/Microsoft.Compute/virtualMachines/vm-gitlab`;
	assert.deepEqual(hostingRefusals({}), []);
	assert.deepEqual(hostingRefusals({ VENTURE_APPS: `${sub}/rg-ventures`, VENTURE_LOCATION: "westus3", GITLAB_VM: vm, GITLAB_LOCATION: "eastus" }), []);
	for (const h of [{ VENTURE_APPS: `${sub}/rg-ventures` }, { VENTURE_LOCATION: "westus3" }, { VENTURE_APPS: "rg-ventures", VENTURE_LOCATION: "westus3" }, { VENTURE_APPS: `${sub}/rg-ventures`, VENTURE_LOCATION: "West US 3" }]) assert.deepEqual(hostingRefusals(h), ["venture_apps_invalid"], JSON.stringify(h));
	for (const h of [{ GITLAB_VM: vm }, { GITLAB_LOCATION: "eastus" }, { GITLAB_VM: "vm-gitlab", GITLAB_LOCATION: "eastus" }]) assert.deepEqual(hostingRefusals(h), ["gitlab_vm_invalid"], JSON.stringify(h));
});
