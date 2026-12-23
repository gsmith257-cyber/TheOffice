// The pilot's launch plan (build plan PR-17; docs/spec/18-venture-infrastructure.md#from-bill-of-materials-to-a-running-stack),
// as the GM's role skill has it at Incubate: "you turn the bill of materials into a provisioning plan and `submit` it".
// The plan answers to the latest pitch's `stack_budget_cents`, carries each onboarding packet the pitch carried as its
// own owner exception step, unchanged but for its id, and takes everything else from spec 18's standard stack: the
// venture's project on the internal GitLab, its CI runner, its app, its sending domain, its support mailbox's app, and
// its setup inside each partner's company account.
// Each hosting, runner and partner step names the connector it makes (spec 03's connector lifecycle), and the
// repository step is the Platform lead's, who requests gitlab.create_project for it (lead decision L22).
import type { StackSettings } from "../../packages/control/infra/stack.ts";
import type { ProvisioningPlan, ProvisioningStep } from "../../packages/core/provisioning/plan.ts";
import { STEP_CONNECTORS } from "../../packages/core/connector/lifecycle.ts";
import { NEW_MESSAGE_PROVIDER } from "../../packages/core/connector/manifest.ts";

// The pitch as control stores it: the figure the plan answers to, and the partners and packets its bill names.
export type Pitched = { stack_budget_cents: number; partners: readonly string[]; packets: Readonly<Record<string, Omit<ProvisioningStep, "id">>> };

// The pilot's pitch: a $25 stack at the known partners' company accounts, so it carries no onboarding packet. The GM's
// launch plan session (scripts.ts) builds its plan from it, and its app is the one the night deploys. The stack commits
// the app's and the DNS zone's three months and the domain's twelve-month term at the night's three-month horizon:
// 300 x 3 + 50 x 3 + 109 x 12.
export const PILOT_PITCH = { name: "Rehearsal digest", stack_budget_cents: 2_500, offer_kind: "digital", partners: ["stripe", "sendgrid"], owner_minutes: 0 } as const;
export const PILOT_APP = "pilot-web";
// The pilot's sending domain, an App Service domain its launch plan's domain step buys (spec 18's standard stack), on
// which its SendGrid step names the sender. `.example` is reserved (RFC 2606), so the name can never be a real domain.
export const PILOT_DOMAIN = "rehearsal-digest.example";
export const PILOT_SENDER = { email: `hello@${PILOT_DOMAIN}`, name: PILOT_PITCH.name } as const;
// The settings control fills the stack's templates from (L156, packages/control/infra/stack.ts), which run.ts gives
// control's main: the executor's groups, region and VM, the vault, the CI image and its identity, and the owner's
// registrant, who accepted the registrar's agreements for `.example`.
const SUBSCRIPTION = "00000000-0000-4000-8000-00000000000a";
export const HOSTING = {
	// The ventures' Container Apps apps' subscription and resource group, where the executor's deployer previews and releases.
	VENTURE_APPS: `${SUBSCRIPTION}/rg-ventures`,
	VENTURE_LOCATION: "eastus2",
	// The internal GitLab's VM, which the executor's GitLab path starts, stops and backs up on the fake Azure.
	GITLAB_VM: `/subscriptions/${SUBSCRIPTION}/resourceGroups/rg-office-tools/providers/Microsoft.Compute/virtualMachines/vm-gitlab`,
	GITLAB_LOCATION: "eastus2",
	KEY_VAULT_URL: "https://kv-rehearsal.vault.azure.net",
	CI_IMAGE: `officerehearsal.azurecr.io/ci@sha256:${"c1".repeat(32)}`,
	CI_IDENTITY_ID: `/subscriptions/${SUBSCRIPTION}/resourceGroups/rg-office/providers/Microsoft.ManagedIdentity/userAssignedIdentities/ci-pull`,
	DOMAIN_REGISTRANT: JSON.stringify({ nameFirst: "Agentic First", nameLast: "LLC", organization: "Agentic First LLC", email: "domains@agenticfirst.example", phone: "+1.8015550100", address1: "100 Virtual Mailbox Way", city: "Salt Lake City", state: "UT", postalCode: "84101", country: "US", agreements: { example: ["DNRA", "DNPA"] }, agreedAt: "2026-12-19T00:00:00Z", agreedBy: "203.0.113.10" }),
} as const satisfies StackSettings;
// The pilot's shared support mailbox in the owner's tenant, which its launch plan's mailbox step names.
export const PILOT_MAILBOX = `support@${PILOT_DOMAIN}`;

const none = { setup_cents: 0, monthly_cents: 0, min_term_months: 0, owner_minutes: 0 };

export function launchPlan(x: { business: string; app: string; pitch: Pitched }): ProvisioningPlan {
	const stack: ProvisioningStep[] = [
		{ id: "repo", kind: "configure", title: "The venture's private project on the internal GitLab", needs: [], creates: { kind: "repository", name: x.app }, ...none, owner_role: "platform-lead", teardown: "archive the project read-only" },
		{ id: "runner", kind: "change_plan", title: "The venture's ephemeral CI runner, a Container Apps job", needs: ["repo"], creates: { kind: "resource", name: `${x.app}-runner` }, ...none, owner_role: "platform-lead", connector: "gitlab-runner", teardown: "remove the job through a removal plan" },
		{ id: "app", kind: "change_plan", title: "The venture's Container Apps app, scaled to zero", needs: ["repo"], creates: { kind: "resource", name: x.app }, ...none, monthly_cents: 300, cancellation: "api", owner_role: "gm", connector: "azure-containerapps", teardown: "remove the app through a removal plan" },
		// Spec 18's sending domain: an App Service domain on a twelve-month term, which renews when nobody decides.
		// Its record names its DNS zone, so the zone comes first (L156).
		{ id: "dns", kind: "change_plan", title: "The DNS zone of the venture's domain", needs: [], creates: { kind: "resource", name: `${x.app} zone` }, ...none, monthly_cents: 50, cancellation: "api", owner_role: "gm", on_no_decision: "renew", after_dispute_window: true, teardown: "remove the zone after the dispute window" },
		{ id: "domain", kind: "change_plan", title: "The venture's sending domain, an App Service domain billed yearly", needs: ["dns"], creates: { kind: "domain", name: `${x.app} domain` }, ...none, monthly_cents: 109, min_term_months: 12, cancellation: "api", owner_role: "gm", on_no_decision: "renew", after_dispute_window: true, teardown: "turn off auto-renew after the dispute window" },
		// The support mailbox's app in the owner's tenant. Its m365-mail connector comes from a configure step (spec 03's
		// connector lifecycle, STEP_CONNECTORS): the operator writes the app and the mailbox into the vault (m365 bootstrap
		// step 1), and the connector serves the venture's launch tests while it incubates.
		{ id: "mailbox", kind: "configure", title: "The venture's support mailbox and its own Entra app in the owner's Microsoft 365 tenant", needs: [], creates: { kind: "setting", name: `${x.app} support mailbox` }, ...none, owner_role: "gm", connector: "m365-mail", teardown: "remove the shared mailbox after the last customer notice" },
	];
	const partners = x.pitch.partners.map((p): ProvisioningStep => {
		const packet = x.pitch.packets[p];
		if (packet) return { ...packet, id: p };
		const connector = STEP_CONNECTORS[p]?.step === "configure" ? { connector: p } : {};
		// The sending setup names its sender on the domain the domain step bought, so it waits for that step.
		const needs = p === NEW_MESSAGE_PROVIDER ? ["domain"] : [];
		return { id: p, kind: "configure", title: `The venture's setup inside the company's ${p} account`, needs, creates: { kind: "setting", name: `${x.app} at ${p}` }, ...none, owner_role: "gm", ...connector, teardown: `remove the venture's setup at ${p}` };
	});
	return { id: "launch", business: x.business, stack_budget_cents: x.pitch.stack_budget_cents, steps: [...stack, ...partners] };
}

// roles/gm: "At Incubate you turn the bill of materials into a provisioning plan and `submit` it."
export const LAUNCH_PLAN_ACT = (plan: ProvisioningPlan) => [{ tool: "submit", input: { record: { kind: "provisioning.plan", plan } } }];
