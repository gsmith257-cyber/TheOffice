// The broken plans: each changes one thing in an example plan, and checkPlan must refuse it with its code.
// spec/provisioning/check.ts runs them on the model, and packages/control/provisioning runs them through control.
import type { Plan } from "./plan.ts";

export type Broken = { name: string; base: "example" | "gitlab"; mutate: (p: Plan) => void; code: string };

const step = (p: Plan, id: string) => p.steps.find((s) => s.id === id)!;

const EXAMPLE: [string, (p: Plan) => void, string][] = [
	["a dependency cycle", (p) => { step(p, "repo").needs = ["runner"]; }, "cycle"],
	["a need that names no step", (p) => { step(p, "checks").needs.push("ghost"); }, "unknown_need"],
	["two steps with one id", (p) => { step(p, "checks").id = "app"; }, "duplicate_step"],
	["a resource with no teardown", (p) => { delete step(p, "dns").teardown; }, "no_teardown"],
	["a recurring charge with no cancellation path", (p) => { delete step(p, "data_plan").cancellation; }, "no_cancellation_path"],
	["a license with no terms review", (p) => { delete step(p, "data_plan").license_case; }, "license_not_reviewed"],
	["an annual term that the budget cannot carry", (p) => { step(p, "data_plan").min_term_months = 12; }, "over_stack_budget"],
	["more owner time than the cap", (p) => { step(p, "data_account").owner_minutes = 55; }, "owner_minutes_over_cap"],
	["an owner exception that waits on another", (p) => { step(p, "data_account").needs = ["mailbox"]; }, "owner_exceptions_not_batchable"],
	["an account created by a purchase", (p) => { step(p, "data_account").kind = "purchase"; }, "account_not_owner_exception"],
	["owner time on a step the owner does not do", (p) => { step(p, "repo").owner_minutes = 5; }, "owner_minutes_outside_exception"],
	["an owner exception with no terms review in its packet", (p) => { step(p, "mailbox").packet!.terms_case = ""; }, "incomplete_packet"],
	["an owner exception that takes no owner time", (p) => { step(p, "mailbox").owner_minutes = 0; }, "owner_exception_without_minutes"],
	["an owner exception at a provider with no account read", (p) => { delete step(p, "data_account").packet!.provider; }, "no_account_reader"],
	// A new provider, which neither the registry nor any test's reader list holds: its draft manifest declares no account
	// read, or it has no draft manifest at all (lead decisions L87, L89).
	["a new vendor whose draft manifest declares no account read", (p) => { const k = step(p, "data_account").packet!; const { "account.read": _, ...ops } = (k.manifest as { operations: object }).operations as Record<string, unknown>; Object.assign(k, { provider: "acme-draft", manifest: { ...(k.manifest as object), provider: "acme-draft", operations: ops } }); }, "no_account_reader"],
	["a new vendor with no draft manifest", (p) => { const k = step(p, "data_account").packet!; k.provider = "acme-draft"; delete k.manifest; }, "no_account_reader"],
	["a change plan for something that is not a resource", (p) => { step(p, "sending").kind = "change_plan"; }, "change_plan_for_non_resource"],
	["a fractional amount", (p) => { step(p, "app").monthly_cents = 300.5; }, "invalid_amount"],
	["a step with no accountable role", (p) => { step(p, "checks").owner_role = ""; }, "no_owner_role"],
	["an unknown step kind", (p) => { (step(p, "checks") as any).kind = "manual"; }, "unknown_kind"],
];
const SELF_HOSTED: [string, (p: Plan) => void, string][] = [
	["a self-hosted tool with a public endpoint", (p) => { step(p, "gitlab").self_hosted!.public_endpoint = true; }, "self_hosted_public"],
	["a self-hosted tool that never stops, with no reason", (p) => { step(p, "gitlab").self_hosted!.idle_stop_minutes = null; }, "self_hosted_idle_stop"],
	["a self-hosted tool that idles longer than policy allows", (p) => { step(p, "gitlab").self_hosted!.idle_stop_minutes = 240; }, "self_hosted_idle_stop"],
	["security patches slower than policy", (p) => { step(p, "gitlab").self_hosted!.security_patch_days = 30; }, "self_hosted_patch_too_slow"],
	["a backup without the configuration", (p) => { step(p, "gitlab").self_hosted!.backup.config = false; }, "self_hosted_backup_incomplete"],
	["secrets kept outside the vault", (p) => { step(p, "gitlab").self_hosted!.backup.secrets_in_vault = false; }, "self_hosted_backup_incomplete"],
	["a restore that was never tested", (p) => { step(p, "gitlab").self_hosted!.backup.restore_tested = false; }, "self_hosted_backup_incomplete"],
	["agents that sign in as administrators", (p) => { step(p, "gitlab").self_hosted!.admin.agents_sign_in = true; }, "self_hosted_admin_access"],
	["no break-glass path for the owner", (p) => { step(p, "gitlab").self_hosted!.admin.break_glass = "none"; }, "self_hosted_admin_access"],
	["a self-hosted tool set up outside a change plan", (p) => { step(p, "gitlab").kind = "configure"; }, "self_hosted_not_change_plan"],
	["a self-hosted tool whose license nobody reviewed", (p) => { delete step(p, "gitlab").license_case; }, "self_hosted_license_unreviewed"],
];

export const BROKEN: Broken[] = [
	...SELF_HOSTED.map(([name, mutate, code]): Broken => ({ name, base: "gitlab", mutate, code })),
	...EXAMPLE.map(([name, mutate, code]): Broken => ({ name, base: "example", mutate, code })),
];
