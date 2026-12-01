// Holds, the owner stop and blockedBy() (docs/spec/03-domain-model.md#holds, docs/spec/07-security.md#the-owner-stop).
// Gate G-20: control calls blockedBy() when it issues a capability, and the executor calls it again before the
// provider call, so both check holds, stops, expiry and delegation the same way.
import type { ActionRequestId, BusinessId, ConnectorId, DecisionId, HoldId, LegalEntityId, RoleId } from "../ids.ts";
import type { Instant } from "../treasury/keys.ts";
import { ACTION_KINDS, type ActionKind, type RoleTitle } from "./kinds.ts";

export type Scope =
	| { scope: "action_class"; business: BusinessId; kind: ActionKind }
	| { scope: "connector"; connector: ConnectorId }
	// A business hold freezes every new commitment and external write except the support, refund and remediation
	// kinds it lists.
	| { scope: "business"; business: BusinessId; except: readonly ActionKind[] }
	| { scope: "entity"; entity: LegalEntityId }
	| { scope: "portfolio" };

export const HOLD_CLASSES = ["compliance", "treasury", "audit"] as const;
export type HoldClass = (typeof HOLD_CLASSES)[number];

// An active hold. `blocks` is the request it was placed on, if any: its requester can never release it.
export type Hold = Scope & { id: HoldId; class: HoldClass; blocks: ActionRequestId | null; placed_at: Instant };

// The owner stop: a hold the owner places on an action class, a business, an entity or the portfolio. Only the
// stop runbook's kinds pass it, and only the owner lifts it, with owner.resume.
export type StopScope = Exclude<Scope, { scope: "connector" }>;
export type OwnerStop = StopScope & { id: HoldId; class: "stop"; placed_at: Instant };

// Who may release each class (docs/spec/04-authority.md#routing-a-decision). The owner can release any.
export const RELEASERS: Record<HoldClass | "stop", readonly RoleTitle[]> = {
	compliance: ["compliance", "owner"],
	treasury: ["controller", "owner"],
	audit: ["owner"],
	stop: ["owner"],
};

// What blockedBy() checks: the action, and each approval it rests on with its approver.
export type Subject = {
	entity: LegalEntityId;
	business: BusinessId | null;
	kind: ActionKind;
	connector: ConnectorId | null;
	expires_at: Instant;
	approvals: readonly { decision: DecisionId; role: RoleId; expires_at: Instant }[];
};

// The guards in force: active holds and stops, and the approving roles whose delegation for the kind's permission is
// no longer active.
export type Guards = { holds: readonly Hold[]; stops: readonly OwnerStop[]; revoked: ReadonlySet<RoleId> };

export type Blocker =
	| { blocker: "hold"; hold: HoldId; class: HoldClass }
	| { blocker: "owner_stop"; hold: HoldId }
	| { blocker: "action_expired" }
	| { blocker: "approval_expired"; decision: DecisionId }
	| { blocker: "delegation_revoked"; role: RoleId };

export function covers(s: Scope, x: Pick<Subject, "entity" | "business" | "kind" | "connector">): boolean {
	switch (s.scope) {
		case "action_class":
			return s.business === x.business && s.kind === x.kind;
		case "connector":
			return s.connector === x.connector;
		case "business":
			return s.business === x.business && !s.except.includes(x.kind);
		case "entity":
			return s.entity === x.entity;
		case "portfolio":
			return true;
	}
}

// Every reason the action may not run at `now`. Empty means it may. An expiry equal to now has passed.
export function blockedBy(x: Subject, g: Guards, now: Instant): Blocker[] {
	const out: Blocker[] = [];
	const t = Date.parse(now);
	for (const s of g.stops) if (!ACTION_KINDS[x.kind].stopRunbook && covers(s, x)) out.push({ blocker: "owner_stop", hold: s.id });
	for (const h of g.holds) if (covers(h, x)) out.push({ blocker: "hold", hold: h.id, class: h.class });
	if (Date.parse(x.expires_at) <= t) out.push({ blocker: "action_expired" });
	for (const a of x.approvals) {
		if (Date.parse(a.expires_at) <= t) out.push({ blocker: "approval_expired", decision: a.decision });
		if (g.revoked.has(a.role)) out.push({ blocker: "delegation_revoked", role: a.role });
	}
	return out;
}

export type ReleaseRefusal = "not_a_releaser" | "blocked_requester";

// A hold's releaser holds `hold.release` for its class and is never the role whose request it blocks. `blocked` is
// every requester whose open request the hold covers.
export function releaseRefusal(h: { class: HoldClass | "stop" }, by: { role: RoleId; title: RoleTitle }, blocked: readonly RoleId[]): ReleaseRefusal | null {
	if (!RELEASERS[h.class].includes(by.title)) return "not_a_releaser";
	if (blocked.includes(by.role)) return "blocked_requester";
	return null;
}
