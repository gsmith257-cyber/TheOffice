// deploy-path/connector-rows (docs/spec/03-domain-model.md#connector-lifecycle): the moves a landed call allows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { check, type ProvisioningPlan } from "../provisioning/plan.ts";
import { accountReaders } from "./account.ts";
import { CONNECTOR_STATES, nextMove } from "./lifecycle.ts";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8"));
// The registry's account readers, and the example's data provider, whose connector the example plan assumes (L82 D1 a).
const limits = { ...read("spec/policy/operating.launch.json").provisioning, account_readers: [...accountReaders(), "data-api"] };

test("a landed call tests a step's connector, and only a provider with no owner bootstrap goes live from it", () => {
	assert.equal(nextMove("azure-containerapps", "approved", false), null);
	assert.equal(nextMove("azure-containerapps", "approved", true), "tested");
	assert.equal(nextMove("azure-containerapps", "tested", true), "live");
	assert.equal(nextMove("stripe", "tested", false), "live");
	assert.equal(nextMove("sendgrid", "approved", true), "tested");
	// The mail connector needs the owner's mailbox scope, so it stays tested.
	assert.equal(nextMove("m365-mail", "approved", true), "tested");
	assert.equal(nextMove("m365-mail", "tested", true), null);
	// A runner makes no call of its own: its step's apply is its test.
	assert.equal(nextMove("gitlab-runner", "approved", false), "tested");
	// Nothing moves a proposed, live or revoked connector, or one no step makes.
	for (const st of CONNECTOR_STATES.filter((x) => !["approved", "tested"].includes(x))) assert.equal(nextMove("stripe", st, true), null, st);
	assert.equal(nextMove("github", "approved", true), null);
});

test("a step names only a connector its kind makes, and the company's own plan names none", () => {
	const example = read("spec/provisioning/example.json") as ProvisioningPlan;
	const codes = (p: ProvisioningPlan) => check(p, limits).map((x) => `${x.step}:${x.code}`);
	const named = (p: ProvisioningPlan, id: string, connector: string) => ({ ...p, steps: p.steps.map((s) => (s.id === id ? { ...s, connector } : s)) });
	assert.deepEqual(codes(named(named(example, "app", "azure-containerapps"), "sending", "sendgrid")), []);
	assert.deepEqual(codes(named(example, "app", "sendgrid")), ["app:connector_not_allowed"]);
	assert.deepEqual(codes(named(example, "checkout", "azure-containerapps")), ["checkout:connector_not_allowed"]);
	assert.deepEqual(codes(named(example, "checkout", "github")), ["checkout:connector_not_allowed"]);
	const gitlab = read("spec/provisioning/company-gitlab.json") as ProvisioningPlan;
	const change = gitlab.steps.find((s) => s.kind === "change_plan")!;
	assert.deepEqual(codes(named(gitlab, change.id, "azure-containerapps")), [`${change.id}:connector_not_allowed`]);
});
