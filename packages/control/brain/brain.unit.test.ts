// The brain's pure rules: the claim file, the scope table, the lifecycle, the pre-commit scan, the README generator, the
// commit trailers, and the infrastructure lint that keeps the brain share out of every process but control and brain.
//   node --test packages/control/brain/brain.unit.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { type BusinessId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { messageOf, type Write, writeOf } from "./brain.ts";
import { ACTS, type ClaimFile, isCurrent, mayAuthor, mayRead, mayVerify, parseClaim, parseClaimPath, parseScope, type Reader, readme, reviewByFits, scan, serialize } from "./claim.ts";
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
	assert.equal(mayVerify(reader("gm", bizA), venture), false, "a GM's claims are verified above it");
	assert.equal(mayVerify(reader("independent_reviewer"), portfolio), true);
	assert.equal(mayVerify(reader("ceo"), portfolio), false, "the CEO publishes portfolio/ and never verifies it");
	const finance = parseScope("departments/finance");
	assert.ok(finance);
	assert.deepEqual([mayRead(reader("controller"), finance), mayRead(reader("gm", bizA), finance)], [true, false]);
	const research = parseScope("departments/research");
	assert.ok(research);
	assert.deepEqual([mayAuthor(reader("worker"), research), mayAuthor(reader("worker", bizA), research)], [true, false], "department staff hold no business");
	assert.deepEqual([mayVerify(reader("worker"), research), mayVerify(reader("research_lead"), research)], [false, true]);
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
	assert.deepEqual(errors(messageOf({ ...w, from: "proposed" })), notARow);
	assert.deepEqual(errors(messageOf({ ...w, type: "claim.proposed" })), notARow);
});

// G-26 for the brain share: across every template in infra/, only control mounts brain-rw and only brain mounts
// brain-ro, which is read-only. The environment's identity holds the share, so a template is where a mount is decided.
type App = { type: string; name: string; properties: { template?: { volumes?: { storageName?: string }[]; containers?: { args?: string[] }[] }; configuration?: { ingress?: { external?: boolean } } } };
// The worker checks every request for an Entra token from control's managed identity (packages/brain/auth.py).
const AUTH_ARGS: Record<string, [value: string, what: string]> = {
	"--auth-tenant": ["[subscription().tenantId]", "the subscription's tenant"],
	"--auth-audience": ["[parameters('workerAudience')]", "the worker audience parameter"],
	"--auth-caller": ["[parameters('controlPrincipalId')]", "control's principal id parameter"],
};
function workerAuthProblems(app: App): string[] {
	const args = (app.properties.template?.containers ?? []).flatMap((c) => c.args ?? []);
	if (args.includes("--no-auth")) return ["the brain worker runs with --no-auth"];
	return Object.entries(AUTH_ARGS).flatMap(([flag, [value, what]]) => {
		const at = args.indexOf(flag);
		if (at < 0) return [`the brain worker does not check its caller: ${flag} is missing`];
		return args[at + 1] === value ? [] : [`the brain worker's ${flag} is not ${what}`];
	});
}
type Storage = { type: string; name: string; properties: { azureFile?: { accessMode?: string } } };
// The brain's storage account: no shared keys, so only identities reach the share; SMB OAuth on, which the
// environment's managed-identity mount needs; and reachable only from the environment's subnet, or not publicly at all.
type Account = {
	type: string;
	properties: {
		allowSharedKeyAccess?: boolean;
		azureFilesIdentityBasedAuthentication?: { smbOAuthSettings?: { isSmbOAuthEnabled?: boolean } };
		publicNetworkAccess?: string;
		networkAcls?: { defaultAction?: string; ipRules?: unknown[]; ipv6Rules?: unknown[]; resourceAccessRules?: unknown[]; virtualNetworkRules?: { id?: string }[] };
	};
};
const ENVIRONMENT_SUBNET = "[parameters('environmentSubnetId')]";
function accountProblems(a: Account): string[] {
	const p = a.properties;
	const acls = p.networkAcls;
	const open = p.publicNetworkAccess !== "Disabled";
	return [
		...(p.allowSharedKeyAccess === false ? [] : ["the brain's storage account allows shared keys"]),
		...(p.azureFilesIdentityBasedAuthentication?.smbOAuthSettings?.isSmbOAuthEnabled === true ? [] : ["the brain's storage account does not have SMB OAuth on"]),
		...(open && acls?.defaultAction !== "Deny" ? ["the brain's storage account is open to every network"] : []),
		...(open && (acls?.ipRules?.length || acls?.ipv6Rules?.length) ? ["the brain's storage account admits IP ranges"] : []),
		...(open && acls?.resourceAccessRules?.length ? ["the brain's storage account admits resource instances"] : []),
		...(open && (acls?.virtualNetworkRules ?? []).some((r) => r.id !== ENVIRONMENT_SUBNET) ? ["the brain's storage account admits a subnet other than the environment's"] : []),
	];
}
function brainMountProblems(templates: Record<string, { resources: (App | Storage | Account)[] }>): string[] {
	const out: string[] = [];
	for (const [file, t] of Object.entries(templates))
		for (const r of t.resources) {
			if (r.type === "Microsoft.App/containerApps") {
				const app = r as App;
				for (const v of app.properties.template?.volumes ?? []) {
					if (v.storageName === "brain-rw" && app.name !== "control") out.push(`${file}: ${app.name} mounts brain-rw`);
					if (v.storageName === "brain-ro" && app.name !== "brain") out.push(`${file}: ${app.name} mounts brain-ro`);
				}
				if (app.name === "brain" && app.properties.configuration?.ingress?.external !== false) out.push(`${file}: the brain worker's ingress is not internal`);
				if (app.name === "brain") out.push(...workerAuthProblems(app).map((p) => `${file}: ${p}`));
			}
			if (r.type === "Microsoft.App/managedEnvironments/storages" && (r as Storage).name.includes("/brain-ro") && (r as Storage).properties.azureFile?.accessMode !== "ReadOnly") out.push(`${file}: brain-ro is not ReadOnly`);
			if (r.type === "Microsoft.Storage/storageAccounts" && file === "infra/brain/main.json") out.push(...accountProblems(r as Account).map((p) => `${file}: ${p}`));
		}
	return out;
}
const templates = () => {
	const root = new URL("../../../infra/", import.meta.url);
	return Object.fromEntries(readdirSync(root).map((d) => [`infra/${d}/main.json`, JSON.parse(readFileSync(new URL(`${d}/main.json`, root), "utf8"))]));
};

test("G-26: no template mounts the brain share into a process other than control and brain, and brain's mount is read-only", () => {
	const all = templates();
	assert.deepEqual(brainMountProblems(all), []);
	const brain = all["infra/brain/main.json"] as { resources: App[] };
	const runner = { ...structuredClone(brain.resources.find((r) => r.name === "brain") as App), name: "runner" };
	assert.deepEqual(brainMountProblems({ "infra/runner/main.json": { resources: [runner] } }), ["infra/runner/main.json: runner mounts brain-ro"], "a template that mounts the share into runner fails");
	const writable = structuredClone(brain);
	for (const r of writable.resources as unknown as Storage[]) if (r.properties.azureFile?.accessMode === "ReadOnly") r.properties.azureFile.accessMode = "ReadWrite";
	assert.deepEqual(brainMountProblems({ "infra/brain/main.json": writable as never }), ["infra/brain/main.json: brain-ro is not ReadOnly"]);
	const withArgs = (f: (args: string[]) => string[]) => {
		const t = structuredClone(brain);
		const c = (t.resources.find((r) => r.name === "brain") as unknown as { properties: { template: { containers: { args: string[] }[] } } }).properties.template.containers[0];
		if (c) c.args = f(c.args);
		return { "infra/brain/main.json": t as never };
	};
	assert.deepEqual(brainMountProblems(withArgs((a) => [...a, "--no-auth"])), ["infra/brain/main.json: the brain worker runs with --no-auth"]);
	assert.deepEqual(brainMountProblems(withArgs((a) => a.filter((x, i) => x !== "--auth-caller" && a[i - 1] !== "--auth-caller"))), ["infra/brain/main.json: the brain worker does not check its caller: --auth-caller is missing"]);
	assert.deepEqual(brainMountProblems(withArgs((a) => a.map((x, i) => (a[i - 1] === "--auth-caller" ? "00000000-0000-4000-8000-0000000000cc" : x)))), ["infra/brain/main.json: the brain worker's --auth-caller is not control's principal id parameter"]);
	const withAccount = (f: (p: Record<string, unknown>) => void) => {
		const t = structuredClone(brain) as unknown as { resources: { type: string; properties: Record<string, unknown> }[] };
		for (const r of t.resources) if (r.type === "Microsoft.Storage/storageAccounts") f(r.properties);
		return { "infra/brain/main.json": t as never };
	};
	assert.deepEqual(brainMountProblems(withAccount((p) => (p.allowSharedKeyAccess = true))), ["infra/brain/main.json: the brain's storage account allows shared keys"]);
	assert.deepEqual(brainMountProblems(withAccount((p) => delete p.azureFilesIdentityBasedAuthentication)), ["infra/brain/main.json: the brain's storage account does not have SMB OAuth on"]);
	const acls = (f: (a: Record<string, unknown>) => void) => withAccount((p) => f(p.networkAcls as Record<string, unknown>));
	assert.deepEqual(brainMountProblems(acls((a) => (a.defaultAction = "Allow"))), ["infra/brain/main.json: the brain's storage account is open to every network"]);
	assert.deepEqual(brainMountProblems(withAccount((p) => delete p.networkAcls)), ["infra/brain/main.json: the brain's storage account is open to every network"]);
	assert.deepEqual(brainMountProblems(acls((a) => (a.ipRules = [{ value: "203.0.113.0/24", action: "Allow" }]))), ["infra/brain/main.json: the brain's storage account admits IP ranges"]);
	assert.deepEqual(brainMountProblems(acls((a) => (a.ipv6Rules = [{ value: "2001:db8::/32", action: "Allow" }]))), ["infra/brain/main.json: the brain's storage account admits IP ranges"]);
	assert.deepEqual(brainMountProblems(acls((a) => (a.resourceAccessRules = [{ tenantId: "t", resourceId: "r" }]))), ["infra/brain/main.json: the brain's storage account admits resource instances"]);
	assert.deepEqual(brainMountProblems(acls((a) => (a.virtualNetworkRules = [{ id: "[parameters('runnerSubnetId')]", action: "Allow" }]))), ["infra/brain/main.json: the brain's storage account admits a subnet other than the environment's"]);
	assert.deepEqual(brainMountProblems(withAccount((p) => Object.assign(p, { publicNetworkAccess: "Disabled", networkAcls: { defaultAction: "Allow" } }))), [], "no public endpoint at all also passes");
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
		await worker.search({ scopes: ["portfolio"], query: "q", limit: 1, current_at: null });
		await worker.search({ scopes: ["portfolio"], query: "q", limit: 1, current_at: null });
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
		await assert.rejects(managedIdentityToken("r", {})(), /IDENTITY_ENDPOINT and IDENTITY_HEADER are unset/);
	} finally {
		server.close();
	}
});
