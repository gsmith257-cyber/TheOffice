// Gate G-19: one registry of action kinds, and the rules that read it. docs/spec/04-authority.md.
// Migration 0007 writes the same rows to the action_kind table, and kinds.test.ts compares the two.

export const ROLE_TITLES = ["owner", "ceo", "director", "research_lead", "gm", "worker", "controller", "compliance", "independent_reviewer", "platform_lead", "qa"] as const;
export type RoleTitle = (typeof ROLE_TITLES)[number];

export const PERMISSION_KINDS = ["spend", "data", "scope", "hold.release", "policy", "consult", "infra", "staff"] as const;
export type PermissionKind = (typeof PERMISSION_KINDS)[number];

// The data-flow table's classes.
export const DATA_CLASSES = ["public", "business_internal", "customer_personal", "payment_reference", "secrets", "owner_private", "agent_transcript"] as const;
export type DataClass = (typeof DATA_CLASSES)[number];

// How money moves. A bank transfer is an owner-only act, so no action kind may name it (checkRegistry).
export const RAILS = ["card", "processor_refund", "bank_transfer"] as const;
export type Rail = (typeof RAILS)[number];

// Who approves. `routed`: the routing rules in route.ts pick one approver. `all`: every title signs, and none may
// request it. `first`: the first title on the list that is not the requester's signs.
export type Approval = { mode: "routed" } | { mode: "all"; titles: readonly [RoleTitle, ...RoleTitle[]] } | { mode: "first"; titles: readonly [RoleTitle, ...RoleTitle[]] };

// Which materiality rule of the `challenge` policy section applies (G-28).
export type ChallengeRule = "funding" | "wind_down" | "connector_data_class_change";

export interface KindRule {
	permission: PermissionKind;
	data: readonly DataClass[];
	// An internal kind records a decision and has no external effect, so it gets no capability.
	effect: "external" | "internal";
	standingCover: boolean;
	approval: Approval;
	// A stop runbook kind runs under an owner stop. A runbook kind is several calls its adapter plans in rounds.
	stopRunbook: boolean;
	runbook: boolean;
	rail: Rail | null;
	challenge: ChallengeRule | null;
}

const kind = (k: Partial<KindRule> & Pick<KindRule, "permission">): KindRule => ({
	data: [],
	effect: "external",
	standingCover: false,
	approval: { mode: "routed" },
	stopRunbook: false,
	runbook: false,
	rail: null,
	challenge: null,
	...k,
});

const CARD = { mode: "all", titles: ["ceo", "controller"] } as const;
const OWNER = { mode: "all", titles: ["owner"] } as const;

export const ACTION_KINDS = {
	purchase: kind({ permission: "spend", data: ["business_internal"], standingCover: true, rail: "card" }),
	refund: kind({ permission: "spend", data: ["payment_reference"], standingCover: true, rail: "processor_refund" }),
	"mail.send": kind({ permission: "data", data: ["customer_personal", "business_internal"], standingCover: true }),
	"connector.grant_scope": kind({ permission: "scope", data: ["business_internal"] }),
	"connector.set_data_classes": kind({ permission: "scope", data: ["customer_personal"], challenge: "connector_data_class_change" }),
	// G-23: a payee change is the owner's alone, and no standing authorization covers it.
	"vendor.update_payment_details": kind({ permission: "spend", effect: "internal", approval: OWNER }),
	// G-57: a card action needs both the CEO and the Controller.
	"card.create": kind({ permission: "spend", approval: CARD }),
	"card.raise_limit": kind({ permission: "spend", approval: CARD }),
	"card.unfreeze": kind({ permission: "spend", approval: CARD }),
	// The stop runbook: the only capabilities the executor accepts under an owner stop.
	"billing.pause": kind({ permission: "data", data: ["customer_personal"], approval: OWNER, stopRunbook: true, runbook: true }),
	"ads.pause": kind({ permission: "spend", approval: OWNER, stopRunbook: true, runbook: true }),
	"mail.cancel_scheduled": kind({ permission: "data", data: ["customer_personal"], approval: OWNER, stopRunbook: true, runbook: true }),
	// docs/spec/05-treasury.md#ledger: an independent role reviews a correction.
	"ledger.correction": kind({ permission: "spend", effect: "internal", approval: { mode: "first", titles: ["controller", "independent_reviewer", "owner"] } }),
	// A wind-down is the CEO's, after an independent challenge.
	"venture.wind_down": kind({ permission: "spend", effect: "internal", approval: { mode: "all", titles: ["ceo"] }, challenge: "wind_down" }),
	// L149: an operating venture's next tranche. Its GM asks for an amount with its use and stop condition, and the CEO
	// decides it on the latest capital memo, after a challenge when the amount is material
	// (docs/spec/10-research-and-ventures.md#the-next-tranche).
	"venture.release_tranche": kind({ permission: "spend", effect: "internal", approval: { mode: "all", titles: ["ceo"] }, challenge: "funding" }),
	// owner.resume opens it for each billing pause a stop left: it restarts charges, so the owner approves it, and a
	// stop still in force blocks it (docs/spec/07-security.md#the-owner-stop).
	"billing.resume": kind({ permission: "data", data: ["customer_personal"], approval: OWNER, runbook: true }),
	// G-55: an approved change plan's cost. Its spend approver is routed by the amount treasury reserves and decides
	// under its `spend` delegation, as a purchase's does (decision D3). The review board's votes and the infra grant
	// are `infra`, a separate approval control checks before it reserves
	// (docs/spec/16-objectives-and-delivery.md#infrastructure-changes).
	"infra.change": kind({ permission: "spend" }),
	// PR-12c: a staffing request beyond the hiring manager's own allowance. control files it with its StaffingFacts and
	// routes it to the director, the CEO, or the owner as a policy change (docs/spec/06-agents-and-models.md#who-decides-a-hire).
	"staffing.request": kind({ permission: "staff", effect: "internal" }),
	// PR-12e, G-60: a release, approved by the venture's GM. control refuses it unless CI is green on the release commit,
	// QA passed it on a preview environment, no S1 or S2 ticket is open in the venture and it names its rollback
	// (release.ts); the executor deploys it (packages/executor/deploy).
	"deploy.release": kind({ permission: "infra", data: ["business_internal"], approval: { mode: "all", titles: ["gm"] } }),
	// G-23: a customer's new contact, recorded pending until the customer confirms it through the old one
	// (docs/spec/04-authority.md#data-flow-table). control writes customer_contact itself, so it has no capability.
	"customer.change_contact": kind({ permission: "data", data: ["customer_personal"], effect: "internal" }),
	// Batch 6, A14: the venture's private project on the internal GitLab, with its project runner, approved by the
	// venture's GM (docs/spec/18-venture-infrastructure.md#three-ways-to-get-something). Its execution installs the CI
	// template with the license exceptions the action carries (A12).
	"gitlab.create_project": kind({ permission: "infra", data: ["business_internal"], approval: { mode: "all", titles: ["gm"] } }),
	// Batch 6, B3: a design or code version's protected tag in the library group. control records the request in the
	// transaction that approves the version, decided by that version's reviewer, whose title varies by the item's kind
	// (docs/spec/19-company-library.md#what-the-library-holds), so the approval hop names it rather than a fixed list.
	"library.publish": kind({ permission: "infra", data: ["business_internal"] }),
} as const satisfies Record<string, KindRule>;

export type ActionKind = keyof typeof ACTION_KINDS;
export const isActionKind = (k: unknown): k is ActionKind => typeof k === "string" && Object.hasOwn(ACTION_KINDS, k);

// The kinds only some titles may request. A message asking to change a contact opens a compliance case
// (docs/spec/07-security.md#untrusted-input), so Compliance, which works the case, requests the change.
export const REQUESTERS: Partial<Record<ActionKind, readonly RoleTitle[]>> = { "customer.change_contact": ["compliance"] };

// The titles a kind's decision may name. Null for a routed kind, whose approver routing picks.
export function fixedApprovers(k: ActionKind): readonly RoleTitle[] | null {
	const a: Approval = ACTION_KINDS[k].approval;
	return a.mode === "routed" ? null : a.titles;
}

// The permissions an auto-approved kind may not have.
export const NEVER_AUTO: readonly PermissionKind[] = ["spend", "data", "scope", "policy", "hold.release", "staff"];
const CUSTOMER_DATA: readonly DataClass[] = ["customer_personal", "payment_reference", "agent_transcript", "owner_private", "secrets"];

export type RegistryProblem = { kind: string; problem: "bank_transfer_rail" | "empty_approvers" | "standing_cover_excluded" };

// A standing authorization replaces the owner's approval of a repeated spend or data action only, and never a fixed
// approver's (docs/spec/04-authority.md#the-owner-exceptions-inbox).
const STANDING_PERMISSIONS: readonly PermissionKind[] = ["spend", "data"];

// Owner-only acts are owner exceptions, never action kinds, so no kind moves money by bank transfer.
export function checkRegistry(registry: Record<string, KindRule> = ACTION_KINDS): RegistryProblem[] {
	const out: RegistryProblem[] = [];
	for (const [k, r] of Object.entries(registry)) {
		if (r.rail === "bank_transfer") out.push({ kind: k, problem: "bank_transfer_rail" });
		if (r.approval.mode !== "routed" && r.approval.titles.length === 0) out.push({ kind: k, problem: "empty_approvers" });
		if (r.standingCover && (!STANDING_PERMISSIONS.includes(r.permission) || r.approval.mode !== "routed")) out.push({ kind: k, problem: "standing_cover_excluded" });
	}
	return out;
}

export type AutoApproveProblem = { kind: string; problem: "unknown_kind" | "restricted_permission" | "customer_data" | "bank_transfer_rail" };

// G-19: the auto-approve list of the operating policy names only kinds that may skip approval.
export function checkAutoApprove(list: readonly unknown[], registry: Record<string, KindRule> = ACTION_KINDS): AutoApproveProblem[] {
	const out: AutoApproveProblem[] = [];
	for (const k of list) {
		const r = typeof k === "string" && Object.hasOwn(registry, k) ? registry[k] : undefined;
		if (!r) {
			out.push({ kind: String(k), problem: "unknown_kind" });
			continue;
		}
		if (NEVER_AUTO.includes(r.permission)) out.push({ kind: k as string, problem: "restricted_permission" });
		if (r.data.some((d) => CUSTOMER_DATA.includes(d))) out.push({ kind: k as string, problem: "customer_data" });
		if (r.rail === "bank_transfer") out.push({ kind: k as string, problem: "bank_transfer_rail" });
	}
	return out;
}
