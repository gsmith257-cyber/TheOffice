// Build plan PR-12e's `fixes` read against GitLab's documented merge request fields (doc/api/merge_requests.md and
// doc/user/project/merge_requests/methods, read 12 December 2026): `merge_commit_sha` is null until merged and for a
// fast-forward merge, which creates no merge commit; `squash_commit_sha` is empty until merged and set when the merge
// squashed; `sha` is the source branch's head. The commit compared with the release commit is the one the merge put
// on the target branch.
//   node --test packages/executor/deploy/deploy.unit.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import type { ActionOf } from "../../core/authority/action.ts";
import { signCapability } from "../../core/authority/capability.ts";
import { digestOf } from "../../core/authority/digest.ts";
import type { ActionRequestId, BusinessId, CapabilityId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Call } from "../connector.ts";
import { direct } from "../infra/send.ts";
import { JOBS, TEMPLATE } from "./ci.ts";
import { CONTAINER_APPS, deployer, type Recorded, VENTURE_TAG } from "./deploy.ts";
import { FakeContainerApps } from "./fake.ts";

const business = "biz_01jaaaaaaaaaaaaaaaaaaaaaaa" as BusinessId;
const RELEASE = "r".repeat(40);

// readFix against a GitLab that answers the merge request with `mr`, merged_at set when it is merged, and a compare with
// no commits that did not time out; the `to` it compared, or null when it compared nothing, and what it returned and
// recorded.
async function readFix(mr: Record<string, unknown>, compare: Record<string, unknown> = { commits: [], compare_timeout: false }) {
	const compared: string[] = [];
	const recorded: Recorded[] = [];
	const gitlab = async (c: Call): Promise<unknown> => {
		if (c.operation === "merge_requests.get") return { merged_at: mr.state === "merged" ? "2026-12-12T09:00:00.000Z" : null, ...mr };
		if (c.operation === "repository.compare") {
			compared.push(String(c.query.to));
			return compare;
		}
		throw new Error(`unexpected ${c.operation}`);
	};
	const never = async (): Promise<never> => {
		throw new Error("not used");
	};
	const dep = deployer({
		arm: never, gitlab, app: () => ({ subscription: "s", group: "g", app: "a" }), connector: () => "con_a", controlKey: generateKeyPairSync("ed25519").publicKey, now: () => 0,
		recheck: never, deployedOf: never, called: never, reviewed: never, image: never, pullIdentity: "", record: async (r) => void recorded.push(r),
	});
	const got = await dep.readFix({ business, ticket: "tkt_a", merge_request: 2, commit: RELEASE });
	return { got, compared: compared[0] ?? null, recorded: recorded.map((r) => [r.type, r.payload.merge_commit, r.payload.fixed]) };
}

test("readFix compares the commit each documented merge method put on the target branch", async () => {
	const head = "1".repeat(40), merge = "2".repeat(40), squash = "3".repeat(40);
	// Merge commit method: the merge commit, with or without a squash before it.
	assert.equal((await readFix({ state: "merged", sha: head, merge_commit_sha: merge, squash_commit_sha: null })).compared, merge);
	assert.equal((await readFix({ state: "merged", sha: head, merge_commit_sha: merge, squash_commit_sha: squash })).compared, merge);
	// Fast-forward with squash: no merge commit, the squash commit.
	assert.equal((await readFix({ state: "merged", sha: head, merge_commit_sha: null, squash_commit_sha: squash })).compared, squash);
	// Fast-forward: no merge commit and no squash commit, given as null or as empty, so the source branch's head.
	for (const none of [null, ""]) {
		const r = await readFix({ state: "merged", sha: head, merge_commit_sha: none, squash_commit_sha: none });
		assert.deepEqual(r, { got: { fixed: true, merge_commit: head }, compared: head, recorded: [["fix.read", head, true]] });
	}
	// Not merged: nothing is compared and nothing is fixed, whatever the fields say.
	for (const state of ["opened", "closed", "locked"]) {
		assert.deepEqual(await readFix({ state, sha: head, merge_commit_sha: null, squash_commit_sha: "" }), { got: { fixed: false, merge_commit: null }, compared: null, recorded: [["fix.read", null, false]] });
	}
	// Merged with no merged_at to hold against the ticket, or a compare that timed out or does not say: nothing is fixed.
	for (const merged_at of [null, "soon"]) assert.equal((await readFix({ state: "merged", sha: head, merge_commit_sha: merge, merged_at })).got.fixed, false);
	for (const compare of [{ commits: [], compare_timeout: true }, { commits: [] }]) assert.equal((await readFix({ state: "merged", sha: head, merge_commit_sha: merge }, compare)).got.fixed, false);
});

// L140: the merge of an approved review of !7 at HEAD, against a GitLab that answers the merge request with each of
// `reads` in turn (the last one again), one pipeline, and the merge call with `merge`, a status to refuse it with.
const HEAD = "7".repeat(40);
async function mergeFix(x: { reads: Record<string, unknown>[]; pipeline?: string | null; template?: boolean; merge?: number }) {
	const sent: string[] = [];
	const recorded: Recorded[] = [];
	let n = 0;
	const gitlab = async (c: Call): Promise<unknown> => {
		if (c.operation === "merge_requests.get") return x.reads[Math.min(n++, x.reads.length - 1)];
		if (c.operation === "commits.get") return { id: HEAD, last_pipeline: x.pipeline === null ? null : { id: 5, status: x.pipeline ?? "success" } };
		if (c.operation === "files.raw") return x.template === false ? "image: node" : TEMPLATE;
		if (c.operation === "pipelines.jobs") return JOBS.map((name) => ({ name, status: x.pipeline === "failed" && name === JOBS[0] ? "failed" : "success" }));
		assert.equal(c.operation, "merge_requests.merge");
		sent.push(`!${c.params.merge_request} ${JSON.stringify(c.body)}`);
		if (x.merge !== undefined) throw Object.assign(new Error(`gitlab: ${x.merge}`), { status: x.merge });
		return {};
	};
	const never = async (): Promise<never> => {
		throw new Error("not used");
	};
	const dep = deployer({
		arm: never, gitlab, app: () => ({ subscription: "s", group: "g", app: "a" }), connector: () => "con_a", controlKey: generateKeyPairSync("ed25519").publicKey, now: () => 0,
		recheck: never, deployedOf: never, called: never, image: never, pullIdentity: "", record: async (r) => void recorded.push(r),
		reviewed: async (review) => (review === "4" ? { business, ticket: "tkt_a", merge_request: 7, commit: HEAD } : null),
	});
	const got = await dep.mergeFix("4").catch((e: Error) => e.message);
	assert.deepEqual(await dep.mergeFix("5"), { state: "no_review" }, "a review that is not approved, or has its outcome");
	return { got, sent, recorded: recorded.map((r) => [r.type, r.payload.review, r.payload.commit, r.payload.merge_commit ?? r.payload.reason]) };
}
const OPEN = { state: "opened", sha: HEAD, merge_commit_sha: null, squash_commit_sha: null, detailed_merge_status: "mergeable" };
const DONE = { ...OPEN, state: "merged", merge_commit_sha: "2".repeat(40), detailed_merge_status: "not_open" };
const THE_MERGE = [`!7 {"sha":"${HEAD}"}`];

test("L140: an approved fix is merged at the commit QA reviewed once its CI is green, and the commit the merge made is recorded", async () => {
	const merged = { got: { state: "merged", merge_commit: "2".repeat(40) }, sent: THE_MERGE, recorded: [["fix.merged", "4", HEAD, "2".repeat(40)]] };
	assert.deepEqual(await mergeFix({ reads: [OPEN, DONE] }), merged);
	// A merge whose answer or record was lost is found merged, and nothing is sent again.
	assert.deepEqual(await mergeFix({ reads: [DONE] }), { ...merged, sent: [] });
	// GitLab took the merge and has not finished it: the next minute reads what came of it.
	for (const state of [{ ...OPEN, state: "locked" }, OPEN]) assert.deepEqual(await mergeFix({ reads: [OPEN, state] }), { got: { state: "waiting" }, sent: THE_MERGE, recorded: [] });
	assert.deepEqual(await mergeFix({ reads: [{ ...OPEN, state: "locked" }] }), { got: { state: "waiting" }, sent: [], recorded: [] });
});

test("L140: a branch that moved on after its review is never merged, whether the read or GitLab's own check of the commit finds it", async () => {
	const moved = { ...OPEN, sha: "8".repeat(40) };
	const got = { got: { state: "refused", reason: "head_moved", detail: `the branch is at ${"8".repeat(40)}` }, recorded: [["fix.merge_refused", "4", HEAD, "head_moved"]] };
	assert.deepEqual(await mergeFix({ reads: [moved] }), { ...got, sent: [] });
	assert.deepEqual(await mergeFix({ reads: [{ ...DONE, sha: "8".repeat(40) }] }), { ...got, sent: [] }, "merged by someone at a commit nobody reviewed");
	assert.deepEqual(await mergeFix({ reads: [OPEN, moved], merge: 409 }), { ...got, sent: THE_MERGE });
});

test("L140: a fix merges only with green CI on the company's template: a pipeline that runs is waited for, and any other sends the fix back", async () => {
	for (const pipeline of ["created", "pending", "running", "manual"]) assert.deepEqual(await mergeFix({ reads: [OPEN], pipeline }), { got: { state: "waiting" }, sent: [], recorded: [] }, pipeline);
	const back = (detail: string) => ({ got: { state: "refused", reason: "ci_not_green", detail }, sent: [], recorded: [["fix.merge_refused", "4", HEAD, "ci_not_green"]] });
	assert.deepEqual(await mergeFix({ reads: [OPEN], pipeline: "failed" }), back(`the pipeline is failed: ${JOBS[0]} failed`));
	for (const pipeline of ["canceled", "skipped"]) assert.deepEqual(await mergeFix({ reads: [OPEN], pipeline }), back(`the pipeline is ${pipeline}`));
	assert.deepEqual(await mergeFix({ reads: [OPEN], pipeline: null }), back("the pipeline is none"));
	assert.deepEqual(await mergeFix({ reads: [OPEN], template: false }), back(".gitlab-ci.yml is not the company's template"));
});

test("L140: a merge GitLab refuses goes back with GitLab's own reason, one it may still take waits, and a lost answer is no refusal", async () => {
	const refused = (reason: string, detail: string, sent = THE_MERGE) => ({ got: { state: "refused", reason, detail }, sent, recorded: [["fix.merge_refused", "4", HEAD, reason]] });
	for (const merge of [405, 422]) assert.deepEqual(await mergeFix({ reads: [OPEN, { ...OPEN, detailed_merge_status: "conflict" }], merge }), refused("cannot_merge", "GitLab: conflict"));
	assert.deepEqual(await mergeFix({ reads: [OPEN, { ...OPEN, state: "closed" }], merge: 405 }), refused("closed", "the merge request is closed"));
	assert.deepEqual(await mergeFix({ reads: [{ ...OPEN, state: "closed" }] }), refused("closed", "the merge request is closed", []));
	for (const detailed_merge_status of ["approvals_syncing", "checking", "ci_still_running", "preparing", "unchecked"]) assert.deepEqual(await mergeFix({ reads: [OPEN, { ...OPEN, detailed_merge_status }], merge: 405 }), { got: { state: "waiting" }, sent: THE_MERGE, recorded: [] }, detailed_merge_status);
	for (const merge of [401, 500, 502]) assert.deepEqual(await mergeFix({ reads: [OPEN], merge }), { got: `gitlab: ${merge}`, sent: THE_MERGE, recorded: [] });
});

// A10: a deployer over the fake Container Apps with one app carrying `tags`, and a preview and a release of it for
// `business`. Every other seam throws and is listed in `reached`, so a refusal shows it went no further than the app.
async function tagged(tags: Record<string, string>) {
	const key = generateKeyPairSync("ed25519");
	const now = Date.now();
	const apps = new FakeContainerApps("arm-token-a", () => now);
	apps.addApp("venture-web", "registry.office.internal/venture:base", "base", tags);
	const reached: string[] = [];
	const seam = (name: string) => async (): Promise<never> => {
		reached.push(name);
		throw new Error(`${name} reached`);
	};
	const dep = deployer({
		arm: direct(CONTAINER_APPS, apps, { credential: () => "arm-token-a", stopped: () => false }),
		gitlab: seam("gitlab"), app: () => ({ subscription: "00000000-0000-4000-8000-000000000001", group: "rg-ventures", app: "" }), connector: () => "con_a", controlKey: key.publicKey, now: () => now,
		recheck: seam("recheck"), deployedOf: seam("deployedOf"), called: seam("called"), reviewed: seam("reviewed"), image: seam("image"), pullIdentity: "", record: seam("record"),
	});
	const commit = "c".repeat(40);
	const a = { kind: "deploy.release", entity: "ent_a" as LegalEntityId, business, expires_at: new Date(now + 86_400_000).toISOString() as Instant, commit, app: "venture-web", image: "registry.office.internal/venture:c", rollback: "venture-web--base", fixes: [], revision: `venture-web--${commit.slice(0, 12)}`, pipeline: 1, preview_check: "pck_a" } as unknown as ActionOf<"deploy.release">;
	const payload = { capability: "cap_a" as CapabilityId, request: "req_a" as ActionRequestId, digest: digestOf(a), kind: "deploy.release" as const, entity: a.entity, business, reservation: null, nonce: "n".repeat(32), idempotency_key: "req_a", issued_at: new Date(now).toISOString() as Instant, expires_at: new Date(now + 9 * 60_000).toISOString() as Instant };
	const settle = (p: Promise<{ ok: boolean; reason?: string }>) => p.then((d) => (d.ok ? "ok" : d.reason), (e: Error) => e.message);
	const preview = await settle(dep.preview({ business, app: "venture-web", commit }));
	const release = await settle(dep.release(signCapability(payload, key.privateKey), a));
	return { preview, release, reached, writes: apps.received.filter((r) => r.method !== "GET").length };
}

test("A10: preview and release of an app tagged for another business, or untagged, are refused not_venture_app before anything else is read or written", async () => {
	for (const tags of [{ [VENTURE_TAG]: "biz_01jbbbbbbbbbbbbbbbbbbbbbbb" }, {}, { "office-venture": business }]) {
		assert.deepEqual(await tagged(tags), { preview: "not_venture_app", release: "not_venture_app", reached: [], writes: 0 }, JSON.stringify(tags));
	}
	// The app tagged for the business goes on to the CI read and to control's recheck.
	assert.deepEqual(await tagged({ [VENTURE_TAG]: business }), { preview: "gitlab reached", release: "recheck reached", reached: ["gitlab", "recheck"], writes: 0 });
});

// L141: a preview over the fake Container Apps of an app whose Resource Manager answer is changed by `app`, of a commit
// with a green pipeline whose built image is IMAGE. The bodies of the two writes, the revision's first.
const IMAGE = `officeventures.azurecr.io/ventures/${business}@sha256:${"a".repeat(64)}`;
const PULL = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-ventures/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-ventures-pull";
async function previewed(change: (apps: FakeContainerApps) => void) {
	const apps = new FakeContainerApps("arm-token-a", () => 0);
	apps.addApp("venture-web", "mcr.microsoft.com/k8se/quickstart:latest", "base", { [VENTURE_TAG]: business });
	change(apps);
	const never = async (): Promise<never> => {
		throw new Error("not used");
	};
	const dep = deployer({
		arm: direct(CONTAINER_APPS, apps, { credential: () => "arm-token-a", stopped: () => false }), app: () => ({ subscription: "00000000-0000-4000-8000-000000000001", group: "rg-ventures", app: "" }), connector: () => "con_a", controlKey: generateKeyPairSync("ed25519").publicKey, now: () => 0,
		gitlab: async (c) => (c.operation === "commits.get" ? { id: HEAD, last_pipeline: { id: 5, status: "success" } } : c.operation === "files.raw" ? TEMPLATE : JOBS.map((name) => ({ name, status: "success" }))),
		recheck: never, deployedOf: never, called: async () => null, reviewed: never, image: async () => IMAGE, pullIdentity: PULL, record: async () => undefined,
	});
	assert.deepEqual(await dep.preview({ business, app: "venture-web", commit: HEAD }), { ok: true, revision: `venture-web--${HEAD.slice(0, 12)}` });
	return { apps, body: apps.received.filter((r) => r.method === "PATCH").map((r) => r.body)[0] as Record<string, never> };
}

test("L141: a preview changes only the first container's image and drops the start command of the one before, so the app keeps its settings, secrets, probes, size and other containers", async () => {
	const web = { name: "web", image: "old", env: [{ name: "DATABASE_URL", secretRef: "database-url" }, { name: "PUBLIC_URL", value: "https://pilot.example" }], probes: [{ type: "Liveness", httpGet: { path: "/health", port: 8080 } }], resources: { cpu: 0.5, memory: "1Gi", ephemeralStorage: "2Gi" } };
	const cache = { name: "cache", image: "mcr.microsoft.com/cache@sha256:1", resources: { cpu: 0.25, memory: "0.5Gi" } };
	const { apps, body } = await previewed((a) => (a.apps.get("venture-web")!.revisions[0]!.containers = [{ ...web, command: ["node"], args: ["-e", "0"] }, { ...cache, command: ["cached"] }]));
	const { ephemeralStorage: _, ...size } = web.resources;
	assert.deepEqual((body as { properties?: { template: unknown } }).properties!.template, { revisionSuffix: HEAD.slice(0, 12), containers: [{ ...web, image: IMAGE, resources: size }, { ...cache, command: ["cached"] }] });
	assert.deepEqual(apps.apps.get("venture-web")!.revisions.at(-1)!.containers.map((c) => c.image), [IMAGE, cache.image]);
	await assert.rejects(previewed((a) => (a.apps.get("venture-web")!.revisions[0]!.containers = [])), /names no container/);
});

test("L141: an app that cannot pull from the ventures' registry gets the pull identity beside what it has, kept from its containers, and one that can is left as it is", async () => {
	const settings = (b: Record<string, unknown>) => ({ identity: b.identity, ...((b.properties as { configuration?: object }).configuration ?? {}) });
	const mine = { registries: [{ server: "officeventures.azurecr.io", identity: PULL }], identitySettings: [{ identity: PULL, lifecycle: "None" }] };
	const held = { userAssignedIdentities: { [PULL]: {} } };
	assert.deepEqual(settings((await previewed(() => undefined)).body), { identity: { type: "UserAssigned", ...held }, ...mine });
	// An app with its own identity, another registry and an old entry for this one keeps the first two.
	const own = PULL.replace("id-ventures-pull", "id-pilot");
	const more = await previewed((a) => {
		const app = a.apps.get("venture-web")!;
		app.identity = { type: "SystemAssigned, UserAssigned", userAssignedIdentities: { [own]: {} } };
		app.registries = [{ server: "mirror.example", identity: own }, { server: "officeventures.azurecr.io", identity: "system" }];
		app.identitySettings = [{ identity: own, lifecycle: "Main" }, { identity: PULL, lifecycle: "All" }];
	});
	assert.deepEqual(settings(more.body), { identity: { type: "SystemAssigned,UserAssigned", ...held }, registries: [{ server: "mirror.example", identity: own }, ...mine.registries], identitySettings: [{ identity: own, lifecycle: "Main" }, ...mine.identitySettings] });
	assert.deepEqual(Object.keys(more.apps.apps.get("venture-web")!.identity.userAssignedIdentities), [own, PULL]);
	// Azure answers an id in its own letter case.
	const pulls = (a: FakeContainerApps) => Object.assign(a.apps.get("venture-web")!, { identity: { type: "UserAssigned", userAssignedIdentities: { [PULL.replace("resourceGroups", "resourcegroups")]: {} } }, ...structuredClone(mine) });
	assert.deepEqual(settings((await previewed(pulls)).body), { identity: undefined });
	for (const part of ["identity", "registries", "identitySettings"] as const) {
		const x = await previewed((a) => Object.assign(pulls(a), { [part]: part === "identity" ? { type: "None", userAssignedIdentities: {} } : [] }));
		assert.deepEqual(settings(x.body), { identity: { type: "UserAssigned", ...held }, ...mine }, `without its ${part}`);
	}
	// Held with the lifecycle that hands it to the containers, which is put right.
	const open = await previewed((a) => Object.assign(pulls(a), { identitySettings: [{ identity: PULL, lifecycle: "All" }] }));
	assert.deepEqual(settings(open.body), { identity: { type: "UserAssigned", ...held }, ...mine });
});
