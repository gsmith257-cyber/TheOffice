// Infrastructure change plans (docs/spec/16-objectives-and-delivery.md#infrastructure-changes), gate G-55. A role
// writes a plan, the review board approves it (board.ts), treasury reserves its cost, a GM, a director or the CEO
// delegates it to a named worker (grant.ts), and the executor applies it.
import { createHash } from "node:crypto";
import { parseCents } from "../cents.ts";
import { type BusinessId, type ChangePlanId, type LegalEntityId, parseId, type RoleId, type TicketId } from "../ids.ts";
import type { Parsed } from "../parse.ts";
import { nat, object, type Terms } from "../authority/action.ts";
import { canonical, type Digest } from "../authority/digest.ts";
import { DATA_CLASSES, type DataClass, type RoleTitle } from "../authority/kinds.ts";
import { type Instant, listOf, oneOf, type Parser, parseInstant, parseKey } from "../treasury/keys.ts";

declare const resourceBrand: unique symbol;
// An Azure Resource Manager resource id, lowercased. ARM names are case-insensitive, so two spellings of one id must
// compare equal: "Always perform a case-insensitive comparison of names" (Microsoft Learn, Naming rules and
// restrictions for Azure resources, read 2026-12-07).
export type ResourceId = string & { readonly [resourceBrand]: true };

// /subscriptions/{id}/resourcegroups/{group}/providers/{namespace}/{type}/{name}, then any child type and name pairs.
// No segment holds `?`, `#` or `%`, so the id is never a query, a fragment or an encoded path.
const ARM_ID = /^\/subscriptions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/resourcegroups\/[^/?#%]+\/providers\/[a-z0-9]+(\.[a-z0-9]+)+(\/[^/?#%]+\/[^/?#%]+)+$/;

export function parseResourceId(raw: unknown, path: string): Parsed<ResourceId> {
	const id = typeof raw === "string" ? raw.toLowerCase() : "";
	return ARM_ID.test(id) ? { ok: true, value: id as ResourceId } : { ok: false, errors: [`${path} must be an Azure resource id`] };
}

// What a plan does to each resource. A self-hosted tool's plan approves starting and stopping it in advance
// (docs/spec/18-venture-infrastructure.md#self-hosted-internal-tools); removal follows the same path as creation.
export const CHANGES = ["create", "resize", "remove", "start", "stop"] as const;
export type Change = (typeof CHANGES)[number];

// The `infra` library item whose JSON template makes a resource's change (docs/spec/19-company-library.md): the item,
// its version, the SHA-256 of the template's canonical JSON, and a value for each of the template's parameters. The
// plan's digest covers it. A resource that names none makes no provider call.
export type TemplateRef = { item: string; version: string; sha256: string; variables: Readonly<Record<string, string>> };
export type PlannedResource = { id: ResourceId; change: Change; size: string; template?: TemplateRef };

// A template's SHA-256: of its canonical JSON, so control, the library and the executor hash the same bytes.
export const templateSha = (template: unknown): string => createHash("sha256").update(canonical(template), "utf8").digest("hex");

// How long the resources live: an end time, or the condition that removes them.
export type Lifetime = { until: Instant } | { removal_condition: string };

// Every field the board checks (roles/review-board/SKILL.md, step 3). A plan with a field missing does not parse, so
// it never reaches a vote.
export type ChangePlanBody = {
	entity: LegalEntityId;
	// Null for company hosting, which belongs to no venture.
	business: BusinessId | null;
	provider: "azure";
	region: string;
	resources: readonly [PlannedResource, ...PlannedResource[]];
	// The monthly cost as treasury's terms, with the dated price it comes from. Treasury reserves it under the
	// recurring cost rule (docs/spec/05-treasury.md#recurring-costs).
	cost: { terms: Terms; price_source: string; priced_on: string };
	lifetime: Lifetime;
	data: readonly DataClass[];
	network: { public_endpoint: boolean; egress: readonly string[] };
	rollback: string;
	test: string;
	// The open S1 ticket a plan cites when the CEO approves it alone. Null on the board's path.
	incident: TicketId | null;
	expires_at: Instant;
};

export type PlanField = Exclude<keyof ChangePlanBody, "entity" | "business">;

export type Actor = { role: RoleId; title: RoleTitle };

// A stored plan. The digest covers the body, so a changed field is a new digest and needs new votes.
export type ChangePlan = { id: ChangePlanId; requester: Actor; digest: Digest; body: ChangePlanBody };

export const planDigest = (body: ChangePlanBody): Digest => createHash("sha256").update(canonical(body), "utf8").digest("hex") as Digest;

const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const fail = (path: string, what: string): Parsed<never> => ({ ok: false, errors: [`${path} must be ${what}`] });
const text: Parser<unknown> = parseKey;
const cents: Parser<unknown> = (raw, path) => {
	const c = parseCents(raw, path);
	return c.ok && c.value < 0 ? fail(path, "nonnegative") : c;
};
const day: Parser<unknown> = (raw, path) =>
	typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw) && new Date(`${raw}T00:00:00Z`).toISOString().startsWith(raw) ? ok(raw) : fail(path, "a date, YYYY-MM-DD");
const sha256: Parser<unknown> = (raw, path) => (typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw) ? ok(raw) : fail(path, "a SHA-256 in lowercase hex"));
const variables: Parser<unknown> = (raw, path) => {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail(path, "an object of text values");
	const bad = Object.entries(raw).find(([k, v]) => !/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(k) || typeof v !== "string" || v.length > 1000);
	return bad ? fail(`${path}.${bad[0]}`, "a parameter name with a text value of at most 1000 characters") : ok(raw);
};
const template = (raw: unknown, path: string) => (raw === undefined ? ok(undefined) : object({ item: (r, p) => parseId("library_item", r, p), version: text, sha256, variables })(raw, path));
const resource = object({ id: parseResourceId, change: oneOf(CHANGES), size: text, template });
const lifetime: Parser<unknown> = (raw, path) => {
	const until = object({ until: parseInstant })(raw, path);
	return until.ok ? until : object({ removal_condition: text })(raw, path);
};

const BODY = object({
	entity: (raw, path) => parseId("legal_entity", raw, path),
	business: (raw, path) => (raw === null ? ok(null) : parseId("business", raw, path)),
	provider: oneOf(["azure"]),
	region: text,
	resources: listOf(resource),
	cost: object({
		terms: object({ period: oneOf(["once", "month"]), unit_cents: cents, min_term_months: nat, fees_cents: cents, tax_cents: cents, usage_cap_cents: cents }),
		price_source: text,
		priced_on: day,
	}),
	lifetime,
	data: listOf(oneOf(DATA_CLASSES)),
	network: object({ public_endpoint: (raw, path) => (typeof raw === "boolean" ? ok(raw) : fail(path, "true or false")), egress: listOf(text) }),
	rollback: text,
	test: text,
	incident: (raw, path) => (raw === null ? ok(null) : parseId("ticket", raw, path)),
	expires_at: parseInstant,
});

// The boundary parser for a submitted plan: every field present, no unknown field, each resource named once.
export function parsePlan(raw: unknown): Parsed<ChangePlanBody> {
	const parsed = BODY(raw, "plan");
	if (!parsed.ok) return parsed;
	const body = parsed.value as ChangePlanBody;
	if (!body.resources.length) return fail("plan.resources", "a nonempty list");
	if (new Set(body.resources.map((r) => r.id)).size !== body.resources.length) return fail("plan.resources", "a list that names each resource once");
	if (body.cost.terms.period === "once" && body.cost.terms.min_term_months !== 0) return fail("plan.cost.terms.min_term_months", "0 for a one-off cost");
	return ok(body);
}

// The plan's lifecycle. The board's two votes and the CEO's S1 approval both lead to `approved`; nothing reaches
// `delegated` without `reserved`, or `applied` without `delegated`. An approved plan not yet applied can expire.
export const PLAN_STATES = ["submitted", "approved", "rejected", "returned", "reserved", "delegated", "applied", "failed", "expired"] as const;
export type PlanState = (typeof PLAN_STATES)[number];
export type PlanStep = "approve" | "reject" | "return" | "reserve" | "delegate" | "apply" | "fail" | "expire";

const LIFECYCLE: Readonly<Record<PlanState, Partial<Record<PlanStep, PlanState>>>> = {
	submitted: { approve: "approved", reject: "rejected", return: "returned", expire: "expired" },
	approved: { reserve: "reserved", expire: "expired" },
	reserved: { delegate: "delegated", expire: "expired" },
	delegated: { apply: "applied", fail: "failed", expire: "expired" },
	rejected: {},
	returned: {},
	applied: {},
	failed: {},
	expired: {},
};

export const nextState = (state: PlanState, step: PlanStep): PlanState | null => LIFECYCLE[state][step] ?? null;
