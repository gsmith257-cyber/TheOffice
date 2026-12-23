// What a session writes whose shape only control's parsers held (L152). First the drafts of `request_action`: each action
// kind an agent requests itself, with what it does and the shape of every field, as the `records` view lists them. control
// adds the company, and the task's business when the draft names none, so no draft needs an id its session was never
// given. Then the two plans, a change plan and a provisioning plan, and an onboarding packet's draft manifest.
import { type ActionKind, REQUESTERS, type RoleTitle } from "../../core/authority/kinds.ts";
import { STEP_CONNECTORS } from "../../core/connector/lifecycle.ts";
import { ENVIRONMENTS, METHODS } from "../../core/connector/manifest.ts";
import { CHANGES } from "../../core/infra/plan.ts";
import { DATA_CLASSES, RAILS } from "../../core/authority/kinds.ts";
import { CATEGORIES } from "../../core/treasury/policy.ts";

const CENTS = "a whole number of cents, 0 or more";
const CONNECTOR = "a con_ id of your venture";
const DATA = "a list of the data classes the message carries: public, business_internal, customer_personal, and so on";
const TERMS = `{ period: once or month, unit_cents, min_term_months: 0 when bought once, fees_cents, tax_cents, usage_cap_cents }, each amount ${CENTS}`;

type Asked = { does: string; fields: Record<string, string>; optional?: Record<string, string> };

// The kinds another path makes, so no session drafts them: a change plan, a staffing request and an approved library
// version each make their own, and the owner's resume makes the restart of a paused subscription.
export const MADE_ELSEWHERE = ["infra.change", "staffing.request", "library.publish", "billing.resume"] as const satisfies readonly ActionKind[];

// The kinds authority refuses as registry_unavailable, since no connector exists that they could act on, so no session is
// offered them.
export const UNBUILT = ["connector.grant_scope", "connector.set_data_classes", "ads.pause", "mail.cancel_scheduled"] as const satisfies readonly ActionKind[];

export const DRAFTS: Record<Exclude<ActionKind, (typeof MADE_ELSEWHERE | typeof UNBUILT)[number]>, Asked> = {
	purchase: {
		does: "buy from a registered vendor. It reserves the whole commitment, and once it is approved the owner makes the purchase by hand from the weekly batch, within 7 days, so your task may wait on it",
		fields: { vendor: "the vendor's key in the vendors view", account: "the four-digit ledger account the cost belongs in", category: `one of ${CATEGORIES.join(", ")}`, ceilings: "a list of the cel_ ids it draws on: all your venture's own, and the loss cap of the test it pays for", experiment: "the exp_ id of your venture's market test when this buys its advertising, else null", terms: TERMS, instructions: "what the owner buys, step by step: the plan's name and each setting to choose. Never a card number, a password or a person's details" },
		optional: { provisioning: "{ plan: a prv_ id, step: the step's name }, for a launch plan's purchase step" },
	},
	refund: { does: "refund a charge of your venture, whole or in part", fields: { charge: "the processor's charge id", amount_cents: CENTS } },
	"mail.send": {
		does: "send a message to one customer, or answer one lead. The text goes beside the draft, as the call's body",
		fields: { to: "{ customer: a customer's id } for a new message, or { lead: a lead's id } for a reply", data: DATA },
		optional: { purpose: "campaign, or { transactional: { order: the order's reference } } or { transactional: { charge: the charge's id } } for a message about that customer's own order. A reply names none" },
	},
	"vendor.update_payment_details": { does: "change how a vendor is paid. The new details work 72 hours after the owner approves them", fields: { vendor: "the vendor's key in the vendors view", checkout_domain: "a lower-case domain name", payment_ref: "the payment method's name, never a card number", confirmed_via: "how the change was confirmed with the vendor" } },
	"card.create": { does: "ask for a company card, which the owner makes by hand once the CEO and the Controller approve it", fields: { monthly_limit_cents: CENTS } },
	"card.raise_limit": { does: "raise a card's monthly limit, by the owner's hand", fields: { card: "the card's name", monthly_limit_cents: CENTS } },
	"card.unfreeze": { does: "unfreeze a card, by the owner's hand", fields: { card: "the card's name" } },
	"billing.pause": { does: "pause a venture's subscriptions at its processor", fields: { connector: CONNECTOR, void_open_invoices: "true or false" } },
	"ledger.correction": { does: "reverse a posted entry and post its replacement", fields: { entry: "the jnl_ id of the entry to reverse", replacement: "{ effectiveOn: a day YYYY-MM-DD, memo, legs: a list of { account, business: a biz_ id or null, amount: cents, a debit above zero and a credit below } that sums to zero }" } },
	"venture.wind_down": { does: "close your venture", fields: { reason: "why it should close, with the evidence" } },
	"venture.release_tranche": { does: "add the next tranche to what your venture may spend", fields: { amount_cents: "a whole number of cents above zero", purpose: "what the money is for", stop_condition: "the result that ends the spending" } },
	"deploy.release": { does: "release a commit QA passed to your venture's app", fields: { commit: "the 40-digit commit id", app: "the app's name", rollback: "the serving revision to return to, or null before the first release", fixes: "a list of the tkt_ ids in review whose fix the commit holds" } },
	"customer.change_contact": { does: "ask for a customer's contact change. The draft names no address", fields: { customer: "the customer's id", lead: "the lead's id, whose sender is the new address" } },
	"gitlab.create_project": { does: "make your venture's project on the internal GitLab", fields: {} },
};
const EXPIRES = "an instant, YYYY-MM-DDTHH:MM:SSZ, after which nobody may approve it";

// What a title may ask for, as its `records` view lists it.
export const draftsOf = (t: RoleTitle) =>
	Object.entries(DRAFTS)
		.filter(([kind]) => (REQUESTERS[kind as ActionKind] ?? [t]).includes(t))
		.map(([kind, d]) => ({ kind, does: d.does, fields: { ...d.fields, ...Object.fromEntries(Object.entries(d.optional ?? {}).map(([k, s]) => [`${k}?`, s])), expires_at: EXPIRES } }));

// The plans -----------------------------------------------------------------------------------------------------------

const CLASSES = `a list of ${DATA_CLASSES.join(", ")}`;

// A change plan's body (packages/core/infra/plan.ts). control adds the company, and the plan's business when it names none.
export const CHANGE_PLAN = `{ provider: azure, region: such as westus3, resources: [{ id: the Azure resource id, change: one of ${CHANGES.join(", ")}, size: the SKU or size in words, template: { item: the lib_ id of the approved infra item that makes it, version, sha256: the version's template hash, variables: { parameter: text } }, with no variables for a template the hosting view lists, since control fills them in }], cost: { terms: ${TERMS}, price_source: the price page or API you read, priced_on: YYYY-MM-DD }, lifetime: { until: an instant } or { removal_condition: text }, data: ${CLASSES}, network: { public_endpoint: true or false, egress: [host names] }, rollback: how to undo it, test: what shows it works, incident: the tkt_ id of the open S1 the CEO may approve it for alone, else null, expires_at: an instant }`;

// A connector's manifest (packages/core/connector/manifest.ts), as the packet of a vendor the company has never used drafts it.
const FEED = "{ operation: one of its operations } or { none: why it has none }";
export const MANIFEST = `{ provider, rail: one of ${RAILS.join(", ")}, none, owner: the title that answers for it, vendor, endpoints: [host names], sdk_version, environment: one of ${ENVIRONMENTS.join(", ")}, operations: { name: { effect: read or write, method: one of ${METHODS.join(", ")}, host: one of endpoints, path, query: { key: a fixed value, or null when each call sets it } } } with an account.read, data_classes: ${CLASSES}, auth: { method, secrets: [names, never values], scopes: [names] }, automated_access: { allowed: true or false, clause: the terms' words, checked_on: YYYY-MM-DD }, price, rate_limits, retry: { idempotency: true or false, lookup: an operation or null, max_landing_seconds, key_lifetime_seconds }, approvals: [text], audit_fields: [names], usage_feed: ${FEED}, effects_feed: ${FEED}, account: { owner_login, recovery_email, owner_recoverable_verified_at: null }, bootstrap_steps: [text], expiry, revocation, recovery }`;

// A step of a provisioning plan (packages/core/provisioning/plan.ts).
const MAKES = Object.entries(STEP_CONNECTORS).map(([provider, x]) => `${provider} by a ${x.step} step`).join(", ");
const STEP = `{ id, kind: one of configure, change_plan, purchase, owner_exception, title, needs: [the ids of the steps it waits for], creates?: { kind: one of account, resource, repository, domain, subscription, setting, name }, setup_cents, monthly_cents, min_term_months, owner_minutes: 0 but on an owner_exception, owner_role: the accountable title, such as gm or platform-lead, teardown?: how what it creates is removed, which every step that creates something needs, cancellation?: api, billing_page or owner, which every monthly charge needs, licensed?: true, with license_case: its decided case_ id, connector?: the connector it makes (${MAKES}), notice_days?, on_no_decision?: renew or cancel, after_dispute_window?: true when its teardown waits for the dispute window, packet?: { vendor, provider: the vendor's connector, quote_cents, cancellation, terms_case: a decided case_ id, steps: [what the owner does], and for a vendor the company never used plan, quoted_on: YYYY-MM-DD, why_new, manifest, verify: what control checks after the sign-up }, which every owner_exception needs, self_hosted?: { public_endpoint: false, idle_stop_minutes: a number, or null with always_on_reason, security_patch_days, backup: { data, config, secrets_in_vault, restore_tested }, admin: { agents_sign_in, break_glass: owner_ssh_key or none } } }, each amount ${CENTS}`;
export const PROVISIONING_PLAN = `{ id: a label of your own, such as launch, stack_budget_cents: your pitch's, steps: [${STEP}] }. A step at a vendor the company never used copies its packet from the pitch unchanged. A packet's manifest is ${MANIFEST}`;
export const PACKETS = `for each partner at a vendor the company never used, { partner: a provisioning plan's owner_exception step without its id }. A step is ${STEP}. Its packet's manifest is ${MANIFEST}`;

// The kinds of `submit` that server.ts handles itself and whose shape no other text gives.
export const plansOf = (t: RoleTitle) =>
	t === "gm" ? [{ kind: "provisioning.plan", does: "file your venture's launch provisioning plan. A refusal names each step and what is wrong with it", fields: { plan: PROVISIONING_PLAN } }] : [];
