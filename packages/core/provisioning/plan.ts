// Provisioning plans (docs/spec/18-venture-infrastructure.md, gate G-74). The checks are the reference model's own:
// spec/provisioning/plan.ts is pure, so control runs it as is and the two cannot drift. This file adds what control
// needs around it: the parse at the boundary, the register fields a step may carry, the order steps start in, and
// the order they come down in.
import { STEP_CONNECTORS } from "../connector/lifecycle.ts";
import type { Parsed } from "../parse.ts";
import { checkPlan, type Limits, type Plan, type Problem, runOrder, type Step } from "../../../spec/provisioning/plan.ts";

export { totals } from "../../../spec/provisioning/plan.ts";
export type { Limits } from "../../../spec/provisioning/plan.ts";

// What happens at a renewal's notice deadline when nobody decided. Only hosting, domains and mailboxes may renew.
export const ON_NO_DECISION = ["renew", "cancel"] as const;
export type OnNoDecision = (typeof ON_NO_DECISION)[number];
export const ITEM_KINDS = ["hosting", "domain", "mailbox", "tool", "license"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const MAY_RENEW: readonly ItemKind[] = ["hosting", "domain", "mailbox"];

// A step as the register needs it: the model's step, plus the notice period in days (0 when the vendor has none),
// what happens at the notice deadline, whether its teardown waits for the venture's dispute window, and the provider of
// the business's connector it makes (packages/core/connector/lifecycle.ts).
export type ProvisioningStep = Step & { notice_days?: number; on_no_decision?: OnNoDecision; after_dispute_window?: boolean; connector?: string };
export type ProvisioningPlan = Omit<Plan, "steps"> & { steps: ProvisioningStep[] };

// The register's kind of what a step buys: a change plan buys hosting or a domain, and a purchase a tool, or a license
// when it is licensed. An owner exception creates an account and buys nothing.
export function itemKind(s: ProvisioningStep): ItemKind | null {
	if (s.kind === "change_plan") return s.creates?.kind === "domain" ? "domain" : "hosting";
	if (s.kind === "purchase") return s.licensed ? "license" : "tool";
	return null;
}

// The model's checks, then the register's own: a step that would renew with nobody deciding must buy hosting, a domain
// or a mailbox, a notice period is whole days, and a connector a step names is one the step's kind makes: hosting and
// runners by change plan, a partner's setup by a configure step, in a venture's plan.
export function check(plan: ProvisioningPlan, limits: Limits): Problem[] {
	const problems = checkPlan(plan as Plan, limits);
	for (const s of plan.steps) {
		if (s.on_no_decision === "renew" && !MAY_RENEW.includes(itemKind(s) as ItemKind)) problems.push({ step: s.id, code: "renew_not_allowed" });
		if (s.notice_days !== undefined && (!Number.isSafeInteger(s.notice_days) || s.notice_days < 0)) problems.push({ step: s.id, code: "invalid_amount" });
		if (s.connector !== undefined && (plan.business === "company" || !Object.hasOwn(STEP_CONNECTORS, s.connector) || STEP_CONNECTORS[s.connector]!.step !== s.kind)) problems.push({ step: s.id, code: "connector_not_allowed" });
	}
	return problems;
}

// The parse at the boundary: the shape only. Every value the checks judge, such as a fractional amount, an unknown
// kind or an empty role, parses, so the check refuses it with its own code.
export function parsePlan(raw: unknown): Parsed<ProvisioningPlan> {
	const errors: string[] = [];
	const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
	const need = (ok: boolean, what: string) => ok || errors.push(what);
	if (!obj(raw)) return { ok: false, errors: ["the plan is not an object"] };
	need(typeof raw.id === "string", "id is not a string");
	need(typeof raw.business === "string", "business is not a string");
	need(typeof raw.stack_budget_cents === "number", "stack_budget_cents is not a number");
	if (!Array.isArray(raw.steps)) return { ok: false, errors: [...errors, "steps is not a list"] };
	raw.steps.forEach((s: unknown, i) => {
		const at = `steps[${i}]`;
		if (!obj(s)) return void errors.push(`${at} is not an object`);
		for (const f of ["id", "kind", "title", "owner_role"]) need(typeof s[f] === "string", `${at}.${f} is not a string`);
		for (const f of ["setup_cents", "monthly_cents", "min_term_months", "owner_minutes"]) need(typeof s[f] === "number", `${at}.${f} is not a number`);
		need(Array.isArray(s.needs) && s.needs.every((n) => typeof n === "string"), `${at}.needs is not a list of step ids`);
		for (const f of ["teardown", "cancellation", "license_case", "connector"]) need(s[f] === undefined || typeof s[f] === "string", `${at}.${f} is not a string`);
		for (const f of ["licensed", "after_dispute_window"]) need(s[f] === undefined || typeof s[f] === "boolean", `${at}.${f} is not a boolean`);
		need(s.notice_days === undefined || typeof s.notice_days === "number", `${at}.notice_days is not a number`);
		need(s.on_no_decision === undefined || ON_NO_DECISION.includes(s.on_no_decision as OnNoDecision), `${at}.on_no_decision is not renew or cancel`);
		need(s.creates === undefined || (obj(s.creates) && typeof s.creates.kind === "string" && typeof s.creates.name === "string"), `${at}.creates is not a kind and a name`);
		const p = s.packet;
		need(p === undefined || (obj(p) && ["vendor", "cancellation", "terms_case"].every((f) => typeof p[f] === "string") && typeof p.quote_cents === "number" && Array.isArray(p.steps) && p.steps.every((x) => typeof x === "string")), `${at}.packet is not a vendor, a quote, a cancellation, a terms case and sign-up steps`);
		need(!obj(p) || p.provider === undefined || typeof p.provider === "string", `${at}.packet.provider is not a string`);
		const h = s.self_hosted;
		if (h !== undefined) {
			const b = obj(h) ? h.backup : null;
			const a = obj(h) ? h.admin : null;
			need(
				obj(h) && typeof h.public_endpoint === "boolean" && (h.idle_stop_minutes === null || typeof h.idle_stop_minutes === "number") && typeof h.security_patch_days === "number" && obj(b) && ["data", "config", "secrets_in_vault", "restore_tested"].every((f) => typeof b[f] === "boolean") && obj(a) && typeof a.agents_sign_in === "boolean" && typeof a.break_glass === "string",
				`${at}.self_hosted is not a self-hosted tool's settings`,
			);
		}
	});
	return errors.length ? { ok: false, errors } : { ok: true, value: raw as unknown as ProvisioningPlan };
}

export const STEP_STATES = ["pending", "started", "done", "failed", "blocked"] as const;
export type StepState = (typeof STEP_STATES)[number];

// Which pending steps may start now, and which can never run. A step is ready once every step it needs is done, and
// blocked once one of them failed or is blocked, so a failed step stops only the steps that need it. Owner exceptions
// open together, so the owner does them in one sitting: none opens until every owner exception that is not blocked is
// ready, and then all of them open.
export function nextSteps(plan: ProvisioningPlan, state: ReadonlyMap<string, StepState>): { ready: string[]; exceptions: string[]; blocked: string[] } {
	const st = (id: string) => state.get(id) ?? "pending";
	const pending = plan.steps.filter((s) => st(s.id) === "pending");
	const blocked = pending.filter((s) => s.needs.some((n) => st(n) === "failed" || st(n) === "blocked")).map((s) => s.id);
	const live = pending.filter((s) => !blocked.includes(s.id));
	const ready = live.filter((s) => s.needs.every((n) => st(n) === "done"));
	const owner = live.filter((s) => s.kind === "owner_exception");
	const batch = owner.every((s) => ready.includes(s)) ? owner.map((s) => s.id) : [];
	return { ready: ready.filter((s) => s.kind !== "owner_exception").map((s) => s.id), exceptions: batch, blocked };
}

// The teardown order: the reverse of a run order, so every step comes down after each step that needs it.
export function teardownOrder(plan: ProvisioningPlan): string[] {
	return [...(runOrder(plan as Plan) ?? [])].reverse();
}
