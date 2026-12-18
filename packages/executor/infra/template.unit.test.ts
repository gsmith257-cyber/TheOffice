// The internal GitLab's template (infra/gitlab/main.json) against the self-hosted rules
// (docs/spec/18-venture-infrastructure.md#self-hosted-internal-tools) and the runner rules (G-77): no public address,
// callers admitted by subnet, runners with no route to the control plane and no identity, and the plan's size.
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

test("runners and sandboxes have no route to the control plane, admit nothing, and the runner jobs have no identity (G-77)", () => {
	const rules = nsg("nsg-workers");
	assert.deepEqual(allowedIn(rules), []);
	const out = rules.filter((r) => r.properties.direction === "Outbound");
	const priority = (name: string) => out.find((r) => r.name === name)!.properties.priority as number;
	const control = out.find((r) => r.properties.destinationAddressPrefix === "[parameters('executorAddressPrefix')]")!;
	assert.equal(control.properties.access, "Deny");
	assert.ok(priority(control.name) < priority("registries-out"), "the deny comes before the internet allow");
	const jobs = of("Microsoft.App/jobs");
	assert.equal(jobs.length, 1, "one copy loop, one job per venture");
	const job = jobs[0]!;
	assert.equal(job.identity, undefined);
	assert.equal(job.properties.configuration.triggerType, "Manual");
	assert.deepEqual([job.properties.configuration.manualTriggerConfig.parallelism, job.properties.configuration.replicaRetryLimit], [1, 0]);
	assert.equal(job.properties.configuration.registries, undefined, "no registry identity");
	assert.ok(job.properties.template.containers[0].args.includes("run-single"), "one CI job, then exit");
	assert.equal(of("Microsoft.App/managedEnvironments")[0]!.properties.vnetConfiguration.internal, true);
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
