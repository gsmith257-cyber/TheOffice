// infra/audit/ against the operating policy and the job (build plan PR-09c): each container's retention is its policy
// key, the job and the runner can only create blobs, the Activity Log export's container keeps protected append writes,
// and the owner's alert matches the marker a break writes, whatever form the log gives the blob's key.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BREAKS, breakName } from "./trail.ts";

type Resource = { type: string; name: string; properties: Record<string, unknown>; copy?: unknown };
const read = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const main = read("../../infra/audit/main.json") as { parameters: Record<string, { defaultValue?: unknown }>; variables: Record<string, unknown>; resources: Resource[] };
const policy = read("../../spec/policy/operating.launch.json").audit as Record<string, number>;
const of = (type: string) => main.resources.filter((r) => r.type === type);
const roleNamed = (name: string) => of("Microsoft.Authorization/roleDefinitions").find((r) => r.properties.roleName === name)!.properties.permissions as { actions: string[]; dataActions: string[] }[];

test("each container's retention defaults to its policy key", () => {
	assert.equal(main.parameters.accountingRetentionDays!.defaultValue, policy.accounting_retention_days);
	assert.equal(main.parameters.generalRetentionDays!.defaultValue, policy.general_retention_days);
	assert.equal(main.parameters.transcriptRetentionDays!.defaultValue, policy.transcript_retention_days);
	const trail = main.variables.trail as { name: string; days: string; appends: boolean }[];
	assert.deepEqual(
		trail.map((c) => [c.name, c.days, c.appends]),
		[
			["accounting", "[parameters('accountingRetentionDays')]", false],
			["general", "[parameters('generalRetentionDays')]", false],
			["insights-activity-logs", "[parameters('generalRetentionDays')]", true],
		],
		"the export appends to its hourly blobs, so only its container allows protected append writes",
	);
	const transcripts = of("Microsoft.Storage/storageAccounts").find((r) => (r.properties.immutableStorageWithVersioning as { enabled?: boolean } | undefined)?.enabled);
	assert.ok(transcripts, "the transcripts account has version-level immutability");
	assert.equal((transcripts.properties.immutableStorageWithVersioning as { immutabilityPolicy: { immutabilityPeriodSinceCreationInDays: string } }).immutabilityPolicy.immutabilityPeriodSinceCreationInDays, "[parameters('transcriptRetentionDays')]");
	for (const a of of("Microsoft.Storage/storageAccounts")) assert.equal(a.properties.allowSharedKeyAccess, false, `${a.name}: only Entra identities write`);
});

test("the job and the runner can only create blobs, and the keeper cannot write one", () => {
	assert.deepEqual(roleNamed("TheOffice audit create-only"), [
		{ actions: [], notActions: [], dataActions: ["Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read", "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action"], notDataActions: [] },
	]);
	const keeper = roleNamed("TheOffice audit transcript keeper")[0]!;
	for (const forbidden of ["blobs/write", "blobs/add/action", "immutabilityPolicies"]) assert.ok(![...keeper.actions, ...keeper.dataActions].some((a) => a.includes(forbidden)), forbidden);
	const writeScopes = of("Microsoft.Authorization/roleAssignments").map((r) => r.properties.roleDefinitionId as string);
	assert.ok(!writeScopes.some((id) => /ba92f5b4|b7e6dc6d|17d1049b/.test(id)), "no built-in contributor or owner data role is assigned");
});

test("the owner's alert fires on the marker a break writes, in every key form the logs show", () => {
	const query = main.variables.query as string;
	assert.match(query, /OperationName == "PutBlob" and StatusText == "Success"/);
	assert.match(query, /where container in \("accounting", "general"\) and blob startswith "breaks\/"/);
	assert.equal(BREAKS, "breaks/");
	const blob = breakName("general", { seq: 42, reason: "segment_mismatch" });
	// The query's own trim and parse, applied to the forms deadman.unit.test.ts found in Learn's references.
	for (const key of [`"audit1/general/${blob}"`, `/audit1/general/${blob}`, `audit1/general/${blob}`]) {
		const k = key.replace(/^["/]+|["/]+$/g, "");
		const [, container, ...rest] = k.split("/");
		assert.ok(["accounting", "general"].includes(container!) && rest.join("/").startsWith(BREAKS), key);
	}
	const rule = of("Microsoft.Insights/scheduledQueryRules")[0]!;
	assert.deepEqual((rule.properties.actions as { actionGroups: string[] }).actionGroups, ["[resourceId('Microsoft.Insights/actionGroups', 'audit-owner')]"], "the job's own action group, not control's");
});

// The export is a subscription-scope nested deployment inside main.json, since G-26's brain lint reads only
// infra/<dir>/main.json and refuses any other template file under infra/.
test("the Activity Log export targets the audit account, at the subscription, after the containers' policies", () => {
	const [d] = of("Microsoft.Resources/deployments") as (Resource & { subscriptionId?: string; dependsOn?: string[] })[];
	assert.equal(d!.subscriptionId, "[subscription().subscriptionId]");
	assert.deepEqual(d!.dependsOn, ["trailPolicies"]);
	const p = d!.properties as { parameters: { auditAccountId: { value: string } }; template: { $schema: string; resources: Resource[] } };
	assert.match(p.template.$schema, /subscriptionDeploymentTemplate/);
	assert.equal(p.parameters.auditAccountId.value, "[resourceId('Microsoft.Storage/storageAccounts', variables('audit'))]");
	assert.equal(p.template.resources.length, 1);
	assert.equal(p.template.resources[0]!.properties.storageAccountId, "[parameters('auditAccountId')]");
});
