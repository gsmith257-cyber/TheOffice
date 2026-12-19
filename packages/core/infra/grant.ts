// The `infra` grant (docs/spec/04-authority.md#permission-kinds): after treasury reserves an approved plan's cost, a
// GM or a director delegates the plan to a named worker, and for company hosting the CEO does. The grant is scoped to
// exactly the plan's region and resources, with an expiry, and it is the only infrastructure permission a worker gets.
import type { BusinessId, ChangePlanId, RoleId } from "../ids.ts";
import { canonical, type Digest } from "../authority/digest.ts";
import type { Blocker } from "../authority/hold.ts";
import type { RoleTitle } from "../authority/kinds.ts";
import type { Instant } from "../treasury/keys.ts";
import type { RecheckResult } from "../treasury/treasury.ts";
import type { Actor, Change, ChangePlan, PlannedResource, PlanState, ResourceId, TemplateRef } from "./plan.ts";

export type Scope = { region: string; resources: readonly PlannedResource[] };

export type InfraGrant = {
	plan: ChangePlanId;
	digest: Digest;
	worker: RoleId;
	scope: Scope;
	issued_by: RoleId;
	issued_at: Instant;
	expires_at: Instant;
};

export type Issuer = Actor & { business: BusinessId | null };

export type GrantRefusal = "not_reserved" | "other_plan" | "wrong_issuer" | "not_a_worker" | "scope_not_plan" | "bad_expiry";

const ms = (i: Instant) => Date.parse(i);
const key = (r: PlannedResource) => canonical(r);

// A venture's plan: its GM, or a director, or the CEO while no director is active (an inactive role collapses
// upward, docs/spec/04-authority.md#roles-at-launch). Company hosting: the CEO only.
function mayIssue(plan: ChangePlan, by: Issuer, active: readonly RoleTitle[]): boolean {
	if (plan.body.business === null) return by.title === "ceo";
	if (by.title === "gm") return by.business === plan.body.business;
	return by.title === "director" || (by.title === "ceo" && !active.includes("director"));
}

export function grantRefusal(plan: ChangePlan, state: PlanState, by: Issuer, worker: Actor, g: InfraGrant, active: readonly RoleTitle[]): GrantRefusal | null {
	if (state !== "reserved") return "not_reserved";
	if (g.plan !== plan.id || g.digest !== plan.digest) return "other_plan";
	if (g.issued_by !== by.role || !mayIssue(plan, by, active)) return "wrong_issuer";
	if (g.worker !== worker.role || worker.title !== "worker") return "not_a_worker";
	const want = new Set(plan.body.resources.map(key));
	if (g.scope.region !== plan.body.region || g.scope.resources.length !== want.size || !g.scope.resources.every((r) => want.has(key(r)))) return "scope_not_plan";
	if (!(ms(g.issued_at) < ms(g.expires_at) && ms(g.expires_at) <= ms(plan.body.expires_at))) return "bad_expiry";
	return null;
}

// What a worker asks the executor to do to one resource.
export type Target = { resource: ResourceId; change: Change; size: string };
export type ChangeRefusal = "no_delegation" | "outside_plan" | "change_not_planned";

// A worker may change a resource only under a live grant of its own whose scope lists that resource with that change
// and size.
export function changeRefusal(worker: RoleId, t: Target, grants: readonly InfraGrant[], now: Instant): { ok: true; grant: InfraGrant } | { ok: false; reason: ChangeRefusal } {
	const live = grants.filter((g) => g.worker === worker && ms(g.issued_at) <= ms(now) && ms(now) < ms(g.expires_at));
	if (!live.length) return { ok: false, reason: "no_delegation" };
	const listing = live.filter((g) => g.scope.resources.some((r) => r.id === t.resource));
	if (!listing.length) return { ok: false, reason: "outside_plan" };
	const grant = listing.find((g) => g.scope.resources.some((r) => r.id === t.resource && r.change === t.change && r.size === t.size));
	return grant ? { ok: true, grant } : { ok: false, reason: "change_not_planned" };
}

// The executor's boundary to the provider. A real applier calls Azure Resource Manager under the executor's identity
// (packages/executor/infra/applier.ts); tests pass a fake.
// The template the change deploys: the plan resource's library reference, with the template's JSON that control read
// from that library version. The executor deploys it only when the JSON hashes to the reference's SHA-256. Null for a
// resource that names no template, which makes no provider call.
export type CallTemplate = TemplateRef & { body: Readonly<Record<string, unknown>> };
export type ApplyCall = Target & { region: string; idempotency_key: string; template: CallTemplate | null };
// Why control's check at the provider call stopped a change: authority.blockers and treasury's recheck again, on a plan
// still delegated.
export type Refused = { reason: "blocked"; blockers: Blocker[] } | { reason: "recheck_failed"; recheck: RecheckResult } | { reason: "no_delegation" };
// That check, at `at`: the time of the call by the applier's clock. A fake with no clock leaves it out, and the check
// runs at apply's own time. Null lets the call go.
export type Recheck = (at?: Instant) => Promise<Refused | null>;
export type Applied = { receipt: string; outcome: "succeeded" | "failed" } | { outcome: "refused"; refused: Refused };
export interface Applier {
	// The applier runs `recheck` before each provider call that changes anything, and answers `refused` only when it
	// sent nothing.
	apply(call: ApplyCall, recheck: Recheck): Promise<Applied>;
}

export type ApplyResult = { ok: true; plan: ChangePlanId; grant: InfraGrant; applied: Applied } | { ok: false; reason: ChangeRefusal };

// The one way to reach an applier: the change check first, so a change no grant covers never reaches the provider.
// The idempotency key names the plan, the resource and the change, so a retry repeats the same operation. `body` is the
// JSON of the template the grant's resource names, as control read it from the library.
export const callOf = (grant: InfraGrant, t: Target, body: Readonly<Record<string, unknown>> | null): ApplyCall => {
	const ref = grant.scope.resources.find((r) => r.id === t.resource)?.template;
	return { ...t, region: grant.scope.region, idempotency_key: `${grant.plan}:${t.resource}:${t.change}`, template: ref && body ? { ...ref, body } : null };
};

export async function applyChange(applier: Applier, worker: RoleId, t: Target, grants: readonly InfraGrant[], now: Instant, recheck: Recheck, body: Readonly<Record<string, unknown>> | null = null): Promise<ApplyResult> {
	const c = changeRefusal(worker, t, grants, now);
	if (!c.ok) return c;
	const applied = await applier.apply(callOf(c.grant, t, body), recheck);
	return { ok: true, plan: c.grant.plan, grant: c.grant, applied };
}
