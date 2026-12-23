// infra/audit/ against the operating policy and the job (build plan PR-09c): each container's retention is its policy
// key, the job and the runner can only create blobs, the Activity Log export's container keeps protected append writes,
// the owner's alert matches the marker a break writes, whatever form the log gives the blob's key, and each task runs
// as a scheduled job on its policy cadence.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { storageToken, TASKS } from "./job.ts";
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
	// runAsSuperUser sets and deletes a blob's immutability policy, which the job never does; a legal hold needs only
	// containers/write ("Authorize with Microsoft Entra ID", read on Microsoft Learn 11 December 2026).
	for (const forbidden of ["blobs/write", "blobs/add/action", "immutabilityPolicies", "runAsSuperUser"]) assert.ok(![...keeper.actions, ...keeper.dataActions].some((a) => a.includes(forbidden)), forbidden);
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

// Microsoft.App/jobs at 2026-07-01 ("Microsoft.App jobs" template reference, read on Microsoft Learn 11 December 2026):
// a Schedule trigger's five-field cron runs in UTC, and a busy run of another task skips its turn, so no daily task
// shares a minute with the segments runs.
test("a scheduled Container Apps job runs each task as audit-job, on its policy cadence, with what job.ts reads", async () => {
	const jobs = main.variables.jobs as { task: string; cron: string; timeout: number }[];
	// `restore` runs once, by hand, after a point-in-time restore, so no schedule runs it.
	assert.deepEqual(jobs.map((j) => j.task), TASKS.filter((t) => t !== "restore"));
	const cron = Object.fromEntries(jobs.map((j) => [j.task, j.cron.split(" ")]));
	assert.deepEqual(cron.segments, [`*/${policy.segment_minutes}`, "*", "*", "*", "*"]);
	const every = { verify: policy.verify_interval_hours, reconcile: policy.reconcile_interval_hours, purge: 24, close: 24 };
	for (const [task, hours] of Object.entries(every)) {
		const [minute, hour, ...rest] = cron[task]!;
		assert.deepEqual(rest, ["*", "*", "*"], task);
		assert.ok(Number(minute) % policy.segment_minutes! !== 0, `${task} runs between segments runs`);
		assert.equal(hour, hours === 24 ? String(Number(hour)) : `*/${hours}`, task);
	}
	for (const j of jobs) assert.ok(j.timeout > 0 && j.timeout <= (j.task === "segments" ? policy.segment_minutes! * 60 : 86400), j.task);
	const [job, ...more] = of("Microsoft.App/jobs") as (Resource & { apiVersion: string; copy: { count: string }; identity: { type: string; userAssignedIdentities: Record<string, object> } })[];
	assert.equal(more.length, 0, "one copy loop over the tasks");
	assert.equal(job!.apiVersion, "2026-07-01");
	assert.equal(job!.copy.count, "[length(variables('jobs'))]");
	assert.deepEqual(job!.identity, { type: "UserAssigned", userAssignedIdentities: { "[resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', variables('identity'))]": {} } });
	const p = job!.properties as {
		environmentId: string;
		configuration: { triggerType: string; replicaTimeout: string; replicaRetryLimit: number; scheduleTriggerConfig: { cronExpression: string }; secrets: { name: string; value: string }[] };
		template: { containers: { image: string; command: string[]; args: string[]; env: { name: string; value?: string; secretRef?: string }[] }[] };
	};
	assert.equal(p.environmentId, "[parameters('environmentId')]");
	assert.equal(p.configuration.triggerType, "Schedule");
	assert.equal(p.configuration.scheduleTriggerConfig.cronExpression, "[variables('jobs')[copyIndex()].cron]");
	assert.equal(p.configuration.replicaTimeout, "[variables('jobs')[copyIndex()].timeout]");
	assert.ok(p.configuration.replicaRetryLimit >= 1, "Learn: at least one retry, for platform maintenance");
	const [c] = p.template.containers;
	assert.equal(c!.image, "[parameters('jobImage')]");
	assert.deepEqual([...c!.command, ...c!.args], ["node", "packages/audit/job.ts", "[variables('jobs')[copyIndex()].task]"]);
	// Every variable job.ts reads, except the two Container Apps sets for the identity endpoint, comes from the template.
	const reads = new Set([...readFileSync(new URL("./job.ts", import.meta.url), "utf8").matchAll(/env\.([A-Z_]+)/g)].map((m) => m[1]!));
	for (const platform of ["IDENTITY_ENDPOINT", "IDENTITY_HEADER"]) reads.delete(platform);
	// Read only outside production: the file store and the rehearsal's clock.
	for (const development of ["AUDIT_STORE_DIR", "OFFICE_CLOCK_FILE"]) reads.delete(development);
	assert.deepEqual(c!.env.map((e) => e.name).sort(), [...reads].sort());
	const env = Object.fromEntries(c!.env.map((e) => [e.name, e]));
	assert.deepEqual(env.DATABASE_URL, { name: "DATABASE_URL", secretRef: "database-url" });
	assert.deepEqual(p.configuration.secrets, [{ name: "database-url", value: "[parameters('databaseUrl')]" }]);
	assert.equal((main.parameters.databaseUrl as { type?: string }).type, "securestring");
	assert.equal(env.AZURE_CLIENT_ID!.value, "[reference(resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', variables('identity')), '2023-01-31').clientId]");
	assert.equal(env.AUDIT_ENTITY!.value, "[parameters('auditEntity')]");
	// L25: the deployed job runs as production, so job.ts never takes a development store or clock.
	assert.equal(env.OFFICE_ENV!.value, "production");
	assert.equal(env.AUDIT_ACCOUNT_URL!.value, "[format('https://{0}.blob.core.windows.net', variables('audit'))]");
	assert.equal(env.TRANSCRIPTS_ACCOUNT_URL!.value, "[format('https://{0}.blob.core.windows.net', variables('transcripts'))]");
});

// The ARM template functions the jobs' registries expression uses, evaluated so the test runs it for each value of
// registryServer. A resource id evaluates to its call's text, so two ids compare equal when they name the same resource.
function arm(expr: string, params: Record<string, unknown>): unknown {
	const s = expr.slice(1, -1);
	let i = 0;
	const fns: Record<string, (...a: unknown[]) => unknown> = {
		if: (c, a, b) => (c ? a : b),
		empty: (v) => (v as string | unknown[]).length === 0,
		parameters: (n) => params[n as string],
		variables: (n) => main.variables[n as string],
		createArray: (...a) => a,
		createObject: (...a) => Object.fromEntries(a.flatMap((_, k) => (k % 2 ? [] : [[a[k], a[k + 1]]]))),
		resourceId: (...a) => `resourceId(${a.join(", ")})`,
	};
	const value = (): unknown => {
		while (s[i] === " ") i++;
		if (s[i] === "'") {
			const end = s.indexOf("'", i + 1);
			const v = s.slice(i + 1, end);
			i = end + 1;
			return v;
		}
		const name = /^[A-Za-z]+/.exec(s.slice(i))![0];
		i += name.length + 1;
		const args: unknown[] = [];
		while (s[i] !== ")") {
			args.push(value());
			while (s[i] === " " || s[i] === ",") i++;
		}
		i++;
		return fns[name]!(...args);
	};
	return value();
}

// "Microsoft.App jobs" 2026-07-01, RegistryCredentials, and "Azure Container Apps image pull with managed identity" (read
// on Microsoft Learn 11 December 2026): a registry entry's `identity` is the user-assigned identity's resource id, which
// needs the right to read that repository.
test("the jobs pull jobImage with audit-job's identity from the registry registryServer names, and set no registry by default", () => {
	assert.equal(main.parameters.registryServer!.defaultValue, "");
	const [job] = of("Microsoft.App/jobs") as (Resource & { identity: { userAssignedIdentities: Record<string, object> } })[];
	const registries = (job!.properties.configuration as { registries: string }).registries;
	assert.deepEqual(arm(registries, { registryServer: "" }), []);
	const identity = arm(Object.keys(job!.identity.userAssignedIdentities)[0]!, {});
	assert.deepEqual(arm(registries, { registryServer: "office.azurecr.io" }), [{ server: "office.azurecr.io", identity }]);
});

// "Managed identities in Azure Container Apps" (read on Microsoft Learn 11 December 2026): with no client_id the token
// service asks for a system-assigned identity, and the job has only audit-job.
test("the job asks the identity endpoint for audit-job's token by the client id the template gives it", async () => {
	const asked: string[] = [];
	const token = await storageToken({ IDENTITY_ENDPOINT: "http://identity.test/msi/token", IDENTITY_HEADER: "h", AZURE_CLIENT_ID: "client-1" }, async (url) => {
		asked.push(String(url));
		return new Response(JSON.stringify({ access_token: "t" }));
	});
	assert.equal(token, "t");
	assert.equal(new URL(asked[0]!).searchParams.get("client_id"), "client-1");
	await assert.rejects(storageToken({ IDENTITY_ENDPOINT: "http://identity.test/msi/token", IDENTITY_HEADER: "h" }, async () => new Response("{}")), /AZURE_CLIENT_ID/);
});

test("a token request the identity endpoint never answers ends at its timeout", async () => {
	// The request settles when its signal aborts, and holds the event loop open as its socket would, since the signal's own
	// timer does not. A request with no timeout fails the test after 5 s instead of hanging it.
	const stalled = (_url: unknown, init?: RequestInit) =>
		new Promise<Response>((_, reject) => {
			const socket = setTimeout(() => reject(new Error("the request was never aborted")), 5_000);
			init?.signal?.addEventListener("abort", () => {
				clearTimeout(socket);
				reject(init.signal!.reason);
			});
		});
	await assert.rejects(storageToken({ IDENTITY_ENDPOINT: "http://identity.test/msi/token", IDENTITY_HEADER: "h", AZURE_CLIENT_ID: "client-1" }, stalled as typeof fetch, 50), (e) => (e as Error).name === "TimeoutError");
});
