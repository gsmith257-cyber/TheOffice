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
		recheck: never, deployedOf: never, called: never, record: async (r) => void recorded.push(r),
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
		recheck: seam("recheck"), deployedOf: seam("deployedOf"), called: seam("called"), record: seam("record"),
	});
	const commit = "c".repeat(40);
	const a = { kind: "deploy.release", entity: "ent_a" as LegalEntityId, business, expires_at: new Date(now + 86_400_000).toISOString() as Instant, commit, app: "venture-web", image: "registry.office.internal/venture:c", rollback: "venture-web--base", fixes: [], revision: `venture-web--${commit.slice(0, 12)}`, pipeline: 1, preview_check: "pck_a" } as unknown as ActionOf<"deploy.release">;
	const payload = { capability: "cap_a" as CapabilityId, request: "req_a" as ActionRequestId, digest: digestOf(a), kind: "deploy.release" as const, entity: a.entity, business, reservation: null, nonce: "n".repeat(32), idempotency_key: "req_a", issued_at: new Date(now).toISOString() as Instant, expires_at: new Date(now + 9 * 60_000).toISOString() as Instant };
	const settle = (p: Promise<{ ok: boolean; reason?: string }>) => p.then((d) => (d.ok ? "ok" : d.reason), (e: Error) => e.message);
	const preview = await settle(dep.preview({ business, app: "venture-web", commit, image: a.image }));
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
