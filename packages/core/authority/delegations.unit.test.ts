// What the owner delegates to each title (docs/spec/04-authority.md#what-the-owner-delegates, L132).
import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../ids.ts";
import { delegation, needs, parseDelegations } from "./delegations.ts";
import { ACTION_KINDS, type ActionKind } from "./kinds.ts";

test("every title an action kind's approval can fall to needs that kind's permission, so the owner is asked for it", () => {
	const missing: string[] = [];
	for (const [kind, rule] of Object.entries(ACTION_KINDS) as [ActionKind, (typeof ACTION_KINDS)[ActionKind]][]) {
		const titles = rule.approval.mode === "routed" ? (["gm", "director", "ceo"] as const) : rule.approval.titles;
		for (const t of titles) if (t !== "owner" && !needs(t, null).includes(rule.permission)) missing.push(`${kind}: ${t} needs ${rule.permission}`);
	}
	assert.deepEqual(missing, []);
	assert.deepEqual([needs("worker", "designer"), needs("worker", "developer"), needs("qa", "qa"), needs("owner", null)], [["infra"], [], [], []]);
});

test("a signed body is taken whole or not at all: no unknown kind, no policy, no limit, no scope past the entity, and no role and kind twice", () => {
	const d = delegation({ entity: newId("legal_entity"), role: newId("role"), kind: "spend", version: 1, revoked: false });
	assert.deepEqual(parseDelegations([d, { ...d, kind: "infra" }]), [d, { ...d, kind: "infra" }]);
	for (const bad of [null, [], {}, [d, d], [null], [{ ...d, kind: "policy" }], [{ ...d, kind: "travel" }], [{ ...d, limits: { max_cents: 1 } }], [{ ...d, limits: null }], [{ ...d, scope: {} }], [{ ...d, scope: { ...d.scope, business: "x" } }], [{ ...d, version: 0 }], [{ ...d, version: 1.5 }], [{ ...d, revoked: "no" }], [{ ...d, role: 7 }], [{ ...d, note: "x" }]])
		assert.equal(parseDelegations(bad), null, JSON.stringify(bad));
});
