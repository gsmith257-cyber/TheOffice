import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActionRequestId, BusinessId, ConnectorId, DecisionId, HoldId, LegalEntityId, RoleId } from "../ids.ts";
import type { Instant } from "../treasury/keys.ts";
import { blockedBy, type Guards, type Hold, type OwnerStop, releaseRefusal, type Scope, type Subject } from "./hold.ts";

const E = "ent_01JDQ0000000000000000000AA" as LegalEntityId;
const B = "biz_01JDQ0000000000000000000AA" as BusinessId;
const B2 = "biz_01JDQ0000000000000000000AB" as BusinessId;
const CON = "con_01JDQ0000000000000000000AA" as ConnectorId;
const DEC = "dec_01JDQ0000000000000000000AA" as DecisionId;
const GM = "role_01JDQ0000000000000000000AA" as RoleId;
const CEO = "role_01JDQ0000000000000000000AB" as RoleId;
const NOW = "2026-12-01T00:00:00.000Z" as Instant;
const LATER = "2026-12-02T00:00:00.000Z" as Instant;
const H = "hold_01JDQ0000000000000000000AA" as HoldId;

const subject: Subject = { entity: E, business: B, kind: "purchase", connector: CON, expires_at: LATER, approvals: [{ decision: DEC, role: CEO, expires_at: LATER }] };
const none: Guards = { holds: [], stops: [], revoked: new Set() };
const hold = (s: Scope): Hold => ({ ...s, id: H, class: "compliance", blocks: null, placed_at: NOW });
const stop = (s: Exclude<Scope, { scope: "connector" }>): OwnerStop => ({ ...s, id: H, class: "stop", placed_at: NOW });

const SCOPES: Scope[] = [
	{ scope: "action_class", business: B, kind: "purchase" },
	{ scope: "connector", connector: CON },
	{ scope: "business", business: B, except: ["refund"] },
	{ scope: "entity", entity: E },
	{ scope: "portfolio" },
];

test("G-20: every hold scope and every stop scope blocks an action it covers", () => {
	assert.deepEqual(blockedBy(subject, none, NOW), []);
	for (const s of SCOPES) {
		assert.deepEqual(blockedBy(subject, { ...none, holds: [hold(s)] }, NOW), [{ blocker: "hold", hold: H, class: "compliance" }], s.scope);
		if (s.scope !== "connector") assert.deepEqual(blockedBy(subject, { ...none, stops: [stop(s)] }, NOW), [{ blocker: "owner_stop", hold: H }], s.scope);
	}
});

test("G-20: a hold or stop on something else blocks nothing, a business hold spares the kinds it lists, and the stop runbook passes a stop", () => {
	const elsewhere: Scope[] = [{ scope: "action_class", business: B, kind: "refund" }, { scope: "action_class", business: B2, kind: "purchase" }, { scope: "business", business: B2, except: [] }, { scope: "entity", entity: "ent_01JDQ0000000000000000000AB" as LegalEntityId }];
	for (const s of elsewhere) assert.deepEqual(blockedBy(subject, { ...none, holds: [hold(s)] }, NOW), [], JSON.stringify(s));
	assert.deepEqual(blockedBy({ ...subject, kind: "refund" }, { ...none, holds: [hold({ scope: "business", business: B, except: ["refund"] })] }, NOW), []);
	const runbook = { ...subject, kind: "billing.pause" as const };
	assert.deepEqual(blockedBy(runbook, { ...none, stops: [stop({ scope: "portfolio" })] }, NOW), []);
	assert.deepEqual(blockedBy(runbook, { ...none, holds: [hold({ scope: "portfolio" })] }, NOW), [{ blocker: "hold", hold: H, class: "compliance" }]);
});

test("G-20: a call no action request covers: every stop in scope blocks it, a business or entity hold blocks only a write, and it never expires", () => {
	const call = (kind: "read" | "write"): Subject => ({ ...subject, kind, expires_at: null, approvals: [] });
	const blocked = (x: Subject, g: Partial<Guards>) => blockedBy(x, { ...none, ...g }, LATER).length > 0;
	for (const s of SCOPES) {
		if (s.scope !== "connector") for (const kind of ["read", "write"] as const) assert.equal(blocked(call(kind), { stops: [stop(s)] }), s.scope !== "action_class", `${s.scope} stop, ${kind}`);
		assert.equal(blocked(call("write"), { holds: [hold(s)] }), s.scope !== "action_class", `${s.scope} hold, write`);
		assert.equal(blocked(call("read"), { holds: [hold(s)] }), s.scope === "connector" || s.scope === "portfolio", `${s.scope} hold, read`);
	}
	assert.deepEqual(blockedBy(call("write"), none, LATER), []);
});

test("G-20: an expired approval, an expired action and a revoked delegation block", () => {
	assert.deepEqual(blockedBy(subject, none, LATER), [{ blocker: "action_expired" }, { blocker: "approval_expired", decision: DEC }]);
	assert.deepEqual(blockedBy(subject, { ...none, revoked: new Set([CEO]) }, NOW), [{ blocker: "delegation_revoked", role: CEO }]);
});

test("Unit: the triggering role cannot release a hold (SOD-03)", () => {
	const q = "req_01JDQ0000000000000000000AA" as ActionRequestId;
	const h = { ...hold({ scope: "action_class", business: B, kind: "purchase" }), blocks: q };
	assert.equal(releaseRefusal(h, { role: GM, title: "compliance" }, [GM]), "blocked_requester");
	assert.equal(releaseRefusal(h, { role: CEO, title: "compliance" }, [GM]), null);
	assert.equal(releaseRefusal({ class: "treasury" }, { role: CEO, title: "compliance" }, []), "not_a_releaser");
	assert.equal(releaseRefusal({ class: "audit" }, { role: CEO, title: "controller" }, []), "not_a_releaser");
	assert.equal(releaseRefusal({ class: "stop" }, { role: CEO, title: "ceo" }, []), "not_a_releaser");
});
