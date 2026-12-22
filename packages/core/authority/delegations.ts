// What the owner delegates to each title: the permission kinds its decisions need, and the document that says so
// (docs/spec/04-authority.md#what-the-owner-delegates). A role without a delegation decides nothing of that kind, so
// the requests routed to it wait.
import { type LegalEntityId, type RoleId } from "../ids.ts";
import { PERMISSION_KINDS, type PermissionKind, type RoleTitle } from "./kinds.ts";

const MANAGER = ["spend", "data", "scope", "staff", "infra"] as const;
const DECIDES: Partial<Record<RoleTitle, readonly PermissionKind[]>> = {
	ceo: MANAGER,
	director: MANAGER,
	gm: MANAGER,
	// Card actions and ledger corrections, and its vote on the review board.
	controller: ["spend", "infra"],
	// A ledger correction the Controller asks for, its vote on the review board, and the code items it reviews.
	independent_reviewer: ["spend", "infra"],
	// Its vote on the review board, and the code items it reviews.
	platform_lead: ["infra"],
};
// A hired designer reviews the library's design items, and approving one also decides its publish.
export const needs = (title: RoleTitle, skill: string | null): readonly PermissionKind[] => DECIDES[title] ?? (title === "worker" && skill === "designer" ? ["infra"] : []);

export type Delegation = { kind: PermissionKind; limits: Record<string, never>; revoked: boolean; role: RoleId; scope: { entity: LegalEntityId }; version: number };
export const DELEGATION_KEYS = ["kind", "limits", "revoked", "role", "scope", "version"] as const;
// One signature over several delegations of one entity.
export const DELEGATIONS_KEYS = ["delegations", "entity"] as const;

export const delegation = (x: { entity: LegalEntityId; role: RoleId; kind: PermissionKind; version: number; revoked: boolean }): Delegation => ({
	kind: x.kind,
	limits: {},
	revoked: x.revoked,
	role: x.role,
	scope: { entity: x.entity },
	version: x.version,
});

// The delegations a signed body holds, or null when one is malformed. Only the owner changes policy, so none delegates
// it. No code reads a limit, so a document that names one is refused rather than taken without it.
export function parseDelegations(raw: unknown): Delegation[] | null {
	if (!Array.isArray(raw) || !raw.length) return null;
	const seen = new Set<string>();
	for (const d of raw as Partial<Delegation>[]) {
		if (typeof d !== "object" || d === null || Object.keys(d).sort().join() !== DELEGATION_KEYS.join()) return null;
		const { kind, limits, revoked, role, scope, version } = d as Delegation;
		if (typeof role !== "string" || typeof revoked !== "boolean" || !Number.isInteger(version) || version < 1) return null;
		if (!(PERMISSION_KINDS as readonly unknown[]).includes(kind) || kind === "policy") return null;
		if (JSON.stringify(limits) !== "{}" || typeof scope !== "object" || scope === null || Object.keys(scope).join() !== "entity") return null;
		if (seen.has(`${role} ${kind}`)) return null;
		seen.add(`${role} ${kind}`);
	}
	return raw as Delegation[];
}
