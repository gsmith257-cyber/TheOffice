// Check the provisioning plan rules: the example launch plan passes, and each broken
// copy is refused for its own reason.   node spec/provisioning/check.ts
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPlan, runOrder, totals, type Limits, type Plan } from "./plan.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));
const operating = read("spec/policy/operating.launch.json");
const treasury = read("spec/treasury/policy.launch.json");
const limits: Limits = {
	forecast_horizon_months: treasury.forecast_horizon_months,
	max_owner_minutes_per_launch: operating.provisioning.max_owner_minutes_per_launch,
	self_hosted_idle_minutes_before_stop: operating.provisioning.self_hosted_idle_minutes_before_stop,
	self_hosted_security_patch_days: operating.provisioning.self_hosted_security_patch_days,
};
const example: Plan = read("spec/provisioning/example.json");
const gitlab: Plan = read("spec/provisioning/company-gitlab.json");

const errors: string[] = [];
const expect = (name: string, ok: boolean, detail = "") => {
	if (!ok) errors.push(`${name}${detail ? `: ${detail}` : ""}`);
};

// The example passes, in an order that respects every dependency, at the expected totals.
const clean = checkPlan(example, limits);
expect("the example plan passes", clean.length === 0, JSON.stringify(clean));
const order = runOrder(example) ?? [];
const pos = new Map(order.map((id, i) => [id, i]));
expect("run order respects dependencies", example.steps.every((s) => s.needs.every((n) => pos.get(n)! < pos.get(s.id)!)));
const t = totals(example, limits);
expect("committed at the horizon", t.committed_cents === 11058, String(t.committed_cents));
expect("owner minutes", t.owner_minutes === 25 && t.owner_exceptions === 2, JSON.stringify(t));

// The company's internal GitLab passes, and commits $93.18 for the VM and its disk at the horizon.
expect("the company GitLab plan passes", checkPlan(gitlab, limits).length === 0, JSON.stringify(checkPlan(gitlab, limits)));
expect("GitLab plan commitment", totals(gitlab, limits).committed_cents === 9498 && totals(gitlab, limits).owner_minutes === 10, JSON.stringify(totals(gitlab, limits)));

// Each broken copy changes one thing and must be refused with its own code.
const step = (p: Plan, id: string) => p.steps.find((s) => s.id === id)!;
const FIXTURES: [string, (p: Plan) => void, string][] = [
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
for (const [name, mutate, code] of SELF_HOSTED) {
	const p: Plan = structuredClone(gitlab);
	mutate(p);
	const got = checkPlan(p, limits).map((x) => x.code);
	expect(`refused: ${name}`, got.includes(code), `got [${got}], want ${code}`);
}
for (const [name, mutate, code] of FIXTURES) {
	const p: Plan = structuredClone(example);
	mutate(p);
	const got = checkPlan(p, limits).map((x) => x.code);
	expect(`refused: ${name}`, got.includes(code), `got [${got}], want ${code}`);
}

console.log(errors.length ? errors.join("\n") : `ok: both example plans pass, and ${FIXTURES.length + SELF_HOSTED.length} broken plans are each refused for their own reason`);
process.exit(errors.length ? 1 : 0);
