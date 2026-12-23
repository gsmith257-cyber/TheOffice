// The standard stack's shipped infra templates (L156): each file is the version stack.ts pins, each passes the library's
// own check, and control works out every variable from the resource's id, the venture and the owner's settings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type BusinessId, newId } from "../../core/ids.ts";
import { apiVersionOf, parseResourceId, templateSha } from "../../core/infra/plan.ts";
import { runnerJob } from "../../core/infra/runner-job.ts";
import { checkItem } from "../../core/library/library.ts";
import { filled, registrant, STACK, stackFindings, stackRefusals, type StackSettings } from "./stack.ts";

const SUB = "00000000-0000-4000-8000-000000000001";
const REGISTRANT = {
	...{ nameFirst: "Ada", nameLast: "Owner", organization: "The Office LLC", email: "owner@example.com", phone: "+1.8015550100", address1: "1 Main St", city: "Salt Lake City", state: "UT", postalCode: "84101", country: "US" },
	...{ agreements: { com: ["DNRA", "DNPA"], "co.uk": ["DNRA"] }, agreedAt: "2026-12-20T00:00:00Z", agreedBy: "203.0.113.7" },
};
const SET: Required<StackSettings> = {
	VENTURE_APPS: `${SUB}/rg-ventures`,
	VENTURE_LOCATION: "westus3",
	GITLAB_VM: `/subscriptions/${SUB}/resourceGroups/rg-gitlab/providers/Microsoft.Compute/virtualMachines/vm-gitlab`,
	GITLAB_LOCATION: "eastus",
	KEY_VAULT_URL: "https://kv-office.vault.azure.net/",
	CI_IMAGE: `officeacr.azurecr.io/theoffice/ci@sha256:${"a".repeat(64)}`,
	CI_IDENTITY_ID: `/subscriptions/${SUB}/resourceGroups/rg-office/providers/Microsoft.ManagedIdentity/userAssignedIdentities/ci-pull`,
	DOMAIN_REGISTRANT: JSON.stringify(REGISTRANT),
};
const business = newId("business") as BusinessId;
const VENTURES = `/subscriptions/${SUB}/resourceGroups/rg-ventures/providers`;
const JOB = `/subscriptions/${SUB}/resourceGroups/rg-gitlab/providers/Microsoft.App/jobs/${runnerJob(business)}`;
const IDS: Record<string, [id: string, region: string]> = {
	"venture-app": [`${VENTURES}/Microsoft.App/containerApps/pilot-web`, "westus3"],
	"venture-dns-zone": [`${VENTURES}/Microsoft.Network/dnsZones/pilot-example.com`, "global"],
	"venture-domain": [`${VENTURES}/Microsoft.DomainRegistration/domains/pilot-example.com`, "global"],
	"runner-job": [JOB, "eastus"],
};
const sha = (slug: string) => STACK.find((t) => t.slug === slug)!.sha256;
const body = (slug: string, over: { id?: string; region?: string; business?: unknown; template?: unknown; change?: string } = {}) => ({
	business: over.business === undefined ? business : over.business,
	region: over.region ?? IDS[slug]![1],
	resources: [{ id: over.id ?? IDS[slug]![0], change: over.change ?? "create", size: "s", template: over.template ?? { item: "lib_1", version: "1.0.0", sha256: sha(slug), variables: { identity: "mine", appName: "x" } } }],
});
const variables = (slug: string, set: StackSettings = SET) => {
	const r = filled(body(slug), set);
	return r.ok ? (r.body as { resources: { template: { variables: Record<string, string> } }[] }).resources[0]!.template.variables : assert.fail(r.message);
};
const refused = (x: unknown, set: StackSettings = SET) => {
	const r = filled(x, set);
	return r.ok ? assert.fail("control filled it") : `${r.reason}: ${r.message}`;
};

test("L156: each shipped template is the version it pins, passes the library's check, and makes one resource of the type its id names", () => {
	assert.deepEqual(STACK.map((t) => t.slug).sort(), Object.keys(IDS).sort());
	for (const t of STACK) {
		assert.equal(templateSha(t.template), t.sha256, `${t.slug} changed: give it a new version and its new hash in stack.ts`);
		const names = Object.keys(t.template.parameters as object);
		const item = { id: "", version: t.version, kind: "infra", status: "draft", owner_role: "a", author: "a", license: "company-owned", files: [{ path: `${t.slug}.json`, sha256: t.sha256 }], template: t.template, variables: names, fits: {}, provenance: { task: null, from: [] } };
		assert.deepEqual(checkItem(item as never, []), [], t.slug);
		const id = parseResourceId(IDS[t.slug]![0], "id");
		assert.ok(id.ok && apiVersionOf(t.template, id.value), `${t.slug} makes ${IDS[t.slug]![0]}`);
		assert.equal((t.template.resources as unknown[]).length, 1);
		// Control's values are exactly the template's parameters, and each parameter is used.
		assert.deepEqual(Object.keys(variables(t.slug)).sort(), names.sort(), t.slug);
		for (const n of names) assert.ok(JSON.stringify([t.template.variables, t.template.resources]).includes(`parameters('${n}')`), `${t.slug} uses ${n}`);
	}
});

test("L156: control fills the variables in from the id, the venture and the settings, over any the session gave", () => {
	assert.deepEqual(variables("venture-app"), { appName: "pilot-web", business, location: "westus3" });
	assert.deepEqual(variables("venture-dns-zone"), { domainName: "pilot-example.com", business });
	const { agreements: _, ...contact } = REGISTRANT;
	assert.deepEqual(variables("venture-domain"), { domainName: "pilot-example.com", business, ...contact, agreementKeys: "DNRA,DNPA" });
	assert.deepEqual(variables("runner-job"), { business, location: "eastus", image: SET.CI_IMAGE, identity: SET.CI_IDENTITY_ID, vault: "https://kv-office.vault.azure.net" });
	// Resource Manager's names are case-insensitive, and the plan's parser lowers them.
	const lower = filled(body("runner-job", { id: JOB.toLowerCase() }), SET);
	assert.ok(lower.ok);
	// Another template, and a start or stop with none, are left to the plan's own checks.
	const other = body("venture-app", { template: { item: "lib_2", version: "1.0.0", sha256: "b".repeat(64), variables: { a: "b" } } });
	assert.deepEqual(filled(other, SET), { ok: true, body: other });
	const start = { business, resources: [{ id: IDS["venture-app"]![0], change: "start", size: "s" }] };
	assert.deepEqual(filled(start, SET), { ok: true, body: start });
	for (const x of [null, "plan", { resources: "none" }, { resources: [null, { id: 4, change: "start" }] }]) assert.deepEqual(filled(x, SET), { ok: true, body: x });
});

test("L156: control refuses a plan whose resource no template makes, or that the settings cannot fill, and says why", () => {
	for (const change of ["create", "resize", "remove"]) assert.match(refused({ business, resources: [{ id: IDS["venture-app"]![0], change, size: "s" }] }), /^template_missing: .*pilot-web names no template/, change);
	const wrong = (slug: string, over: Parameters<typeof body>[1]) => refused(body(slug, over));
	assert.match(wrong("venture-app", { business: null }), /^stack_resource_wrong: a venture's app belongs to a venture/);
	// Another group, another type, and a child of the right type.
	for (const id of [IDS["venture-app"]![0].replace("rg-ventures", "rg-office"), IDS["venture-dns-zone"]![0], `${IDS["venture-app"]![0]}/revisions/a`]) assert.match(wrong("venture-app", { id }), /^stack_resource_wrong: the venture-app template makes /, id);
	assert.match(wrong("venture-app", { region: "eastus" }), /^stack_resource_wrong: a venture's app goes in westus3, not eastus/);
	for (const name of ["9pilot", "pilot--web", "pilot-", "p".repeat(33), "pilot.web"]) assert.match(wrong("venture-app", { id: `${VENTURES}/Microsoft.App/containerApps/${name}` }), /is not an app's name/, name);
	// One venture's plan never makes another's runner.
	assert.match(wrong("runner-job", { id: JOB.replace(runnerJob(business), runnerJob(newId("business") as BusinessId)) }), /^stack_resource_wrong: the venture's runner job is job-/);
	for (const slug of ["venture-domain", "venture-dns-zone"]) {
		const at = IDS[slug]![0].slice(0, -"pilot-example.com".length);
		assert.match(wrong(slug, { id: `${at}pilot-example.org` }), /accepted the registrar's agreements for com, co\.uk only/, slug);
		for (const name of ["-pilot.com", "pilot_1.com"]) assert.match(wrong(slug, { id: `${at}${name}` }), /is not a domain name/, name);
		assert.match(wrong(slug, { id: `${at}shop.pilot.com` }), /accepted the registrar's agreements/, "a name under a domain is no domain to register");
		assert.ok(filled(body(slug, { id: `${at}pilot.co.uk` }), SET).ok);
	}
	for (const [slug, name] of [["venture-app", "VENTURE_LOCATION"], ["venture-domain", "DOMAIN_REGISTRANT"], ["runner-job", "CI_IDENTITY_ID"], ["runner-job", "KEY_VAULT_URL"]] as const) {
		const { [name]: _, ...set } = SET;
		assert.match(refused(body(slug), set), new RegExp(`^stack_setting_missing: .*has not set ${name} `), name);
	}
});

test("L156: control starts with no stack setting or a right one, and its log names each template it cannot fill yet", () => {
	assert.deepEqual([stackRefusals({}), stackRefusals(SET)], [[], []]);
	assert.deepEqual(stackRefusals({ CI_IMAGE: "officeacr.azurecr.io/theoffice/ci:latest" }), ["ci_image_invalid"]);
	assert.deepEqual(stackRefusals({ CI_IDENTITY_ID: "ci-pull" }), ["ci_identity_invalid"]);
	assert.deepEqual(stackRefusals({ KEY_VAULT_URL: "http://kv-office.vault.azure.net" }), ["key_vault_url_invalid"]);
	assert.deepEqual(stackRefusals({ DOMAIN_REGISTRANT: "{" }), ["domain_registrant_invalid"]);
	for (const over of [{ phone: "8015550100" }, { country: "USA" }, { email: "owner" }, { city: " " }, { agreements: {} }, { agreements: { dev: ["DNRA"] } }, { agreements: { com: [] } }, { agreements: { com: ["DNRA,DNPA"] } }, { agreedAt: "2026-12-20" }, { agreedBy: "the owner" }])
		assert.equal(registrant(JSON.stringify({ ...REGISTRANT, ...over })), null, JSON.stringify(over));
	assert.deepEqual(stackFindings(SET), []);
	const { DOMAIN_REGISTRANT: _, ...set } = SET;
	assert.deepEqual(stackFindings(set).map((f) => f.split(":")[0]), ["template venture-dns-zone", "template venture-domain"]);
	assert.equal(stackFindings({}).length, 4);
});
