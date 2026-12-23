// The brain's pure rules: the claim file, the scope table, the lifecycle, the pre-commit scan, the README generator, the
// commit trailers, and the infrastructure lint that keeps the brain share out of every process but control and brain.
//   node --test packages/control/brain/brain.unit.test.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { type BusinessId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { messageOf, type Write, writeOf } from "./brain.ts";
import { ACTS, type ClaimFile, isCurrent, KIND_WINDOW_DAYS, mayAuthor, mayRead, mayReadByAuthor, mayVerify, parseClaim, parseClaimPath, parseScope, type Reader, readme, reviewByFits, type Scope, scan, serialize } from "./claim.ts";
import { brainLint, type Resource, templates } from "./lint.ts";
import { httpWorker, managedIdentityToken } from "./worker.ts";

const bizA = newId("business") as BusinessId;
const bizB = newId("business") as BusinessId;
const A = `ventures/${bizA}`;
const T = "2026-12-10T12:00:00.000Z" as Instant;
const j = (...parts: string[]) => parts.join("");
const claim = (over: Partial<ClaimFile> = {}): ClaimFile => ({
	id: newId("memory_claim"),
	title: "Refund requests cluster in the first 48 hours",
	description: "Most refund requests for the digest arrive within two days of the first charge.",
	kind: "other",
	scope: A,
	status: "verified",
	data_class: "business_internal",
	owner: newId("role") as RoleId,
	author: newId("role") as RoleId,
	verifier: newId("role") as RoleId,
	source: newId("event"),
	observed_at: "2026-12-03" as ClaimFile["observed_at"],
	confidence: "medium",
	jurisdiction: null,
	verified_at: "2026-12-04" as ClaimFile["verified_at"],
	review_by: "2027-06-02" as ClaimFile["review_by"],
	supersedes: null,
	body: "Nine of eleven refund requests in the first cohort arrived within 48 hours of the first charge.",
	...over,
});
const reader = (title: RoleTitle, business: BusinessId | null = null): Reader => ({ role: newId("role") as RoleId, title, business });

test("a claim file round-trips, and a file that breaks its format is refused", () => {
	const c = claim();
	assert.deepEqual(parseClaim(serialize(c)), { ok: true, value: c });
	const text = serialize(c);
	const errors = (t: string) => {
		const r = parseClaim(t);
		return r.ok ? [] : r.errors;
	};
	assert.ok(errors(text.replace("kind: other\n", "kind: other\ncited_by: []\n")).includes("unknown key cited_by"));
	assert.ok(errors(text.replace("confidence: medium\n", "")).includes("confidence is missing"));
	assert.ok(errors(text.replace("review_by: 2027-06-02", "review_by: 2027-02-30")).includes("review_by is a YYYY-MM-DD date"));
	assert.ok(errors(text.replace("status: verified", "status: proposed")).includes("a proposed claim's verifier and verified_at do not fit its state"));
	assert.ok(errors(text.replace("scope: ", "scope: library/")).includes("scope names a brain scope"));
	assert.ok(errors(text.replace(/\n\n[\s\S]*$/, "\n\n")).includes("the body is empty"));
});

test("claim paths: a scope's directory, a venture's fixed subdirectories, a kebab-case slug", () => {
	assert.equal(parseClaimPath(`${A}/offer/refund-window.md`)?.dir, `${A}/offer`);
	assert.equal(parseClaimPath("portfolio/refunds-arrive-early.md")?.scope.kind, "portfolio");
	assert.equal(parseClaimPath("departments/finance/close-checklist.md")?.scope.kind, "department");
	for (const bad of [`${A}/README.md`, `${A}/offer/Refund.md`, `${A}/notes/x.md`, "portfolio/offer/x.md", "library/brand/kit.md", "tasks/task_01JF0000000000000000000000/notes.md", "departments/sales/x.md", "ventures/biz_1/x.md", `${A}/../x.md`])
		assert.equal(parseClaimPath(bad), null, bad);
});

test("the scope table: a venture's roles and the CEO read it, another business's GM does not, and portfolio/ is the CEO's, the directors' and the owner's", () => {
	const venture = parseScope(A);
	const portfolio = parseScope("portfolio");
	assert.ok(venture && portfolio);
	assert.equal(mayRead(reader("gm", bizA), venture), true);
	assert.equal(mayRead(reader("worker", bizA), venture), true);
	assert.equal(mayRead(reader("director", bizA), venture), true);
	assert.equal(mayRead(reader("ceo"), venture), true);
	assert.equal(mayRead(reader("gm", bizB), venture), false, "business B's GM");
	assert.equal(mayRead(reader("director", bizB), venture), false, "another business's director");
	assert.equal(mayRead(reader("gm", bizA), portfolio), false);
	assert.deepEqual((["ceo", "director", "owner", "independent_reviewer"] as const).map((t) => mayRead(reader(t), portfolio)), [true, true, true, true]);
	assert.equal(mayAuthor(reader("gm", bizA), venture), true);
	assert.equal(mayAuthor(reader("gm", bizB), venture), false);
	assert.equal(mayVerify(reader("director", bizA), venture), true);
	assert.equal(mayVerify(reader("director", bizB), venture), false, "another business's director");
	assert.equal(mayVerify(reader("gm", bizA), venture), false, "a GM's claims are verified above it");
	assert.equal(mayVerify(reader("independent_reviewer"), portfolio), true);
	assert.equal(mayVerify(reader("ceo"), portfolio), false, "the CEO publishes portfolio/ and never verifies it");
	const finance = parseScope("departments/finance");
	assert.ok(finance);
	assert.deepEqual([mayRead(reader("controller"), finance), mayRead(reader("gm", bizA), finance)], [true, false]);
	// At launch a role has no department, so every department's staff and the CEO read each department (09).
	assert.deepEqual([mayRead(reader("worker"), finance), mayRead(reader("ceo"), finance)], [true, true], "staff and the CEO");
	assert.deepEqual([mayRead(reader("worker", bizA), finance), mayRead(reader("research_lead"), finance)], [false, false], "a venture's worker and another department's lead");
	const research = parseScope("departments/research");
	assert.ok(research);
	assert.deepEqual([mayAuthor(reader("worker"), research), mayAuthor(reader("worker", bizA), research)], [true, false], "department staff hold no business");
	assert.deepEqual([mayVerify(reader("worker"), research), mayVerify(reader("research_lead"), research)], [false, true]);
	// roles/worker: a worker's supervisor is its own business's GM, so a GM's grant holds per claim, by its author.
	const workers = parseScope("roles/worker") as Scope;
	const gmA = reader("gm", bizA);
	assert.deepEqual([mayVerify(gmA, workers, { business: bizA }), mayVerify(gmA, workers, { business: bizB }), mayVerify(gmA, workers)], [true, false, false]);
	assert.deepEqual([mayRead(gmA, workers, { business: bizA }), mayRead(gmA, workers, { business: bizB }), mayRead(gmA, workers)], [true, false, false]);
	assert.deepEqual([mayReadByAuthor(gmA, workers), mayReadByAuthor(reader("gm"), workers), mayReadByAuthor(reader("director", bizA), workers)], [true, false, false]);
	assert.deepEqual([mayRead(reader("qa", bizB), workers), mayAuthor(reader("qa", bizB), workers), mayVerify(reader("qa", bizB), workers, { business: bizB })], [true, true, false], "QA is a hired worker");
	assert.deepEqual([mayRead(reader("worker", bizB), workers), mayAuthor(reader("worker", bizB), workers)], [true, true], "members of the role read and write it");
});

test("current retrieval matches the worker's prefilter on every shared case", () => {
	const cases = JSON.parse(readFileSync(new URL("../../brain/current.vectors.json", import.meta.url), "utf8")).cases as { status: ClaimFile["status"]; review_by: string; at: Instant; current: boolean }[];
	for (const c of cases) assert.equal(isCurrent(claim({ status: c.status, review_by: c.review_by as ClaimFile["review_by"] }), c.at), c.current, JSON.stringify(c));
});

test("the lifecycle is 03's table, and review windows follow the claim's kind", () => {
	assert.deepEqual(
		Object.entries(ACTS).map(([act, r]) => `${r.from.join("|")} -${act}-> ${r.to}`),
		["proposed -verify-> verified", "proposed -reject-> rejected", "verified -contest-> contested", "verified -expire-> expired", "contested|expired -revalidate-> verified", "contested|expired -supersede-> superseded", "verified|contested|expired -withdraw-> withdrawn"],
	);
	const from = "2026-12-10" as ClaimFile["review_by"];
	assert.equal(reviewByFits({ kind: "price", review_by: "2027-01-09" as ClaimFile["review_by"] }, from), true);
	assert.equal(reviewByFits({ kind: "price", review_by: "2027-01-10" as ClaimFile["review_by"] }, from), false, "31 days");
	assert.equal(reviewByFits({ kind: "other", review_by: "2027-06-08" as ClaimFile["review_by"] }, from), true);
	assert.equal(reviewByFits({ kind: "other", review_by: from }, from), false, "a review date in the past");
	// 09's review windows: law, sanctions lists and provider terms are capped at 180 days, and also rechecked at each
	// transaction that depends on them.
	assert.deepEqual(KIND_WINDOW_DAYS, { price: 30, provider_capability: 30, model_availability: 30, law: 180, sanctions: 180, provider_terms: 180, other: 180 });
	for (const kind of ["law", "sanctions", "provider_terms"] as const) {
		assert.equal(reviewByFits({ kind, review_by: "2027-06-08" as ClaimFile["review_by"] }, from), true);
		assert.equal(reviewByFits({ kind, review_by: "2027-06-09" as ClaimFile["review_by"] }, from), false, `${kind}: 181 days`);
	}
});

test("the pre-commit scan names each rule a file breaks, and passes a clean claim file", () => {
	assert.deepEqual(scan(serialize(claim())), []);
	assert.deepEqual(scan(`write to ${j("buyer", "@", "example", ".com")}`), ["email"]);
	assert.deepEqual(scan(`key ${j("sk", "_live_", "51Hq8Lm2Np".repeat(3))}`), ["api-key"]);
	assert.deepEqual(scan("call 415 555 0134"), ["phone"]);
	assert.deepEqual(scan("card 4111 1111 1111 1111"), ["card-number"]);
});

test("a README lists the directory's current claims and its subdirectories, and nothing else", () => {
	const states = ["verified", "proposed", "contested", "expired", "withdrawn"] as const;
	const claims = states.map((s) => ({ file: `${s}.md`, claim: claim({ status: s, title: `Note ${s}`, ...(s === "proposed" ? { verifier: null, verified_at: null } : {}) }) }));
	claims.push({ file: "late.md", claim: claim({ title: "Note late", review_by: "2026-12-09" as ClaimFile["review_by"] }) });
	const text = readme(A, claims, ["offer"], T);
	assert.deepEqual(text.match(/^- \[Note [a-z]+\]/gm), ["- [Note verified]"]);
	assert.match(text, /^- \[offer\/\]\(offer\/README\.md\)$/m);
});

test("a commit message's trailers carry the write, so the replay can rebuild its event, and a damaged one is refused", () => {
	const w: Write = { event: newId("event"), type: "claim.transitioned", actor: null, claim: newId("memory_claim"), path: `${A}/offer/x.md`, scope: A, business: bizA, act: "expire", from: "verified", to: "expired" };
	assert.deepEqual(writeOf(messageOf(w)), { ok: true, value: w });
	const errors = (m: string) => {
		const r = writeOf(m);
		return r.ok ? [] : r.errors;
	};
	assert.ok(errors("brain: layout\n").includes("Event is missing"), "a commit with no trailers records no write");
	assert.deepEqual(errors(messageOf(w).replace(/^Type: .*\n/m, "")), ["Type is missing"]);
	assert.deepEqual(errors(`${messageOf(w)}Act: expire\n`), ["Act repeats"]);
	assert.deepEqual(errors(messageOf({ ...w, event: "evt_1" })), ["Event is malformed"]);
	assert.deepEqual(errors(messageOf({ ...w, scope: `ventures/${bizB}` })), ["Scope is malformed"], "the scope is the path's");
	assert.deepEqual(errors(messageOf({ ...w, business: bizB })), ["Business is malformed"], "the business is the path's");
	const notARow = ["Type, Act, From, To and Actor are not one row of the lifecycle"];
	assert.deepEqual(errors(messageOf({ ...w, actor: newId("role") })), notARow, "expire is control's act, with no actor");
	for (const actor of [null, newId("role")]) assert.deepEqual(errors(messageOf({ ...w, actor, act: "contest", to: "contested" })), [], "a contest is a verifier's or the sweep's");
	assert.deepEqual(errors(messageOf({ ...w, from: "proposed" })), notARow);
	assert.deepEqual(errors(messageOf({ ...w, type: "claim.proposed" })), notARow);
});


test("G-26: no template mounts the brain share into a process other than control and brain, and brain's mount is read-only", () => {
	const all = templates();
	assert.deepEqual(brainLint(all), []);
	const brain = all["infra/brain/main.json"] as { resources: Resource[] };
	const runner = { ...structuredClone(brain.resources.find((r) => r.name === "brain") as Resource), name: "runner" };
	assert.deepEqual(brainLint({ "infra/runner/main.json": { resources: [runner] } }), ["infra/runner/main.json: runner mounts brain-ro"], "a template that mounts the share into runner fails");
	const writable = structuredClone(brain);
	for (const r of writable.resources as unknown as { properties: { azureFile?: { accessMode?: string } } }[]) if (r.properties.azureFile?.accessMode === "ReadOnly") r.properties.azureFile.accessMode = "ReadWrite";
	assert.deepEqual(brainLint({ "infra/brain/main.json": writable as never }), ["infra/brain/main.json: brain-ro is not ReadOnly", "infra/brain/main.json: models-ro mounts the models share read-write"]);
	const withArgs = (f: (args: string[]) => string[]) => {
		const t = structuredClone(brain);
		const c = (t.resources.find((r) => r.name === "brain") as unknown as { properties: { template: { containers: { args: string[] }[] } } }).properties.template.containers[0];
		if (c) c.args = f(c.args);
		return { "infra/brain/main.json": t as never };
	};
	assert.deepEqual(brainLint(withArgs((a) => [...a, "--no-auth"])), ["infra/brain/main.json: the brain worker runs with --no-auth"]);
	assert.deepEqual(brainLint(withArgs((a) => a.filter((x, i) => x !== "--auth-caller" && a[i - 1] !== "--auth-caller"))), ["infra/brain/main.json: the brain worker does not check its caller: --auth-caller is missing"]);
	assert.deepEqual(brainLint(withArgs((a) => a.map((x, i) => (a[i - 1] === "--auth-caller" ? "00000000-0000-4000-8000-0000000000cc" : x)))), ["infra/brain/main.json: the brain worker's --auth-caller is not control's principal id parameter"]);
	const withAccount = (f: (p: Record<string, unknown>) => void) => {
		const t = structuredClone(brain) as unknown as { resources: { type: string; properties: Record<string, unknown> }[] };
		for (const r of t.resources) if (r.type === "Microsoft.Storage/storageAccounts") f(r.properties);
		return { "infra/brain/main.json": t as never };
	};
	assert.deepEqual(brainLint(withAccount((p) => (p.allowSharedKeyAccess = true))), ["infra/brain/main.json: the brain's storage account allows shared keys"]);
	assert.deepEqual(brainLint(withAccount((p) => delete p.azureFilesIdentityBasedAuthentication)), ["infra/brain/main.json: the brain's storage account does not have SMB OAuth on"]);
	const acls = (f: (a: Record<string, unknown>) => void) => withAccount((p) => f(p.networkAcls as Record<string, unknown>));
	assert.deepEqual(brainLint(acls((a) => (a.defaultAction = "Allow"))), ["infra/brain/main.json: the brain's storage account is open to every network"]);
	assert.deepEqual(brainLint(withAccount((p) => delete p.networkAcls)), ["infra/brain/main.json: the brain's storage account is open to every network", "infra/brain/main.json: the brain's storage account lets Azure services bypass its network rules"]);
	// A bypass left out is AzureServices (Learn's NetworkRuleSet reference), and a bypass outlives a closed endpoint.
	const bypass = "infra/brain/main.json: the brain's storage account lets Azure services bypass its network rules";
	assert.deepEqual(brainLint(acls((a) => (a.bypass = "AzureServices"))), [bypass]);
	assert.deepEqual(brainLint(acls((a) => (a.bypass = "Logging, Metrics"))), [bypass]);
	assert.deepEqual(brainLint(acls((a) => delete a.bypass)), [bypass], "absent is AzureServices");
	assert.deepEqual(brainLint(withAccount((p) => Object.assign(p, { publicNetworkAccess: "Disabled", networkAcls: { defaultAction: "Deny", bypass: "AzureServices" } }))), [bypass], "a closed endpoint keeps the bypass");
	assert.deepEqual(brainLint(acls((a) => (a.ipRules = [{ value: "203.0.113.0/24", action: "Allow" }]))), ["infra/brain/main.json: the brain's storage account admits IP ranges"]);
	assert.deepEqual(brainLint(acls((a) => (a.ipv6Rules = [{ value: "2001:db8::/32", action: "Allow" }]))), ["infra/brain/main.json: the brain's storage account admits IP ranges"]);
	assert.deepEqual(brainLint(acls((a) => (a.resourceAccessRules = [{ tenantId: "t", resourceId: "r" }]))), ["infra/brain/main.json: the brain's storage account admits resource instances"]);
	assert.deepEqual(brainLint(acls((a) => (a.virtualNetworkRules = [{ id: "[parameters('runnerSubnetId')]", action: "Allow" }]))), ["infra/brain/main.json: the brain's storage account admits a subnet other than the environment's"]);
	assert.deepEqual(brainLint(withAccount((p) => Object.assign(p, { publicNetworkAccess: "Disabled", networkAcls: { defaultAction: "Allow", bypass: "None" } }))), [], "no public endpoint at all also passes");
	const internal = structuredClone(brain);
	for (const r of internal.resources) if (r.name === "brain" && r.properties) r.properties.configuration.ingress.external = true;
	assert.deepEqual(brainLint({ "infra/brain/main.json": internal as never }), ["infra/brain/main.json: the brain worker's ingress is not internal"]);
});

test("G-26: a job, a storage definition outside infra/brain, an expression and a nested resource cannot reach the brain share", () => {
	const lint = (file: string, ...resources: object[]) => brainLint({ [file]: { resources } as never });
	const vol = (storageName: string) => ({ template: { volumes: [{ name: "v", storageType: "AzureFile", storageName }] } });
	const def = (name: string, azureFile: object) => ({ type: "Microsoft.App/managedEnvironments/storages", name, properties: { azureFile } });
	const R = "infra/runner/main.json";
	assert.deepEqual(lint(R, { type: "Microsoft.App/jobs", name: "runner", properties: vol("brain-rw") }), [`${R}: job runner mounts brain-rw`], "L1");
	assert.deepEqual(lint(R, { type: "Microsoft.App/jobs", name: "control", properties: vol("brain-ro") }), [`${R}: job control mounts brain-ro`]);
	assert.deepEqual(
		lint(R, def("[format('{0}/notes', parameters('environmentName'))]", { accountName: "[variables('account')]", shareName: "brain", accessMode: "ReadWrite" }), { type: "Microsoft.App/containerApps", name: "runner", properties: vol("notes") }),
		[`${R}: a storage definition outside infra/brain names the brain share`, `${R}: runner mounts notes, a storage on the brain share`],
		"L2",
	);
	assert.deepEqual(lint(R, def("env/notes", { shareName: "[variables('share')]" })), [`${R}: a storage definition outside infra/brain names its share by an expression`]);
	assert.deepEqual(lint(R, { type: "Microsoft.App/managedEnvironments/storages", name: "env/notes", properties: { nfsAzureFile: { shareName: "/account/brain" } } }), [`${R}: a storage definition outside infra/brain names the brain share`]);
	assert.deepEqual(lint("infra/control/main.json", { type: "Microsoft.App/containerApps", name: "[parameters('appName')]", properties: vol("brain-rw") }), ["infra/control/main.json: [parameters('appName')] mounts brain-rw"], "L3");
	assert.deepEqual(lint(R, def("env/brain-rw", { accessMode: "ReadWrite" })), [`${R}: defines brain-rw outside infra/brain`], "L4");
	assert.deepEqual(lint(R, { type: "Microsoft.App/containerApps", name: "runner", properties: vol("[variables('store')]") }), [`${R}: runner names a volume's storage by an expression`]);
	assert.deepEqual(lint(R, { type: "Microsoft.App/managedEnvironments", name: "env", resources: [{ type: "storages", name: "brain-ro", properties: { azureFile: { shareName: "brain" } } }] }), [`${R}: defines brain-ro outside infra/brain`], "a child resource nested in its parent");
	assert.deepEqual(
		lint(R, { type: "Microsoft.Resources/deployments", name: "inner", properties: { template: { resources: [{ type: "Microsoft.App/containerApps", name: "runner", properties: vol("brain-rw") }] } } }),
		[`${R}: runner mounts brain-rw`],
		"a resource in a nested deployment",
	);
	assert.deepEqual(lint(R, { type: "Microsoft.App/containerApps", name: "runner", properties: { template: { volumes: [{ name: "scratch", storageType: "EmptyDir" }] } } }), [], "a volume with no storage passes");
});

test("G-26: no template mounts the models share read-write (spec 09, Storage)", () => {
	const lint = (file: string, ...resources: object[]) => brainLint({ [file]: { resources } as never });
	const def = (name: string, properties: object) => ({ type: "Microsoft.App/managedEnvironments/storages", name, properties });
	const R = "infra/runner/main.json";
	assert.deepEqual(lint(R, def("env/weights", { azureFile: { shareName: "models", accessMode: "ReadWrite" } })), [`${R}: weights mounts the models share read-write`]);
	assert.deepEqual(lint(R, def("env/weights", { azureFile: { shareName: "Models" } })), [`${R}: weights mounts the models share read-write`], "an absent access mode is read-write");
	assert.deepEqual(lint(R, def("env/weights", { nfsAzureFile: { shareName: "/account/models", accessMode: "ReadWrite" } })), [`${R}: weights mounts the models share read-write`]);
	assert.deepEqual(lint(R, def("env/weights", { azureFile: { shareName: "models", accessMode: "ReadOnly" } })), []);
	const brain = structuredClone(templates()["infra/brain/main.json"]) as { resources: { name: string; properties: { azureFile?: { shareName?: string } } }[] };
	const rw = brain.resources.find((r) => r.name.includes("brain-rw"))!;
	rw.properties.azureFile!.shareName = "[variables('models')]";
	assert.deepEqual(brainLint({ "infra/brain/main.json": brain as never }), ["infra/brain/main.json: brain-rw mounts the models share read-write"], "infra/brain's own brain-rw on the models share");
});

test("G-26: infra/brain defines only brain-rw and brain-ro, by exact name, and no app mounts another storage on the brain share", () => {
	const brain = templates()["infra/brain/main.json"] as { resources: Resource[] };
	const B = "infra/brain/main.json";
	const R = "infra/runner/main.json";
	const withStorage = (name: string) => {
		const t = structuredClone(brain);
		t.resources.push({ type: "Microsoft.App/managedEnvironments/storages", name, properties: { azureFile: { accountName: "[variables('account')]", identity: "system", shareName: "[variables('share')]", accessMode: "ReadWrite" } } });
		return t;
	};
	const mounting = (storageName: string) => ({ resources: [{ type: "Microsoft.App/containerApps", name: "runner", properties: { template: { volumes: [{ name: "v", storageType: "AzureFile", storageName }] } } }] });
	assert.deepEqual(brainLint({ [B]: withStorage("[format('{0}/brain-extra', parameters('environmentName'))]"), [R]: mounting("brain-extra") }), [
		`${B}: defines brain-extra, and only brain-rw, brain-ro and models-ro may be defined here`,
		`${R}: runner mounts brain-extra, a storage on the brain share`,
	]);
	assert.deepEqual(brainLint({ [B]: withStorage("env/brain-rwx") }), [`${B}: defines brain-rwx, and only brain-rw, brain-ro and models-ro may be defined here`], "a name that only starts like brain-rw");
	assert.deepEqual(brainLint({ [B]: withStorage("[concat(parameters('environmentName'), '/brain-rw')]") }), [`${B}: a storage definition's name is an expression the lint cannot read`]);
	const share = (s: Record<string, unknown>) => ({ resources: [{ type: "Microsoft.App/managedEnvironments/storages", name: "env/notes", properties: { azureFile: { shareName: "[variables('notes')]" } } }], variables: s });
	assert.deepEqual(brainLint({ "infra/notes/main.json": share({ notes: "brain" }) as never, [R]: mounting("notes") }), [
		"infra/notes/main.json: a storage definition outside infra/brain names its share by an expression",
		`${R}: runner mounts notes, a storage on the brain share`,
	], "a variable that resolves to the brain share");
	const ported = structuredClone(brain);
	for (const r of ported.resources) if (r.name === "brain" && r.properties) r.properties.configuration.ingress.additionalPortMappings = [{ external: true, targetPort: 8081 }];
	assert.deepEqual(brainLint({ [B]: ported as never }), [`${B}: the brain worker's ingress is not internal`], "an external additional port");
	for (const r of ported.resources) if (r.name === "brain" && r.properties) r.properties.configuration.ingress.additionalPortMappings = [{ external: false, targetPort: 8081 }];
	assert.deepEqual(brainLint({ [B]: ported as never }), [], "an internal one passes");
});

test("G-26: letter case, a second app with an allowed name, a linked template and languageVersion 2.0 do not get past the lint", () => {
	const all = templates();
	const B = "infra/brain/main.json";
	const C = "infra/control/main.json";
	const R = "infra/runner/main.json";
	const app = (name: string, storageName: string, type = "Microsoft.App/containerApps") => ({ type, name, properties: { template: { volumes: [{ name: "v", storageType: "AzureFile", storageName }] } } });
	const lint = (extra: Record<string, object>) => brainLint({ ...all, ...extra } as never);
	const runner = (...resources: object[]) => lint({ [R]: { resources } });
	// ARM reads a resource type and a resource name without regard to letter case.
	assert.deepEqual(runner(app("runner", "brain-rw", "microsoft.app/containerapps")), [`${R}: runner mounts brain-rw`]);
	assert.deepEqual(runner(app("runner", "brain-rw", "Microsoft.App/Jobs")), [`${R}: job runner mounts brain-rw`]);
	assert.deepEqual(runner(app("runner", "BRAIN-RO")), [`${R}: runner mounts brain-ro`]);
	assert.deepEqual(runner({ type: "Microsoft.App/managedEnvironments/Storages", name: "env/notes", properties: { azureFile: { shareName: "brain" } } }, app("runner", "notes")), [
		`${R}: a storage definition outside infra/brain names the brain share`,
		`${R}: runner mounts notes, a storage on the brain share`,
	]);
	assert.deepEqual(runner({ type: "Microsoft.App/managedEnvironments/storages", name: "env/Brain-RW", properties: { azureFile: { shareName: "notes" } } }), [`${R}: defines brain-rw outside infra/brain`]);
	assert.deepEqual(runner({ type: "microsoft.resources/deployments", name: "inner", properties: { template: { resources: [app("runner", "brain-rw")] } } }), [`${R}: runner mounts brain-rw`]);
	const brain = structuredClone(all[B]) as { resources: (Resource & { properties: Record<string, any> })[] };
	for (const r of brain.resources) if (r.type === "Microsoft.Storage/storageAccounts") Object.assign(r, { type: "microsoft.storage/storageaccounts" }).properties.allowSharedKeyAccess = true;
	for (const r of brain.resources) if (r.name === "brain") Object.assign(r, { type: "Microsoft.app/containerApps" }).properties.configuration.ingress.external = true;
	assert.deepEqual(lint({ [B]: brain }), [`${B}: the brain's storage account allows shared keys`, `${B}: the brain worker's ingress is not internal`]);
	const renamed = structuredClone(all[B]) as { resources: (Resource & { properties: Record<string, any> })[] };
	for (const r of renamed.resources) if (r.name === "brain") {
		r.name = "Brain";
		r.properties.configuration.ingress.external = true;
		r.properties.template.containers[0].args.push("--no-auth");
	}
	assert.deepEqual(lint({ [B]: renamed }), [`${B}: the brain worker's ingress is not internal`, `${B}: the brain worker runs with --no-auth`], "the worker named Brain is the same app");
	// Each allowed mount is one app in one template.
	assert.deepEqual(runner(app("control", "brain-rw")), [`${R}: control mounts brain-rw`], "control's name in another template");
	assert.deepEqual(runner(app("brain", "brain-ro")), [`${R}: brain mounts brain-ro`], "the worker's name in another template");
	assert.deepEqual(lint({ [C]: { resources: [app("control", "brain-rw")] } }), [], "control in its own template");
	assert.deepEqual(lint({ [C]: { resources: [app("controller", "brain-rw")] } }), [`${C}: controller mounts brain-rw`], "a name that only starts like control");
	assert.deepEqual(lint({ [C]: { resources: [app("control", "brain-ro")] } }), [`${C}: control mounts brain-ro`]);
	// A template the lint cannot read fails by name.
	assert.deepEqual(runner({ type: "Microsoft.Resources/deployments", name: "linked", properties: { mode: "Incremental", templateLink: { uri: "https://example.invalid/runner.json" } } }), [`${R}: deployment linked links its template, which the lint cannot read`]);
	assert.deepEqual(runner({ type: "Microsoft.Resources/deployments", name: "both", properties: { template: { resources: [] }, templateLink: { uri: "https://example.invalid/runner.json" } } }), [`${R}: deployment both links its template, which the lint cannot read`], "a link beside an inline template");
	// ARM takes a nested template as an object or as a JSON string (Microsoft.Resources/deployments reference).
	assert.deepEqual(runner({ type: "Microsoft.Resources/deployments", name: "s", properties: { template: JSON.stringify({ resources: [app("runner", "brain-rw")] }) } }), [`${R}: deployment s gives its template as a string, which the lint cannot read`]);
	assert.deepEqual(lint({ [R]: { languageVersion: "2.0", resources: { r: app("runner", "brain-rw") } } }), [`${R}: the template is languageVersion 2.0, whose resources the lint cannot read`]);
	assert.deepEqual(runner({ type: "Microsoft.Resources/deployments", name: "n", properties: { template: { languageVersion: "2.0", resources: { r: app("runner", "brain-rw") } } } }), [`${R}: deployment n's template is languageVersion 2.0, whose resources the lint cannot read`]);
	// An account that leaves publicNetworkAccess out has its public endpoint on.
	const open = structuredClone(all[B]) as { resources: (Resource & { properties: Record<string, any> })[] };
	for (const r of open.resources) if (r.type === "Microsoft.Storage/storageAccounts") {
		delete r.properties.publicNetworkAccess;
		r.properties.networkAcls.defaultAction = "Allow";
	}
	assert.deepEqual(lint({ [B]: open }), [`${B}: the brain's storage account is open to every network`]);
});

test("G-26: the lint reads a template's keys in any letter case, and a key written twice in two cases fails", () => {
	const R = "infra/runner/main.json";
	const vol = { template: { volumes: [{ name: "v", storageType: "AzureFile", storageName: "brain-rw" }] } };
	const lint = (template: object) => brainLint({ [R]: template });
	assert.deepEqual(lint({ resources: [{ type: "Microsoft.App/containerApps", name: "runner", Properties: vol }] }), [`${R}: runner mounts brain-rw`]);
	assert.deepEqual(lint({ resources: [{ Type: "Microsoft.App/containerApps", name: "runner", properties: vol }] }), [`${R}: runner mounts brain-rw`]);
	assert.deepEqual(lint({ Resources: [{ type: "Microsoft.App/containerApps", name: "runner", properties: vol }] }), [`${R}: runner mounts brain-rw`]);
	assert.deepEqual(lint({ resources: [{ type: "Microsoft.App/containerApps", name: "runner", properties: { template: { volumes: [{ name: "v", StorageName: "brain-rw" }] } } }] }), [`${R}: runner mounts brain-rw`]);
	assert.deepEqual(lint({ resources: [{ type: "Microsoft.App/containerApps", name: "runner", properties: {}, Properties: vol }] }), [
		`${R}: the key Properties repeats another in a different letter case, which the lint cannot read`,
		`${R}: runner mounts brain-rw`,
	]);
});

test("the lint reads each infra/<dir>/main.json, names every other template file under infra/ as a problem, and skips the rest", () => {
	const root = mkdtempSync(join(tmpdir(), "infra-"));
	const put = (rel: string, text: string) => {
		mkdirSync(join(root, rel, ".."), { recursive: true });
		writeFileSync(join(root, rel), text);
	};
	try {
		put("brain/main.json", '{ "resources": [] }');
		put("README.md", "# infra\n");
		mkdirSync(join(root, "notes"));
		// rv3's four files that mount brain-rw into a runner app beside the templates the lint read.
		const runner = JSON.stringify({ resources: [{ type: "Microsoft.App/containerApps", name: "runner", properties: { template: { volumes: [{ name: "v", storageName: "brain-rw" }] } } }] });
		put("runner/app.json", runner);
		put("runner2/nested/main.json", runner);
		put("brain/extra.json", runner);
		put("runner3/main.bicep", "resource r 'Microsoft.App/containerApps@2025-01-01' = { name: 'runner' }\n");
		put("runner3/main.bicepparam", "using 'main.bicep'\n");
		const all = templates(pathToFileURL(`${root}/`));
		const unread = ["infra/brain/extra.json", "infra/runner/app.json", "infra/runner2/nested/main.json", "infra/runner3/main.bicep", "infra/runner3/main.bicepparam"];
		assert.deepEqual(all, { "infra/brain/main.json": { resources: [] }, ...Object.fromEntries(unread.map((f) => [f, null])) });
		assert.deepEqual(brainLint(all), unread.map((f) => `${f}: the lint reads only infra/<dir>/main.json, so it cannot read this file`));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("control asks the managed identity endpoint for the worker's token, caches it until five minutes before it expires, and sends it to the worker", async () => {
	const asked: { url: string; header: string | undefined; auth: string | undefined }[] = [];
	let expiresOn = 1_800_000_000;
	const server = createServer((req, res) => {
		asked.push({ url: req.url ?? "", header: req.headers["x-identity-header"] as string | undefined, auth: req.headers.authorization });
		res.setHeader("content-type", "application/json");
		res.end(req.url?.startsWith("/identity") ? JSON.stringify({ access_token: `token-${asked.length}`, expires_on: String(expiresOn), resource: "r" }) : JSON.stringify({ commit: null, hits: [] }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const clock = { now: (expiresOn - 3600) * 1000 };
		const env = { IDENTITY_ENDPOINT: `${base}/identity`, IDENTITY_HEADER: "test-identity-header" };
		const token = managedIdentityToken("00000000-0000-4000-8000-0000000000aa", env, () => clock.now);
		const worker = httpWorker(base, token);
		const q = { scopes: ["portfolio"], query: "q", limit: 1, current_at: null, proposed: [], author: newId("role") as RoleId };
		await worker.search(q);
		await worker.search(q);
		assert.deepEqual(
			asked.map((a) => [a.url.split("?")[0], a.header, a.auth]),
			[
				["/identity", "test-identity-header", undefined],
				["/search", undefined, "Bearer token-1"],
				["/search", undefined, "Bearer token-1"],
			],
			"one token fetch serves both calls",
		);
		assert.deepEqual(Object.fromEntries(new URL(asked[0]?.url ?? "", base).searchParams), { resource: "00000000-0000-4000-8000-0000000000aa", "api-version": "2019-08-01" });
		clock.now = (expiresOn - 300) * 1000;
		expiresOn += 3600;
		assert.equal(await token(), "token-4", "five minutes before expires_on it fetches a new token");
		await managedIdentityToken("r", { ...env, AZURE_CLIENT_ID: "00000000-0000-4000-8000-0000000000bb" }, () => clock.now)();
		assert.equal(new URL(asked.at(-1)?.url ?? "", base).searchParams.get("client_id"), "00000000-0000-4000-8000-0000000000bb", "an app with its own user-assigned identity names it");
		await assert.rejects(managedIdentityToken("r", {})(), /IDENTITY_ENDPOINT and IDENTITY_HEADER are unset/);
	} finally {
		server.close();
	}
});
