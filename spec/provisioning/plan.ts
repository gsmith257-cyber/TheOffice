// Reference checker for venture provisioning plans in docs/spec/18-venture-infrastructure.md.
// A plan is refused unless every rule below holds. Pure functions, integer cents.
import { ACCOUNT_READ } from "../../packages/core/connector/account.ts";
import { parseManifest } from "../../packages/core/connector/manifest.ts";

export type StepKind = "change_plan" | "purchase" | "owner_exception" | "configure";
export type CreatesKind = "account" | "resource" | "repository" | "domain" | "subscription" | "setting";

export type Step = {
	id: string;
	kind: StepKind;
	title: string;
	needs: string[];
	creates?: { kind: CreatesKind; name: string };
	setup_cents: number;
	monthly_cents: number;
	min_term_months: number;
	owner_minutes: number;
	owner_role: string;
	teardown?: string; // how the thing this step creates is removed at wind-down
	cancellation?: "api" | "billing_page" | "owner"; // required for any recurring charge
	licensed?: boolean;
	license_case?: string; // `case_` id of the decided terms review
	// owner exceptions only. `provider` names the connector manifest whose account read verifies the account the owner made.
	// A vendor the company has never used has no manifest in the registry yet, so its packet carries the draft `manifest`.
	packet?: { vendor: string; provider?: string; manifest?: unknown; quote_cents: number; cancellation: string; terms_case: string; steps: string[] };
	self_hosted?: SelfHosted; // a tool the company runs itself
};

// A self-hosted internal tool: reachable only inside the company network, stopped when idle,
// patched on a deadline, and backed up with its configuration and secrets.
export type SelfHosted = {
	public_endpoint: boolean;
	idle_stop_minutes: number | null; // null means always on
	always_on_reason?: string;
	security_patch_days: number;
	backup: { data: boolean; config: boolean; secrets_in_vault: boolean; restore_tested: boolean };
	admin: { agents_sign_in: boolean; break_glass: "owner_ssh_key" | "none" };
};

export type Plan = { id: string; business: string; stack_budget_cents: number; steps: Step[] };

export type Limits = {
	forecast_horizon_months: number;
	max_owner_minutes_per_launch: number;
	self_hosted_idle_minutes_before_stop: number;
	self_hosted_security_patch_days: number;
	// The providers whose connector manifest has an account read (`account.read`), the only accounts control can verify.
	account_readers: readonly string[];
};

export type Problem = { step: string | null; code: string };

const KINDS: StepKind[] = ["change_plan", "purchase", "owner_exception", "configure"];

// The amount a step commits: setup, plus its monthly charge over the longer of the
// forecast horizon and its minimum term, as the recurring cost rule and G-13 reserve it.
export function commitmentCents(s: Step, horizon: number): number {
	return s.setup_cents + s.monthly_cents * Math.max(horizon, s.min_term_months);
}

// Kahn's algorithm. Returns step ids in an order that respects `needs`, or null on a cycle.
export function runOrder(plan: Plan): string[] | null {
	const indegree = new Map(plan.steps.map((s) => [s.id, s.needs.length]));
	const ready = plan.steps.filter((s) => s.needs.length === 0).map((s) => s.id);
	const order: string[] = [];
	while (ready.length) {
		const id = ready.shift()!;
		order.push(id);
		for (const s of plan.steps)
			if (s.needs.includes(id)) {
				indegree.set(s.id, indegree.get(s.id)! - 1);
				if (indegree.get(s.id) === 0) ready.push(s.id);
			}
	}
	return order.length === plan.steps.length ? order : null;
}

// Every step that transitively depends on `id`.
function dependents(plan: Plan, id: string): Set<string> {
	const out = new Set<string>();
	const walk = (x: string) => {
		for (const s of plan.steps) if (s.needs.includes(x) && !out.has(s.id)) (out.add(s.id), walk(s.id));
	};
	walk(id);
	return out;
}

// The providers an owner exception's draft manifest makes readers: a vendor the company has never used is a reader when
// its packet's draft manifest parses, names the packet's provider, and declares an account read (lead decisions L87,
// L89). Control still verifies the account through the executor's /verify/account before the step is done.
export function draftReaders(plan: Plan): string[] {
	return plan.steps.flatMap((s) => {
		const p = s.kind === "owner_exception" ? s.packet : undefined;
		const m = p?.manifest === undefined ? null : parseManifest(p.manifest);
		return p?.provider && m?.ok && m.value.provider === p.provider && m.value.operations[ACCOUNT_READ] ? [p.provider] : [];
	});
}

export function checkPlan(plan: Plan, registry: Limits): Problem[] {
	const limits: Limits = { ...registry, account_readers: [...registry.account_readers, ...draftReaders(plan)] };
	const problems: Problem[] = [];
	const add = (step: string | null, code: string) => problems.push({ step, code });
	const ids = new Set<string>();
	for (const s of plan.steps) {
		if (ids.has(s.id)) add(s.id, "duplicate_step");
		ids.add(s.id);
	}
	for (const s of plan.steps) {
		if (!KINDS.includes(s.kind)) add(s.id, "unknown_kind");
		for (const n of s.needs) if (!ids.has(n)) add(s.id, "unknown_need");
		for (const v of [s.setup_cents, s.monthly_cents, s.min_term_months, s.owner_minutes])
			if (!Number.isSafeInteger(v) || v < 0) add(s.id, "invalid_amount");
		if (!s.owner_role) add(s.id, "no_owner_role");
		// Only the owner creates an account at a vendor, and an owner act takes owner minutes.
		if (s.creates?.kind === "account" && s.kind !== "owner_exception") add(s.id, "account_not_owner_exception");
		if (s.kind === "owner_exception") {
			const p = s.packet;
			if (!p || !p.vendor || !p.cancellation || !p.terms_case || !p.steps?.length || !Number.isSafeInteger(p.quote_cents)) add(s.id, "incomplete_packet");
			// Control verifies the account at the provider before the exception counts as done, which only a manifest's
			// account read can do (lead decision L82, D1 a).
			else if (!p.provider || !limits.account_readers.includes(p.provider)) add(s.id, "no_account_reader");
			if (s.owner_minutes === 0) add(s.id, "owner_exception_without_minutes");
		} else if (s.owner_minutes > 0) add(s.id, "owner_minutes_outside_exception");
		if (s.creates && !s.teardown) add(s.id, "no_teardown");
		if (s.monthly_cents > 0 && !s.cancellation) add(s.id, "no_cancellation_path");
		if (s.licensed && !s.license_case) add(s.id, "license_not_reviewed");
		if (s.kind === "change_plan" && s.creates && !["resource", "domain"].includes(s.creates.kind)) add(s.id, "change_plan_for_non_resource");
		const h = s.self_hosted;
		if (h) {
			if (s.kind !== "change_plan") add(s.id, "self_hosted_not_change_plan");
			if (h.public_endpoint) add(s.id, "self_hosted_public");
			if (h.idle_stop_minutes === null ? !h.always_on_reason : h.idle_stop_minutes > limits.self_hosted_idle_minutes_before_stop) add(s.id, "self_hosted_idle_stop");
			if (h.security_patch_days > limits.self_hosted_security_patch_days) add(s.id, "self_hosted_patch_too_slow");
			if (!h.backup.data || !h.backup.config || !h.backup.secrets_in_vault || !h.backup.restore_tested) add(s.id, "self_hosted_backup_incomplete");
			if (h.admin.agents_sign_in || h.admin.break_glass !== "owner_ssh_key") add(s.id, "self_hosted_admin_access");
			if (!s.license_case) add(s.id, "self_hosted_license_unreviewed");
		}
	}
	if (!problems.some((p) => p.code === "unknown_need") && runOrder(plan) === null) add(null, "cycle");

	// The owner does every account in one sitting, so no owner exception may wait on another.
	for (const s of plan.steps.filter((x) => x.kind === "owner_exception"))
		for (const d of dependents(plan, s.id))
			if (plan.steps.find((x) => x.id === d)?.kind === "owner_exception") add(d, "owner_exceptions_not_batchable");

	const minutes = plan.steps.reduce((a, s) => a + s.owner_minutes, 0);
	if (minutes > limits.max_owner_minutes_per_launch) add(null, "owner_minutes_over_cap");
	const committed = plan.steps.reduce((a, s) => a + commitmentCents(s, limits.forecast_horizon_months), 0);
	if (committed > plan.stack_budget_cents) add(null, "over_stack_budget");
	return problems;
}

export function totals(plan: Plan, limits: Limits) {
	return {
		committed_cents: plan.steps.reduce((a, s) => a + commitmentCents(s, limits.forecast_horizon_months), 0),
		monthly_cents: plan.steps.reduce((a, s) => a + s.monthly_cents, 0),
		owner_minutes: plan.steps.reduce((a, s) => a + s.owner_minutes, 0),
		owner_exceptions: plan.steps.filter((s) => s.kind === "owner_exception").length,
	};
}
