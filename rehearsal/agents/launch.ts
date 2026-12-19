// The pilot's launch plan (build plan PR-17; docs/spec/18-venture-infrastructure.md#from-bill-of-materials-to-a-running-stack),
// as the GM's role skill has it at Incubate: "you turn the bill of materials into a provisioning plan and `submit` it".
// The plan answers to the latest pitch's `stack_budget_cents`, carries each onboarding packet the pitch carried as its
// own owner exception step, unchanged but for its id, and takes everything else from spec 18's standard stack: the
// venture's project on the internal GitLab, its CI runner, its app, and its setup inside each partner's company account.
// Each hosting, runner and partner step names the connector it makes (spec 03's connector lifecycle), and the
// repository step is the Platform lead's, who requests gitlab.create_project for it (lead decision L22).
import type { ProvisioningPlan, ProvisioningStep } from "../../packages/core/provisioning/plan.ts";
import { STEP_CONNECTORS } from "../../packages/core/connector/lifecycle.ts";

// The pitch as control stores it: the figure the plan answers to, and the partners and packets its bill names.
export type Pitched = { stack_budget_cents: number; partners: readonly string[]; packets: Readonly<Record<string, Omit<ProvisioningStep, "id">>> };

// The pilot's pitch: a $10 stack at the known partners' company accounts, so it carries no onboarding packet. The GM's
// launch plan session (scripts.ts) builds its plan from it, and its app is the one the night deploys.
export const PILOT_PITCH = { name: "Rehearsal digest", stack_budget_cents: 1_000, offer_kind: "digital", partners: ["stripe", "sendgrid"], owner_minutes: 0 } as const;
export const PILOT_APP = "pilot-web";

const none = { setup_cents: 0, monthly_cents: 0, min_term_months: 0, owner_minutes: 0 };

export function launchPlan(x: { business: string; app: string; pitch: Pitched }): ProvisioningPlan {
	const stack: ProvisioningStep[] = [
		{ id: "repo", kind: "configure", title: "The venture's private project on the internal GitLab", needs: [], creates: { kind: "repository", name: x.app }, ...none, owner_role: "platform-lead", teardown: "archive the project read-only" },
		{ id: "runner", kind: "change_plan", title: "The venture's ephemeral CI runner, a Container Apps job", needs: ["repo"], creates: { kind: "resource", name: `${x.app}-runner` }, ...none, owner_role: "platform-lead", connector: "gitlab-runner", teardown: "remove the job through a removal plan" },
		{ id: "app", kind: "change_plan", title: "The venture's Container Apps app, scaled to zero", needs: ["repo"], creates: { kind: "resource", name: x.app }, ...none, monthly_cents: 300, cancellation: "api", owner_role: "gm", connector: "azure-containerapps", teardown: "remove the app through a removal plan" },
	];
	const partners = x.pitch.partners.map((p): ProvisioningStep => {
		const packet = x.pitch.packets[p];
		if (packet) return { ...packet, id: p };
		const connector = STEP_CONNECTORS[p]?.step === "configure" ? { connector: p } : {};
		return { id: p, kind: "configure", title: `The venture's setup inside the company's ${p} account`, needs: [], creates: { kind: "setting", name: `${x.app} at ${p}` }, ...none, owner_role: "gm", ...connector, teardown: `remove the venture's setup at ${p}` };
	});
	return { id: "launch", business: x.business, stack_budget_cents: x.pitch.stack_budget_cents, steps: [...stack, ...partners] };
}

// roles/gm: "At Incubate you turn the bill of materials into a provisioning plan and `submit` it."
export const LAUNCH_PLAN_ACT = (plan: ProvisioningPlan) => [{ tool: "submit", input: { record: { kind: "provisioning.plan", plan } } }];
