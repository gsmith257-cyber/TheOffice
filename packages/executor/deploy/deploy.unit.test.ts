// Build plan PR-12e's `fixes` read against GitLab's documented merge request fields (doc/api/merge_requests.md and
// doc/user/project/merge_requests/methods, read 12 December 2026): `merge_commit_sha` is null until merged and for a
// fast-forward merge, which creates no merge commit; `squash_commit_sha` is empty until merged and set when the merge
// squashed; `sha` is the source branch's head. The commit compared with the release commit is the one the merge put
// on the target branch.
//   node --test packages/executor/deploy/deploy.unit.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import type { BusinessId } from "../../core/ids.ts";
import type { Call } from "../connector.ts";
import { deployer, type Recorded } from "./deploy.ts";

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
