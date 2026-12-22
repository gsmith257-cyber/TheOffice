// The internal GitLab's template (infra/gitlab/main.json) against the self-hosted rules
// (docs/spec/18-venture-infrastructure.md#self-hosted-internal-tools) and the runner rules (G-77): no public address,
// callers admitted by subnet, runners with no route to the control plane and no identity their code can use, and the
// plan's size.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Rule = { name: string; properties: Record<string, unknown> };
type Resource = { type: string; name: string; condition?: string; identity?: unknown; properties: Record<string, any> };
const read = (path: string) => JSON.parse(readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8"));
const template = read("infra/gitlab/main.json") as { resources: Resource[]; variables: Record<string, string> };
const plan = read("spec/provisioning/company-gitlab.json") as { steps: { id: string; title: string; self_hosted?: { idle_stop_minutes: number } }[] };
const of = (type: string) => template.resources.filter((r) => r.type === type);
const nsg = (name: string) => of("Microsoft.Network/networkSecurityGroups").find((r) => r.name === name)!.properties.securityRules as Rule[];
const allowedIn = (rules: Rule[]) => rules.filter((r) => r.properties.direction === "Inbound" && r.properties.access === "Allow");
const lastIn = (rules: Rule[]) => rules.filter((r) => r.properties.direction === "Inbound").sort((x, y) => (y.properties.priority as number) - (x.properties.priority as number))[0]!;

test("GitLab has no public address: the NIC has none, and the one public IP exists only for upgrade egress", () => {
	for (const nic of of("Microsoft.Network/networkInterfaces")) for (const c of nic.properties.ipConfigurations) assert.equal(c.properties.publicIPAddress, undefined, nic.name);
	assert.deepEqual(of("Microsoft.Network/publicIPAddresses").map((r) => r.condition), ["[parameters('upgradeEgress')]"]);
	const tools = of("Microsoft.Network/virtualNetworks")[0]!.properties.subnets.find((s: { name: string }) => s.name === "[variables('tools')]");
	assert.equal(tools.properties.defaultOutboundAccess, false, "the tools subnet has no implicit route out");
	assert.equal(of("Microsoft.Network/privateDnsZones")[0]!.name, "[variables('zone')]");
	assert.equal(template.variables.zone, "office.internal");
});

test("only the runner and sandbox subnets and the executor reach GitLab, and only the owner's Bastion range reaches SSH", () => {
	const rules = nsg("nsg-tools");
	assert.deepEqual(
		allowedIn(rules).map((r) => [r.properties.destinationPortRange, r.properties.sourceAddressPrefixes ?? r.properties.sourceAddressPrefix]),
		[
			["443", ["[variables('runnersPrefix')]", "[variables('sandboxesPrefix')]", "[parameters('executorAddressPrefix')]"]],
			["22", "[parameters('bastionAddressPrefix')]"],
		],
	);
	assert.deepEqual([lastIn(rules).properties.access, lastIn(rules).properties.sourceAddressPrefix], ["Deny", "*"], "everything else is denied");
});

// The rules out of a group, in the order Azure weighs them.
const out = (name: string) => nsg(name).filter((r) => r.properties.direction === "Outbound").sort((x, y) => (x.properties.priority as number) - (y.properties.priority as number));
const denies = (rules: Rule[], to: string, before: string) => {
	const at = rules.findIndex((r) => r.properties.destinationAddressPrefix === to && r.properties.access === "Deny" && r.properties.destinationPortRange === "*");
	assert.ok(at >= 0 && at < rules.findIndex((r) => r.name === before), `${to} is denied before ${before} allows the internet`);
};

test("runners and sandboxes have no route to the control plane, runners admit only their own environment, and no runner job's code has an identity (G-77, L142)", () => {
	const runners = "[variables('runnersPrefix')]";
	// What Container Apps needs of a workload profile environment's own subnet, and nothing from any other machine.
	assert.deepEqual(
		allowedIn(nsg("nsg-workers")).map((r) => [r.properties.sourceAddressPrefix, r.properties.destinationAddressPrefix, r.properties.destinationPortRange]),
		[["AzureLoadBalancer", runners, "30000-32767"], [runners, runners, "*"]],
	);
	assert.deepEqual([lastIn(nsg("nsg-workers")).properties.access, lastIn(nsg("nsg-workers")).properties.sourceAddressPrefix], ["Deny", "*"]);
	assert.deepEqual(
		out("nsg-workers").filter((r) => r.properties.access === "Allow").map((r) => [r.properties.destinationAddressPrefix, r.properties.destinationPortRange]),
		[["[variables('gitlabIp')]", "443"], [runners, "*"], ["Internet", "443"]],
	);
	for (const [group, internet] of [["nsg-workers", "registries-out"], ["nsg-sandboxes", "https-out"]] as const) for (const to of ["[parameters('executorAddressPrefix')]", "VirtualNetwork"]) denies(out(group), to, internet);
	const jobs = of("Microsoft.App/jobs");
	assert.equal(jobs.length, 1, "one copy loop, one job per venture");
	const job = jobs[0]!;
	assert.deepEqual(job.properties.configuration.identitySettings, [{ identity: "[parameters('ciIdentityId')]", lifecycle: "None" }]);
	assert.equal(job.properties.configuration.triggerType, "Manual");
	assert.deepEqual([job.properties.configuration.manualTriggerConfig.parallelism, job.properties.configuration.replicaRetryLimit], [1, 0]);
	assert.deepEqual(job.properties.configuration.registries, [{ server: "[first(split(parameters('ciImage'), '/'))]", identity: "[parameters('ciIdentityId')]" }], "the platform pulls the image, and the job holds no registry credential");
	assert.ok(job.properties.template.containers[0].args.includes("run-single"), "one CI job, then exit");
	for (const e of of("Microsoft.App/managedEnvironments")) assert.equal(e.properties.vnetConfiguration.internal, true, e.name);
	assert.equal(of("Microsoft.App/managedEnvironments").length, 2);
});

test("the sandbox host admits only the control plane's range, runs in its own subnet with no identity its code can use, and matches the host's own settings (L139)", () => {
	const sandbox = "[variables('sandboxesPrefix')]";
	assert.deepEqual(
		allowedIn(nsg("nsg-sandboxes")).map((r) => [r.properties.sourceAddressPrefix, r.properties.destinationAddressPrefix, r.properties.destinationPortRanges ?? r.properties.destinationPortRange]),
		[
			["[parameters('executorAddressPrefix')]", sandbox, ["443", "31443"]],
			["AzureLoadBalancer", sandbox, "30000-32767"],
			[sandbox, sandbox, "*"],
		],
	);
	assert.deepEqual([lastIn(nsg("nsg-sandboxes")).properties.access, lastIn(nsg("nsg-sandboxes")).properties.sourceAddressPrefix], ["Deny", "*"]);
	assert.deepEqual(
		out("nsg-sandboxes").filter((r) => r.properties.access === "Allow").map((r) => [r.properties.destinationAddressPrefix, r.properties.destinationPortRange]),
		[["[variables('gitlabIp')]", "443"], [sandbox, "*"], ["Internet", "443"], ["Storage", "445"]],
	);
	const subnet = of("Microsoft.Network/virtualNetworks")[0]!.properties.subnets.find((s: { name: string }) => s.name === "[variables('sandboxes')]").properties;
	assert.match(subnet.networkSecurityGroup.id, /'nsg-sandboxes'/);
	assert.equal(subnet.delegations[0].properties.serviceName, "Microsoft.App/environments");
	const app = of("Microsoft.App/containerApps")[0]!;
	const { configuration, template: run } = app.properties;
	// The platform pulls the image and reads the key with the one identity, which no container gets.
	assert.deepEqual(configuration.identitySettings, [{ identity: "[parameters('sandboxIdentityId')]", lifecycle: "None" }]);
	assert.deepEqual(Object.keys((app.identity as { userAssignedIdentities: object }).userAssignedIdentities), ["[parameters('sandboxIdentityId')]"]);
	assert.equal(configuration.secrets.find((s: { name: string }) => s.name === "sandbox-key").value, undefined, "the key stays in Key Vault");
	assert.deepEqual([run.scale.maxReplicas, run.containers.length], [1, 1], "one host, one session at a time");
	assert.deepEqual(run.volumes.map((v: { storageType: string }) => v.storageType), ["Secret", "AzureFile"], "no volume that outlives a session but the plan accounts'");
	const [c] = run.containers;
	assert.deepEqual([...c.command, ...c.args], ["node", "packages/runner/sandbox/host.ts"]);
	const host = readFileSync(new URL("../../runner/sandbox/host.ts", import.meta.url), "utf8");
	const reads = [...host.matchAll(/need\("([A-Z_]+)"\)|e\.([A-Z_]+) \?/g)].map((m) => m[1] ?? m[2]!);
	assert.deepEqual(c.env.map((x: { name: string }) => x.name).sort(), reads.sort(), "the app sets each variable the host reads, and nothing else");
	assert.equal(c.env.find((x: { name: string }) => x.name === "PORT").value, String(configuration.ingress.targetPort));
	const mounted = run.volumes[0].secrets.map((s: { path: string }) => `${c.volumeMounts[0].mountPath}/${s.path}`);
	assert.deepEqual(["SANDBOX_KEY", "GITLAB_CA"].map((n) => c.env.find((x: { name: string }) => x.name === n).value), mounted);
});

test("the VM is the plan's size, logs in by SSH key only, and GitLab offers private projects only", () => {
	const vm = of("Microsoft.Compute/virtualMachines")[0]!.properties;
	const step = plan.steps.find((s) => s.id === "gitlab")!;
	assert.equal(vm.hardwareProfile.vmSize, "Standard_D2as_v5");
	assert.match(step.title, /D2as_v5 VM with a 128 GB premium SSD/);
	assert.deepEqual([vm.storageProfile.osDisk.diskSizeGB, vm.storageProfile.osDisk.managedDisk.storageAccountType], [128, "Premium_LRS"]);
	assert.equal(vm.osProfile.linuxConfiguration.disablePasswordAuthentication, true);
	assert.match(template.variables.cloudInit!, /restricted_visibility_levels: \[Gitlab::VisibilityLevel::PUBLIC, Gitlab::VisibilityLevel::INTERNAL\]/);
	assert.match(template.variables.cloudInit!, /gitlab-ce=\{2\}/, "the package is pinned to the gitlabVersion parameter");
	const account = of("Microsoft.Storage/storageAccounts")[0]!.properties;
	assert.deepEqual([account.allowSharedKeyAccess, account.allowBlobPublicAccess, account.networkAcls.defaultAction], [false, false, "Deny"]);
});
