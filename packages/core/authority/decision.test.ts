import assert from "node:assert/strict";
import { test } from "node:test";
import { escalate, HOP_CAP, returnOrEscalate, route, type RouteInput } from "./decision.ts";
import { RETURNABLE_FIELDS, type ReturnableField } from "./action.ts";
import { ACTION_KINDS, type ActionKind, ROLE_TITLES } from "./kinds.ts";

const all = ROLE_TITLES;
const base: RouteInput = { kind: "purchase", requester: "worker", active: all, spend: "gm", inPattern: true };

test("Unit: a GM's own request routes to the next approver (SOD-02)", () => {
	// Treasury's routeApprover skips the requester, so a GM's $20 purchase comes back as the director.
	assert.deepEqual(route({ ...base, requester: "gm", spend: "director" }), { route: "approvers", titles: ["director"] });
	assert.deepEqual(route({ ...base, kind: "mail.send", requester: "gm" }), { route: "approvers", titles: ["director"] });
	assert.deepEqual(route({ ...base, kind: "mail.send", requester: "gm", active: ["gm", "ceo"] }), { route: "approvers", titles: ["ceo"] });
	assert.deepEqual(route({ ...base, kind: "mail.send" }), { route: "approvers", titles: ["gm"] });
	assert.deepEqual(route({ ...base, kind: "mail.send", inPattern: false }), { route: "approvers", titles: ["owner"] });
	assert.deepEqual(route({ ...base, spend: null }), { route: "owner_exception", reason: "no_approver" });
});

test("SOD-12: a card action routes to both the CEO and the Controller, and neither may request it", () => {
	assert.deepEqual(route({ ...base, kind: "card.raise_limit", requester: "gm" }), { route: "approvers", titles: ["ceo", "controller"] });
	assert.deepEqual(route({ ...base, kind: "card.raise_limit", requester: "ceo" }), { route: "refused", reason: "requester_is_fixed_approver" });
	assert.deepEqual(route({ ...base, kind: "card.create", requester: "controller" }), { route: "refused", reason: "requester_is_fixed_approver" });
});

test("SOD-01: a wind-down is the CEO's, and a correction goes to the first independent reviewer", () => {
	assert.deepEqual(route({ ...base, kind: "venture.wind_down", requester: "gm" }), { route: "approvers", titles: ["ceo"] });
	assert.deepEqual(route({ ...base, kind: "venture.release_tranche", requester: "gm" }), { route: "approvers", titles: ["ceo"] });
	assert.deepEqual(route({ ...base, kind: "ledger.correction", requester: "worker" }), { route: "approvers", titles: ["controller"] });
	assert.deepEqual(route({ ...base, kind: "ledger.correction", requester: "controller" }), { route: "approvers", titles: ["independent_reviewer"] });
	assert.deepEqual(route({ ...base, kind: "vendor.update_payment_details", requester: "gm" }), { route: "approvers", titles: ["owner"] });
});

test("Unit: a request bounced twice for the same field escalates", () => {
	assert.deepEqual(returnOrEscalate("purchase", [], ["terms"]), { kind: "return" });
	assert.deepEqual(returnOrEscalate("purchase", [["vendor"]], ["terms"]), { kind: "return" });
	assert.deepEqual(returnOrEscalate("purchase", [["vendor"], ["terms"]], ["account", "terms"]), { kind: "escalate", repeated: ["terms"] });
	assert.deepEqual(returnOrEscalate("purchase", [["terms"], ["vendor"]], ["terms"]), { kind: "escalate", repeated: ["terms"] }, "any earlier return counts, not only the latest");
});

test("Unit: a kind with fixed approvers never escalates, and a field returned twice rejects it back to its requester", () => {
	const fixed = (Object.keys(ACTION_KINDS) as ActionKind[]).filter((k) => ACTION_KINDS[k].approval.mode === "all");
	for (const kind of ["card.create", "card.raise_limit", "card.unfreeze", "venture.wind_down"] as const) assert.ok(fixed.includes(kind), kind);
	for (const kind of fixed) {
		const field = RETURNABLE_FIELDS[kind][0] as ReturnableField;
		// gitlab.create_project's draft names only its business, so expires_at is the one field it can return.
		const again: ReturnableField[] = field === "expires_at" ? [field] : ["expires_at", field];
		for (const from of ["ceo", "controller", "owner"] as const) assert.deepEqual(escalate(kind, 1, from, "gm", all), { route: "refused", reason: "fixed_approver" }, `${kind} from ${from}`);
		assert.deepEqual(returnOrEscalate(kind, [], [field]), { kind: "return" });
		assert.deepEqual(returnOrEscalate(kind, [[field]], again), { kind: "reject", reason: "returned_twice", repeated: [field] }, kind);
		assert.deepEqual(returnOrEscalate(kind, [[field], ["expires_at"]], [field]), { kind: "reject", reason: "returned_twice", repeated: [field] }, `${kind}: a field returned two returns ago`);
	}
	// A kind whose approver is routed, or picked from a list that ends at the owner, still escalates.
	assert.deepEqual(escalate("ledger.correction", 1, "controller", "worker", all), { route: "owner_exception", reason: "reached_owner" });
	assert.deepEqual(returnOrEscalate("ledger.correction", [["entry"]], ["entry"]), { kind: "escalate", repeated: ["entry"] });
});

test("Unit: a request at the hop cap becomes an owner exception", () => {
	assert.equal(HOP_CAP, 4);
	assert.deepEqual(escalate("purchase", 1, "gm", "worker", all), { route: "approvers", titles: ["director"] });
	assert.deepEqual(escalate("purchase", 2, "director", "worker", all), { route: "approvers", titles: ["ceo"] });
	assert.deepEqual(escalate("purchase", 3, "ceo", "worker", all), { route: "owner_exception", reason: "hop_cap" });
	assert.deepEqual(escalate("purchase", 1, "ceo", "worker", all), { route: "owner_exception", reason: "reached_owner" });
	assert.deepEqual(escalate("purchase", 1, "gm", "worker", ["gm", "ceo"]), { route: "approvers", titles: ["ceo"] }, "an inactive director collapses upward");
	// The owner answers. Nothing escalates past the owner or the cap, so no hop goes past 4.
	assert.deepEqual(escalate("purchase", HOP_CAP, "owner", "worker", all), { route: "refused", reason: "owner_must_answer" });
	assert.deepEqual(escalate("purchase", 1, "owner", "worker", all), { route: "refused", reason: "owner_must_answer" }, "a request routed to the owner");
	assert.deepEqual(escalate("purchase", HOP_CAP, "ceo", "worker", all), { route: "refused", reason: "owner_must_answer" });
});

test("SOD-08: a connector author cannot grant its own production scopes: a scope grant never routes to its requester", () => {
	for (const kind of ["connector.grant_scope", "connector.set_data_classes"] as const)
		for (const requester of ["gm", "director", "ceo", "platform_lead", "worker"] as const) {
			const r = route({ ...base, kind, requester });
			assert.ok(r.route === "approvers" && !r.titles.includes(requester), `${kind} by ${requester}: ${JSON.stringify(r)}`);
		}
});
