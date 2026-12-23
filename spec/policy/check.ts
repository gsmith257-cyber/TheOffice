// Check the owner's operating policy, and check that the spec's credit-split table states the same numbers.
//   node spec/policy/check.ts
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const p = JSON.parse(read("operating.launch.json"));
const errors: string[] = [];

const nat = (path: string, v: unknown) => {
	if (!Number.isInteger(v) || (v as number) < 0) errors.push(`${path} must be a nonnegative integer`);
};
const positive = (path: string, v: unknown) => {
	if (!Number.isInteger(v) || (v as number) <= 0) errors.push(`${path} must be a positive integer`);
};
const bps = (path: string, v: unknown) => {
	nat(path, v);
	if ((v as number) > 10_000) errors.push(`${path} must be at most 10000 basis points`);
};

if (typeof p.entity !== "string" || p.entity === "") errors.push("entity must name the legal entity");
const split: Record<string, number> = p.inference_split_bps ?? {};
for (const [k, v] of Object.entries(split)) bps(`inference_split_bps.${k}`, v);
if (Object.values(split).reduce((a, b) => a + b, 0) !== 10_000) errors.push("inference_split_bps must sum to 10000");
bps("p0_reserved_bps", p.p0_reserved_bps);
bps("plan_usage.switch_at_bps", p.plan_usage?.switch_at_bps);
bps("plan_usage.p0_p1_only_at_bps", p.plan_usage?.p0_p1_only_at_bps);
bps("plan_usage.builder_reserve_bps", p.plan_usage?.builder_reserve_bps);
bps("plan_usage.p3_after_week_bps", p.plan_usage?.p3_after_week_bps);
if (!(p.plan_usage?.switch_at_bps < p.plan_usage?.p0_p1_only_at_bps)) errors.push("plan_usage must switch accounts before it limits work to P0 and P1");
for (const k of ["s1_due_hours", "s2_due_days", "s3_due_days"]) positive(`tickets.${k}`, p.tickets?.[k]);
const board = p.review_board ?? {};
if (!Array.isArray(board.members) || board.members.length < 2) errors.push("review_board.members must list at least two roles");
else if (!Number.isInteger(board.approvals_required) || board.approvals_required < 2 || board.approvals_required > board.members.length)
	errors.push("review_board.approvals_required must be at least 2 and at most the number of members");
if (!["small", "fast", "strong", "frontier"].includes(p.staffing?.max_gm_hire_tier)) errors.push("staffing.max_gm_hire_tier must be a model tier");
for (const k of ["max_active_workers_per_venture", "max_active_workers_per_department", "idle_days_before_retirement", "flag_after_tasks", "flag_below_average_points"])
	positive(`staffing.${k}`, p.staffing?.[k]);
for (const [k, v] of Object.entries(p.loop?.wip ?? {})) positive(`loop.wip.${k}`, v);
for (const [k, v] of Object.entries(p.loop?.fan_out ?? {})) positive(`loop.fan_out.${k}`, v);
for (const k of ["briefing_max_tokens", "max_runs_per_task", "owner_minutes_per_idea_per_month", "watchdog_interval_minutes", "deadman_heartbeat_hours", "deadman_daily_report_hours"]) positive(`loop.${k}`, p.loop?.[k]);
for (const k of ["p0_ceo_hours", "p0_owner_hours", "owner_queue_days", "staffing_wait_business_days", "route_early_days", "second_miss_days", "outage_alert_minutes", "outage_owner_hours"]) positive(`loop.watchdog.${k}`, p.loop?.watchdog?.[k]);
bps("loop.watchdog.route_early_bps", p.loop?.watchdog?.route_early_bps);
positive("loop.ladder.l2_min_runs", p.loop?.ladder?.l2_min_runs);
positive("loop.ladder.l3_replay_runs", p.loop?.ladder?.l3_replay_runs);
bps("loop.ladder.l2_min_accepted_bps", p.loop?.ladder?.l2_min_accepted_bps);
bps("loop.ladder.l2_sample_bps", p.loop?.ladder?.l2_sample_bps);
positive("loop.shadow.runs", p.loop?.shadow?.runs);
if (!(Number.isSafeInteger(p.loop?.shadow?.max_runs) && p.loop.shadow.max_runs >= p.loop.shadow.runs)) errors.push("loop.shadow.max_runs must be a whole number, at least loop.shadow.runs");
positive("loop.canary.runs", p.loop?.canary?.runs);
bps("loop.canary.min_accepted_bps", p.loop?.canary?.min_accepted_bps);
for (const k of ["batch_minutes", "repeat_hours", "max_items", "wait_days", "questions_per_task", "waits_per_task"]) positive(`loop.inbox.${k}`, p.loop?.inbox?.[k]);
for (const k of ["assign_per_review", "rank_window_days", "builder_max_turns"]) positive(`loop.improvement.${k}`, p.loop?.improvement?.[k]);
if (!["low", "medium", "high", "xhigh"].includes(p.loop?.improvement?.builder_reasoning)) errors.push("loop.improvement.builder_reasoning must be a pstack reasoning level");
bps("challenge.funding_share_of_limit_basis_bps", p.challenge?.funding_share_of_limit_basis_bps);
if (!Array.isArray(p.auto_approve_action_kinds)) errors.push("auto_approve_action_kinds must be a list");
const acc = p.accountability ?? {};
for (const pr of ["P0", "P1", "P2", "P3"]) {
	positive(`accountability.unclaimed_minutes.${pr}`, acc.unclaimed_minutes?.[pr]);
	positive(`accountability.followup_due_hours.${pr}`, acc.followup_due_hours?.[pr]);
}
for (const k of ["stalled_lease_multiple", "kr_data_max_age_days", "capacity_unclaimed_tasks", "repeat_window_days", "repeat_limit", "manager_review_lapses_per_month"]) positive(`accountability.${k}`, acc[k]);
for (const k of ["max_false_fail_bps", "max_false_pass_bps"]) bps(`experiments.${k}`, p.experiments?.[k]);
const prov = p.provisioning ?? {};
for (const k of ["max_owner_minutes_per_launch", "renewal_review_days", "idle_days_before_cancel", "self_hosted_idle_minutes_before_stop", "self_hosted_security_patch_days"]) positive(`provisioning.${k}`, prov[k]);
nat("provisioning.self_hosted_max_minor_releases_behind", prov.self_hosted_max_minor_releases_behind);
if (!Array.isArray(prov.open_source_allowed) || !prov.open_source_allowed.length || prov.open_source_allowed.some((x: unknown) => typeof x !== "string" || !/^[A-Za-z0-9.+-]+$/.test(x as string)))
	errors.push("provisioning.open_source_allowed must be a non-empty list of SPDX license ids");
for (const k of ["legal_update_days", "update_days"]) positive(`library.${k}`, p.library?.[k]);
if (p.library?.legal_update_days > p.library?.update_days) errors.push("library.legal_update_days must not exceed library.update_days");
const audit = p.audit ?? {};
for (const k of ["segment_minutes", "verify_interval_hours", "reconcile_interval_hours", "accounting_retention_days", "general_retention_days", "transcript_retention_days"]) positive(`audit.${k}`, audit[k]);
// Azure blob immutability allows 1 to 146,000 days. Accounting records outlive the general
// trail, which outlives transcripts. A segment interval longer than the verify interval would
// leave a verification with nothing new to check.
if (audit.accounting_retention_days > 146_000) errors.push("audit.accounting_retention_days exceeds the 146,000-day immutability maximum");
if (!(audit.transcript_retention_days <= audit.general_retention_days && audit.general_retention_days <= audit.accounting_retention_days))
	errors.push("audit retention must run transcripts <= general <= accounting");
// The brain's replay passes over every commit within a day of the oldest general event kept (docs/spec/09-memory.md).
if (!(audit.general_retention_days >= 7)) errors.push("audit.general_retention_days must be at least 7, well above the brain replay's one-day purge margin");
if (audit.segment_minutes > audit.verify_interval_hours * 60) errors.push("audit.segment_minutes must not exceed the verify interval");
if (!Array.isArray(audit.accounting_event_types) || !audit.accounting_event_types.length) errors.push("audit.accounting_event_types must list the event types kept as accounting records");
else {
	const domain = read("../../docs/spec/03-domain-model.md");
	for (const t of audit.accounting_event_types) if (!domain.includes(`\`${t}\``)) errors.push(`audit.accounting_event_types: ${t} is not an event type in docs/spec/03-domain-model.md`);
}
bps("accountability.kr_grace_bps", acc.kr_grace_bps);
bps("accountability.kr_pace_tolerance_bps", acc.kr_pace_tolerance_bps);
const team = p.research_team ?? {};
for (const [k, v] of Object.entries(team.launch_size ?? {})) positive(`research_team.launch_size.${k}`, v);
const teamSplit: Record<string, number> = team.usage_split_bps ?? {};
for (const [k, v] of Object.entries(teamSplit)) bps(`research_team.usage_split_bps.${k}`, v);
if (Object.values(teamSplit).reduce((a, b) => a + b, 0) !== 10_000) errors.push("research_team.usage_split_bps must sum to 10000");
if (JSON.stringify(Object.keys(teamSplit).sort()) !== JSON.stringify(Object.keys(team.launch_size ?? {}).sort())) errors.push("research_team.usage_split_bps and launch_size must name the same specialties");
positive("research_team.simulation.runs", team.simulation?.runs);
positive("research_team.simulation.cpu_seconds_max", team.simulation?.cpu_seconds_max);
bps("research_team.simulation.min_signal_chance_bps", team.simulation?.min_signal_chance_bps);
const ven = p.ventures ?? {};
for (const k of ["payment_feed_max_age_hours", "watch_after_windows", "refund_trigger_min_orders"]) positive(`ventures.${k}`, ven[k]);
for (const k of ["min_days", "max_days", "min_orders"]) positive(`ventures.window.${k}`, ven.window?.[k]);
if (ven.window?.min_days > ven.window?.max_days) errors.push("ventures.window.min_days must not exceed ventures.window.max_days");
bps("ventures.refund_rate_max_bps", ven.refund_rate_max_bps);
if (!Number.isSafeInteger(ven.contribution_target_cents)) errors.push("ventures.contribution_target_cents must be an integer");
for (const k of ["min_customers", "min_days", "min_orders"]) positive(`ventures.owner_capital.${k}`, ven.owner_capital?.[k]);
nat("ventures.owner_capital.downside_limit_cents", ven.owner_capital?.downside_limit_cents);
bps("ventures.owner_capital.concentration_limit_bps", ven.owner_capital?.concentration_limit_bps);
const order = ["P0", "P1", "P2", "P3"].map((pr) => acc.unclaimed_minutes?.[pr]);
if (order.some((v, i) => i > 0 && v < order[i - 1])) errors.push("accountability.unclaimed_minutes must not shrink from P0 to P3");

// The table in docs/spec/06-agents-and-models.md must state the same split.
const rows: Record<string, string> = {
	gm_reviews_and_cases: "GM daily reviews and customer cases",
	workers: "Workers",
	research: "Research",
	ceo_challenge_and_evaluation: "CEO, independent challenge and evaluation",
	controller_and_compliance: "Controller and Compliance",
	nightly_rehearsal: "Nightly rehearsal",
};
const doc = read("../../docs/spec/06-agents-and-models.md");
for (const [key, label] of Object.entries(rows)) {
	const m = doc.match(new RegExp(`^\\| ${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\| (\\d+)% \\|$`, "m"));
	if (!m) errors.push(`06-agents-and-models.md has no row for "${label}"`);
	else if (Number(m[1]) * 100 !== split[key]) errors.push(`06-agents-and-models.md says ${label} is ${m[1]}%, the policy says ${split[key] / 100}%`);
}

console.log(errors.length ? errors.join("\n") : "ok: operating policy valid, and the credit-split table matches it");
process.exit(errors.length ? 1 : 0);
