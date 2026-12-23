// Typed action requests (docs/spec/04-authority.md#approval-binds-the-whole-action). An agent submits a Draft, which
// names registry ids. control resolves it into an Action, which carries the resolved destination, and the digest
// covers the Action. The executor uses only the Action's fields, and for a mail.send the one row it binds (L47).
import { createHash } from "node:crypto";
import { type Cents, parseCents } from "../cents.ts";
import { type ActionRequestId, type BusinessId, type CeilingId, type ChangePlanId, type ConnectorId, type ExperimentId, type HoldId, type JournalEntryId, type LegalEntityId, type LibraryItemId, parseId, type ProvisioningPlanId, type StaffingRequestId } from "../ids.ts";
import type { StaffingTerms } from "../staffing/staffing.ts";
import type { Parsed } from "../parse.ts";
import { type Instant, listOf, oneOf, type Parser, parseInstant, parseKey, type VendorKey } from "../treasury/keys.ts";
import { CATEGORIES, type Category } from "../treasury/policy.ts";
import { type ActionKind, DATA_CLASSES, type DataClass, isActionKind } from "./kinds.ts";

declare const accountBrand: unique symbol;
// A ledger account code from the chart in docs/spec/05-treasury.md#ledger.
export type LedgerAccount = string & { readonly [accountBrand]: true };

// G-13: a purchase carries its terms, and its amount is computed from them, never typed in.
export interface Terms {
	period: "once" | "month";
	unit_cents: Cents;
	min_term_months: number;
	fees_cents: Cents;
	tax_cents: Cents;
	usage_cap_cents: Cents;
}

type Base<K extends ActionKind> = { kind: K; entity: LegalEntityId; expires_at: Instant };
type InBusiness<K extends ActionKind> = Base<K> & { business: BusinessId };
type EntityWide<K extends ActionKind> = Base<K> & { business: null };

export type LedgerDraftLeg = { account: LedgerAccount; business: BusinessId | null; amount: Cents };

// The provisioning plan step a purchase buys for (docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses).
// Only that step registers its subscription; a purchase without one is bought outside a plan.
export type ProvisioningRef = { plan: ProvisioningPlanId; step: string };

// L41: why a new message to a customer is sent. A transactional message names an order or charge of that customer,
// which authority resolves to the sale's charge, and never asks the launch gate. A campaign asks it, and so does a
// message that names no purpose. A reply to a lead answers that lead's message and names none.
export type MailPurpose = "campaign" | { transactional: { order: string } | { charge: string } };

// L163: a purchase says what to buy and with which settings, since the owner makes it by hand.
export const INSTRUCTIONS_MAX = 4_000;

export type Drafts = {
	purchase: InBusiness<"purchase"> & { vendor: VendorKey; account: LedgerAccount; category: Category; ceilings: readonly CeilingId[]; experiment: ExperimentId | null; terms: Terms; instructions?: string; provisioning?: ProvisioningRef };
	refund: InBusiness<"refund"> & { charge: string; amount_cents: Cents };
	"mail.send": InBusiness<"mail.send"> & { to: { customer: string } | { lead: string }; body_sha256: string; data: readonly DataClass[]; purpose?: MailPurpose };
	"connector.grant_scope": InBusiness<"connector.grant_scope"> & { connector: ConnectorId; scopes: readonly string[] };
	"connector.set_data_classes": InBusiness<"connector.set_data_classes"> & { connector: ConnectorId; data: readonly DataClass[] };
	"vendor.update_payment_details": EntityWide<"vendor.update_payment_details"> & { vendor: VendorKey; checkout_domain: string; payment_ref: string; confirmed_via: string };
	"card.create": EntityWide<"card.create"> & { monthly_limit_cents: Cents };
	"card.raise_limit": EntityWide<"card.raise_limit"> & { card: string; monthly_limit_cents: Cents };
	"card.unfreeze": EntityWide<"card.unfreeze"> & { card: string };
	"billing.pause": InBusiness<"billing.pause"> & { connector: ConnectorId; void_open_invoices: boolean };
	"ads.pause": InBusiness<"ads.pause"> & { connector: ConnectorId };
	"mail.cancel_scheduled": InBusiness<"mail.cancel_scheduled"> & { connector: ConnectorId };
	"ledger.correction": Base<"ledger.correction"> & { business: BusinessId | null; entry: JournalEntryId; replacement: { effectiveOn: string; memo: string; legs: readonly LedgerDraftLeg[] } };
	"venture.wind_down": InBusiness<"venture.wind_down"> & { reason: string };
	// The amount joins what the venture may already spend: its tranche ceiling rises by it.
	"venture.release_tranche": InBusiness<"venture.release_tranche"> & { amount_cents: Cents; purpose: string; stop_condition: string };
	"billing.resume": InBusiness<"billing.resume"> & { connector: ConnectorId; pause: ActionRequestId };
	// A change plan's cost: a venture's plan names its business, and company hosting none (G-55).
	"infra.change": Base<"infra.change"> & { business: BusinessId | null; plan: ChangePlanId; category: Category; ceilings: readonly CeilingId[] };
	// A staffing request names the stf_ record control filed: a venture's names its business, a department's none.
	"staffing.request": Base<"staffing.request"> & { business: BusinessId | null; staffing: StaffingRequestId };
	// PR-12e: a release of a commit of the venture's repository to its Container Apps app, with the revision it rolls
	// back to (docs/spec/16-objectives-and-delivery.md#releases). A null rollback is refused by control, not the parser.
	// `fixes`: the venture's tickets whose fix this release ships, each in review; they do not block it.
	"deploy.release": InBusiness<"deploy.release"> & { commit: string; app: string; rollback: string | null; fixes: readonly string[] };
	// G-23 and L60: the customer, and the lead the customer sent from the new address, by its Graph id as a reply names
	// its lead. No draft names an address: control reads the lead's sender (G-25).
	"customer.change_contact": InBusiness<"customer.change_contact"> & { customer: string; lead: string };
	// The venture's project is named for its business, so the GM names nothing else.
	"gitlab.create_project": InBusiness<"gitlab.create_project">;
	// A library version to publish: a company item names no business, a venture's private item its own.
	"library.publish": Base<"library.publish"> & { business: BusinessId | null; item: LibraryItemId; version: string };
};

// A call that puts back what a stop runbook write changed, as the write's provider.called row recorded it. `expect`:
// what the adapter read of the target when it wrote, so a restore runs only on a target still as the write left it.
export type Restore = {
	operation: string;
	params: Readonly<Record<string, string>>;
	query: Readonly<Record<string, string>>;
	body: Readonly<Record<string, unknown>> | null;
	key: null;
	expect: Readonly<Record<string, unknown>>;
};
// A restore as a provider.called row stored it. Main's pause at 79dda82 stored each with no `expect`, so a resume run
// cannot tell that target is still as the write left it, and leaves it.
export type StoredRestore = Omit<Restore, "expect"> & { expect?: Restore["expect"] };

// What control adds when it resolves a draft. Every value comes from a registry no agent can write.
export type Resolved = {
	// action.merchant and action.account are what the ledger matches a bank line on (docs/spec/05-treasury.md).
	purchase: { merchant: string; checkout_domain: string; payment_details: string; quoted_at: Instant; amount_cents: Cents; currency: "USD" };
	refund: { original_charge: string; currency: "USD" };
	// L47 (G-25): a mail.send stores no address. It binds its one recipient by an immutable row and that row address's
	// SHA-256, `recipient_sha256`, which the digest covers. A reply binds its lead's mail_message, `thread`: the connector
	// it came in through, the mailbox and its graph_id. A new message binds the customer_contact row control chose,
	// `contact`, by its seq as the database's decimal text; null for a reply. A transactional message carries the charge
	// of the sale it is about.
	"mail.send": { recipient_sha256: string; in_pattern: boolean; thread: { connector: ConnectorId; mailbox: string; message: string } | null; contact: string | null; sale?: string };
	"connector.grant_scope": { provider: string; in_pattern: boolean };
	"connector.set_data_classes": { provider: string; in_pattern: boolean };
	"vendor.update_payment_details": { merchant: string; usable_after_hours: 72 };
	"card.create": Record<never, never>;
	"card.raise_limit": Record<never, never>;
	"card.unfreeze": Record<never, never>;
	// The owner stop the pause acts for: the earliest in force that covers it, or null for a pause no stop made, which
	// no resume restores.
	"billing.pause": { provider: string; stop: HoldId | null };
	"ads.pause": { provider: string };
	"mail.cancel_scheduled": { provider: string };
	"ledger.correction": Record<never, never>;
	"venture.wind_down": Record<never, never>;
	"venture.release_tranche": Record<never, never>;
	// The restores of the pause's writes that landed or whose answer was lost, one per target, and whether the pause
	// voided invoices: what the owner approves restarting.
	"billing.resume": { provider: string; void_open_invoices: boolean; restores: readonly StoredRestore[] };
	// The plan's digest, so an approval covers that plan and no other, its provider's vendor row, and the monthly cost as
	// treasury's terms. The amount is the recurring cost rule's: the horizon times the monthly cost.
	"infra.change": { plan_digest: string; vendor: VendorKey; merchant: string; account: LedgerAccount; terms: Terms; amount_cents: Cents; currency: "USD" };
	// The filed request's terms, its decider among them, so an approval covers that hire and route and no other.
	"staffing.request": { terms: StaffingTerms };
	// The revision the release makes, the image its preview runs, by digest (L141), and the evidence control found: the
	// commit's green pipeline and QA's preview pass.
	"deploy.release": { revision: string; image: string; pipeline: number; preview_check: string };
	// L53 (G-25): the change stores no address. `thread` binds the lead's mail_message as a reply's does (L60), and
	// `requested` binds its sender, the new address, by the contact_request row control wrote from it, its seq as decimal
	// text, and the address's SHA-256. `previous` binds the latest confirmed contact, where the confirmation link goes,
	// as L47 binds a recipient: its customer_contact row's seq and its address's SHA-256. The change sends nothing
	// itself, so it stays in pattern and the venture's GM approves it.
	"customer.change_contact": { thread: { connector: ConnectorId; mailbox: string; message: string }; requested: { seq: string; sha256: string }; previous: { contact: string; sha256: string }; in_pattern: true };
	// The project's name and path in the ventures group, the business id in lower case as the GitLab connector names it,
	// and the name@version dependencies the business's decided license_exception cases allow, sorted: what installCi
	// writes to the project at execution (A12). control reads both at submit, so the GM's approval covers them.
	"gitlab.create_project": { project: string; exceptions: readonly string[] };
	// The item's slug and the 40-digit commit its approved version names: the tag the executor publishes and protects.
	"library.publish": { slug: string; commit: string };
};

export type DraftOf<K extends ActionKind> = Drafts[K];
export type ActionOf<K extends ActionKind> = Drafts[K] & Resolved[K];

// L47: what the executor hands a mail adapter: the stored mail.send and the address it read at send time from the row
// the action binds, only once that address hashed to recipient_sha256. Only the executor's memory holds it.
export type Addressed = ActionOf<"mail.send"> & { address: string };
// The SHA-256 a mail.send binds: of the address exactly as its row stores it, in lowercase hex.
export const recipientSha256 = (address: string): string => createHash("sha256").update(address, "utf8").digest("hex");
export type Draft = { [K in ActionKind]: DraftOf<K> }[ActionKind];
export type Action = { [K in ActionKind]: ActionOf<K> }[ActionKind];

// G-23: a new payee's details are usable this long after the owner approves them.
export const PAYMENT_DETAILS_DELAY_HOURS = 72;

// A return names fields of the request schema, never free text (docs/spec/04-authority.md#escalating-a-question). It
// never names `business`: the task fixes it, and a request for another business is a new task.
export const RETURNABLE_FIELDS: { [K in ActionKind]: readonly Exclude<keyof Drafts[K], "kind" | "entity" | "business">[] } = {
	purchase: ["vendor", "account", "category", "ceilings", "experiment", "terms", "instructions", "expires_at"],
	refund: ["charge", "amount_cents", "expires_at"],
	"mail.send": ["to", "body_sha256", "data", "purpose", "expires_at"],
	"connector.grant_scope": ["connector", "scopes", "expires_at"],
	"connector.set_data_classes": ["connector", "data", "expires_at"],
	"vendor.update_payment_details": ["vendor", "checkout_domain", "payment_ref", "confirmed_via", "expires_at"],
	"card.create": ["monthly_limit_cents", "expires_at"],
	"card.raise_limit": ["card", "monthly_limit_cents", "expires_at"],
	"card.unfreeze": ["card", "expires_at"],
	"billing.pause": ["connector", "void_open_invoices", "expires_at"],
	"ads.pause": ["connector", "expires_at"],
	"mail.cancel_scheduled": ["connector", "expires_at"],
	"ledger.correction": ["entry", "replacement", "expires_at"],
	"venture.wind_down": ["reason", "expires_at"],
	"venture.release_tranche": ["amount_cents", "purpose", "stop_condition", "expires_at"],
	"billing.resume": ["connector", "pause", "expires_at"],
	"infra.change": ["plan", "category", "ceilings", "expires_at"],
	"staffing.request": ["staffing", "expires_at"],
	"deploy.release": ["commit", "app", "rollback", "fixes", "expires_at"],
	"customer.change_contact": ["customer", "lead", "expires_at"],
	"gitlab.create_project": ["expires_at"],
	"library.publish": ["item", "version", "expires_at"],
};
export type ReturnableField = (typeof RETURNABLE_FIELDS)[ActionKind][number];

// Parsing at the boundary: each kind's fields and their parsers.
type Spec = Record<string, Parser<unknown>>;
const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const fail = (path: string, what: string): Parsed<never> => ({ ok: false, errors: [`${path} must be ${what}`] });
const id = <K extends Parameters<typeof parseId>[0]>(k: K): Parser<unknown> => (raw, path) => parseId(k, raw, path);
const nullable = (p: Parser<unknown>): Parser<unknown> => (raw, path) => (raw === null ? ok(null) : p(raw, path));
const optional = (p: Parser<unknown>): Parser<unknown> => (raw, path) => (raw === undefined ? ok(undefined) : p(raw, path));
const text: Parser<unknown> = (raw, path) => parseKey(raw, path);
const prose = (max: number): Parser<unknown> => (raw, path) => (typeof raw === "string" && raw.trim() && raw.length <= max && !raw.includes("\u0000") ? ok(raw) : fail(path, `text of 1 to ${max} characters`));
const bool: Parser<unknown> = (raw, path) => (typeof raw === "boolean" ? ok(raw) : fail(path, "true or false"));
export const nat: Parser<unknown> = (raw, path) => (Number.isSafeInteger(raw) && (raw as number) >= 0 ? ok(raw) : fail(path, "a nonnegative integer"));
const cents: Parser<unknown> = (raw, path) => {
	const c = parseCents(raw, path);
	return c.ok && c.value < 0 ? fail(path, "nonnegative") : c;
};
const sha256: Parser<unknown> = (raw, path) => (typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw) ? ok(raw) : fail(path, "a SHA-256 in lowercase hex"));
const account: Parser<unknown> = (raw, path) => (typeof raw === "string" && /^[0-9]{4}$/.test(raw) ? ok(raw) : fail(path, "a four-digit ledger account"));
const domain: Parser<unknown> = (raw, path) => (typeof raw === "string" && /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(raw) ? ok(raw) : fail(path, "a lowercase domain name"));
export const object = (spec: Spec): Parser<unknown> => (raw, path) => {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail(path, "an object");
	const r = raw as Record<string, unknown>;
	const errors = Object.keys(r).filter((k) => !Object.hasOwn(spec, k)).map((k) => `${path}.${k} is not a field`);
	const out: Record<string, unknown> = {};
	for (const [k, p] of Object.entries(spec)) {
		const v = p(r[k], `${path}.${k}`);
		// An optional field left out stays out, so the action's canonical JSON and digest are as before.
		if (v.ok) {
			if (v.value !== undefined) out[k] = v.value;
		} else errors.push(...v.errors);
	}
	return errors.length ? { ok: false, errors } : ok(out);
};
const either = (a: Parser<unknown>, b: Parser<unknown>): Parser<unknown> => (raw, path) => {
	const x = a(raw, path);
	return x.ok ? x : b(raw, path);
};
const terms = object({ period: oneOf(["once", "month"]), unit_cents: cents, min_term_months: nat, fees_cents: cents, tax_cents: cents, usage_cap_cents: cents });
const leg = object({ account, business: nullable(id("business")), amount: (raw, path) => parseCents(raw, path) });
const dataClasses = listOf(oneOf(DATA_CLASSES));

const COMMON: Spec = { kind: text, entity: id("legal_entity"), expires_at: parseInstant };
const business = { business: id("business") };
const entityWide = { business: (raw: unknown, path: string) => (raw === null ? ok(null) : fail(path, "null for an entity-wide action")) };
const DRAFT_SPECS: Record<ActionKind, Spec> = {
	purchase: { ...business, vendor: text, account, category: oneOf(CATEGORIES), ceilings: listOf(id("ceiling")), experiment: nullable(id("experiment")), terms, instructions: optional(prose(INSTRUCTIONS_MAX)), provisioning: optional(object({ plan: id("provisioning_plan"), step: text })) },
	refund: { ...business, charge: text, amount_cents: cents },
	"mail.send": {
		...business,
		to: either(object({ customer: text }), object({ lead: text })),
		body_sha256: sha256,
		data: dataClasses,
		purpose: optional(either(oneOf(["campaign"]), object({ transactional: either(object({ order: text }), object({ charge: text })) }))),
	},
	"connector.grant_scope": { ...business, connector: id("connector"), scopes: listOf(text) },
	"connector.set_data_classes": { ...business, connector: id("connector"), data: dataClasses },
	"vendor.update_payment_details": { ...entityWide, vendor: text, checkout_domain: domain, payment_ref: text, confirmed_via: text },
	"card.create": { ...entityWide, monthly_limit_cents: cents },
	"card.raise_limit": { ...entityWide, card: text, monthly_limit_cents: cents },
	"card.unfreeze": { ...entityWide, card: text },
	"billing.pause": { ...business, connector: id("connector"), void_open_invoices: bool },
	"ads.pause": { ...business, connector: id("connector") },
	"mail.cancel_scheduled": { ...business, connector: id("connector") },
	"ledger.correction": { business: nullable(id("business")), entry: id("journal_entry"), replacement: object({ effectiveOn: text, memo: text, legs: listOf(leg) }) },
	"venture.wind_down": { ...business, reason: text },
	"venture.release_tranche": { ...business, amount_cents: (raw, path) => (Number.isSafeInteger(raw) && (raw as number) > 0 ? ok(raw) : fail(path, "a whole number of cents above zero")), purpose: text, stop_condition: text },
	"billing.resume": { ...business, connector: id("connector"), pause: id("action_request") },
	"infra.change": { business: nullable(id("business")), plan: id("change_plan"), category: oneOf(CATEGORIES), ceilings: listOf(id("ceiling")) },
	"staffing.request": { business: nullable(id("business")), staffing: id("staffing_request") },
	"deploy.release": { ...business, commit: (raw, path) => (typeof raw === "string" && /^[0-9a-f]{40}$/.test(raw) ? ok(raw) : fail(path, "a 40-digit commit id")), app: (raw, path) => (typeof raw === "string" && /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(raw) ? ok(raw) : fail(path, "a Container Apps app name")), rollback: nullable(text), fixes: listOf(id("ticket")) },
	"customer.change_contact": { ...business, customer: text, lead: text },
	"gitlab.create_project": { ...business },
	// A version as migration 0039's library_version holds it.
	"library.publish": { business: nullable(id("business")), item: id("library_item"), version: (raw, path) => (typeof raw === "string" && /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/.test(raw) ? ok(raw) : fail(path, "a version major.minor.patch")) },
};

export function parseDraft(raw: unknown): Parsed<Draft> {
	const k = typeof raw === "object" && raw !== null ? (raw as { kind?: unknown }).kind : undefined;
	if (!isActionKind(k)) return fail("kind", "a registered action kind");
	const parsed = object({ ...COMMON, ...DRAFT_SPECS[k] })(raw, "action");
	if (!parsed.ok) return parsed;
	const d = parsed.value as Draft;
	if (d.kind === "purchase" && d.terms.period === "once" && d.terms.min_term_months !== 0) return fail("action.terms.min_term_months", "0 for a one-off purchase");
	return ok(d);
}
