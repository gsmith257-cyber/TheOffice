// Capabilities, challenges, citations and the owner decisions record.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ActionRequestId, CapabilityId, LegalEntityId, MemoryClaimId, RoleId } from "../ids.ts";
import type { Instant } from "../treasury/keys.ts";
import { type CapabilityPayload, signCapability, verifyCapability } from "./capability.ts";
import { type Challenge, challengeRefusal, requiresChallenge } from "./challenge.ts";
import { isCurrentClaim } from "./citation.ts";
import type { Digest } from "./digest.ts";
import { type IsoDay, OWNER_DECISION_IDS, type OwnerDecisions, parseOwnerDecisions, startRefusals, undefinedOwnerDecisionIds, verifyOwnerDecisions } from "./owner-decisions.ts";
import { signDocument } from "./signed.ts";

const at = (s: string) => s as Instant;
const keys = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");

const payload: CapabilityPayload = {
	capability: "cap_01JDQ0000000000000000000AA" as CapabilityId,
	request: "req_01JDQ0000000000000000000AA" as ActionRequestId,
	digest: "a".repeat(64) as Digest,
	kind: "purchase",
	entity: "ent_01JDQ0000000000000000000AA" as LegalEntityId,
	business: null,
	reservation: null,
	nonce: "n-1",
	idempotency_key: "req_01JDQ0000000000000000000AA",
	issued_at: at("2026-12-01T00:00:00.000Z"),
	expires_at: at("2026-12-01T00:10:00.000Z"),
};

test("G-20: a capability lives at most 10 minutes, and a tampered or foreign one fails", () => {
	const c = signCapability(payload, keys.privateKey);
	assert.deepEqual(verifyCapability(c, keys.publicKey, at("2026-12-01T00:05:00.000Z")), { ok: true, value: payload });
	assert.equal(verifyCapability(c, keys.publicKey, at("2026-12-01T00:10:00.000Z")).reason, "expired");
	assert.equal(verifyCapability({ ...c, payload: { ...payload, digest: "b".repeat(64) as Digest } }, keys.publicKey, payload.issued_at).reason, "bad_signature");
	assert.equal(verifyCapability(c, other.publicKey, payload.issued_at).reason, "bad_signature");
	assert.throws(() => signCapability({ ...payload, expires_at: at("2026-12-01T00:10:00.001Z") }, keys.privateKey), /at most 10 minutes/);
});

const policy = { funding_share_of_limit_basis_bps: 2500, wind_down: true, connector_data_class_change: true };
const PROPOSER = "role_01JDQ0000000000000000000AA" as RoleId;
const CEO = "role_01JDQ0000000000000000000AB" as RoleId;
const REVIEWER = "role_01JDQ0000000000000000000AC" as RoleId;
const challenge: Challenge = { challenger: REVIEWER, evidence_at: at("2026-12-01T00:00:00.000Z"), conclusion_at: at("2026-12-01T01:00:00.000Z"), challenger_route: "route-b", proposer_route: "route-a", routes_available: 2, changed_outcome: false };

test("G-28: a wind-down and a connector data-class change are material, and a purchase is not", () => {
	const lb = 40_000 as never;
	assert.equal(requiresChallenge({ kind: "venture.wind_down", amount_cents: null, limit_basis_cents: lb }, policy), true);
	// A quarter of the $400 limit basis is not material, and a cent more is.
	for (const [amount, material] of [[10_000, false], [10_001, true]] as const)
		assert.equal(requiresChallenge({ kind: "venture.release_tranche", amount_cents: amount as never, limit_basis_cents: lb }, policy), material, `a tranche of ${amount}`);
	assert.equal(requiresChallenge({ kind: "connector.set_data_classes", amount_cents: null, limit_basis_cents: lb }, policy), true);
	assert.equal(requiresChallenge({ kind: "purchase", amount_cents: 1_000_000 as never, limit_basis_cents: lb }, policy), false);
	assert.equal(requiresChallenge({ kind: "venture.wind_down", amount_cents: null, limit_basis_cents: lb }, { ...policy, wind_down: false }), false);
});

test("G-28: a wind-down with no challenge, or one the proposer challenged, is refused", () => {
	assert.equal(challengeRefusal(challenge, PROPOSER, CEO), null);
	assert.equal(challengeRefusal(null, PROPOSER, CEO), "challenge_missing");
	assert.equal(challengeRefusal({ ...challenge, challenger: PROPOSER }, PROPOSER, CEO), "challenger_is_proposer");
	assert.equal(challengeRefusal({ ...challenge, challenger: CEO }, PROPOSER, CEO), "challenger_is_approver");
	assert.equal(challengeRefusal({ ...challenge, evidence_at: challenge.conclusion_at }, PROPOSER, CEO), "evidence_after_conclusion");
	assert.equal(challengeRefusal({ ...challenge, challenger_route: "route-a" }, PROPOSER, CEO), "same_route");
	assert.equal(challengeRefusal({ ...challenge, challenger_route: "route-a", routes_available: 1 }, PROPOSER, CEO), null);
});

test("G-29: only a verified claim inside its review date is current", () => {
	const id = "clm_01JDQ0000000000000000000AA" as MemoryClaimId;
	const now = at("2026-12-01T00:00:00.000Z");
	assert.equal(isCurrentClaim({ id, status: "verified", review_by: at("2026-12-02T00:00:00.000Z") }, now), true);
	assert.equal(isCurrentClaim({ id, status: "verified", review_by: at("2026-11-30T00:00:00.000Z") }, now), false, "expired yesterday");
	assert.equal(isCurrentClaim({ id, status: "contested", review_by: at("2026-12-02T00:00:00.000Z") }, now), false);
	assert.equal(isCurrentClaim(undefined, now), false);
});

const day = (s: string) => s as IsoDay;
const allDecided = (review_on = "2027-11-30"): OwnerDecisions =>
	Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: `the charter's answer to ${id}`, decided_on: day("2026-11-30"), review_on: day(review_on) }]));

test("G-31: starting production with O-7 unset exits with owner_decision_missing:O-7", () => {
	const { "O-7": _, ...rest } = allDecided();
	const text = signDocument({ editor: "owner", effective_at: "2026-11-30T00:00:00Z", decisions: rest }, keys.privateKey);
	const signed = verifyOwnerDecisions(text, { key: keys.publicKey, passkeys: [] });
	assert.ok(signed.ok);
	assert.deepEqual(startRefusals(signed.value.decisions, day("2026-12-01")), ["owner_decision_missing:O-7"]);
	assert.deepEqual(startRefusals(allDecided("2026-12-01"), day("2026-12-01")).length, 22, "every decision past its review date");
	assert.deepEqual(startRefusals(allDecided(), day("2026-12-01")), []);
	assert.equal(verifyOwnerDecisions(text, { key: other.publicKey, passkeys: [] }).ok, false, "signed by someone else");
	assert.equal(verifyOwnerDecisions(text.replace("O-8", "O-9"), { key: keys.publicKey, passkeys: [] }).ok, false);
});

function* markdown(dir: string): Generator<string> {
	for (const f of readdirSync(dir)) {
		const p = join(dir, f);
		if (statSync(p).isDirectory()) yield* markdown(p);
		else if (f.endsWith(".md")) yield p;
	}
}

test("G-31: the docs cite only owner decision ids the record defines", () => {
	const root = new URL("../../../", import.meta.url).pathname;
	const bad = [...markdown(join(root, "docs")), ...markdown(join(root, "roles")), join(root, "AGENTS.md")].flatMap((f) => undefinedOwnerDecisionIds(readFileSync(f, "utf8")).map((id) => `${f}: ${id}`));
	assert.deepEqual(bad, []);
	assert.deepEqual(undefinedOwnerDecisionIds("under O-12, O-22 and O-23, not CO-2"), ["O-23"]);
});

test("G-31: a record of O-1 to O-21 alone refuses production start for O-22, G-18's owner-capital limits", () => {
	const upToO21 = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`O-${i + 1}`, { answer: "decided", decided_on: day("2026-11-30"), review_on: day("2027-11-30") }]));
	const parsed = parseOwnerDecisions(upToO21);
	assert.ok(parsed.ok);
	assert.deepEqual(startRefusals(parsed.value, day("2026-12-17")), ["owner_decision_missing:O-22"]);
});
