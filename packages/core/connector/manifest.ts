// Connector manifests (docs/spec/08-connectors.md#manifest) and when one may go live (gate G-24). control validates a
// manifest when a connector moves from tested to live, and the executor checks it again when it loads the connector.
import { DATA_CLASSES, type DataClass, RAILS, type Rail, ROLE_TITLES, type RoleTitle } from "../authority/kinds.ts";
import type { Parsed } from "../parse.ts";
import { type Instant, listOf, oneOf, type Parser, parseInstant, parseKey } from "../treasury/keys.ts";

export const ENVIRONMENTS = ["development", "production"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

// The provider that sends a business's new messages, transactional and marketing (docs/spec/08-connectors.md): control
// resolves a new message to a customer only while the business has a live connector of it, and the executor sends the
// message through that connector.
export const NEW_MESSAGE_PROVIDER = "sendgrid";

// The provider of a venture's runner connector: the business's vault scope that holds its runner token for its
// Container Apps job. The runner poll reads these rows itself (packages/executor/infra/runners.ts).
export const RUNNER_PROVIDER = "gitlab-runner";

// Providers with no effects feed, each with its reason. No call goes through such a connector, so it has no operation,
// egress host or effects feed for a manifest to name: the executor does not load it, and the audit job's reconcile does
// not list it. The executor's NOT_LOADED and the audit job both read this one list.
export const NO_EFFECTS_FEED: Readonly<Record<string, string>> = {
	[RUNNER_PROVIDER]: "a venture's runner token, read by the runner poll and its Container Apps job, with no call of its own",
};

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type Method = (typeof METHODS)[number];

// One allowed call. `host` is one of the manifest's endpoints, and `path` may hold `{name}` placeholders. `query` holds
// the query keys the operation allows: a string is a fixed value that every request carries and no call sets (Azure
// Resource Manager's `api-version`), and null a value the adapter sets per call (`$top`, `$skiptoken`).
// `checkout`: the operation opens a hosted checkout, so an S1 that holds the business's checkout holds it
// (docs/spec/16-objectives-and-delivery.md#qa-and-tickets). A manifest may leave it out, which means false.
export type Operation = { effect: "read" | "write"; method: Method; host: string; path: string; query: Readonly<Record<string, string | null>>; checkout?: boolean };

// A feed operation, or the reason the provider has none.
export type Feed = { operation: string } | { none: string };

export type Manifest = {
	provider: string;
	// The money rail the provider's account sits on, or none. An account that sends bank transfers holds the business's
	// cash, so its connector gets the bank allowlist (G-57).
	rail: Rail | "none";
	owner: RoleTitle;
	vendor: string;
	endpoints: readonly string[];
	sdk_version: string;
	environment: Environment;
	operations: Readonly<Record<string, Operation>>;
	data_classes: readonly DataClass[];
	auth: { method: string; secrets: readonly string[]; scopes: readonly string[] };
	automated_access: { allowed: boolean; clause: string; checked_on: string };
	price: string;
	rate_limits: string;
	// G-16: the provider honors an idempotency key for `key_lifetime_seconds`, a lost request may still land up to
	// `max_landing_seconds` after it was sent, and `lookup` finds an effect by its key.
	retry: { idempotency: boolean; lookup: string | null; max_landing_seconds: number; key_lifetime_seconds: number };
	approvals: readonly string[];
	audit_fields: readonly string[];
	usage_feed: Feed;
	effects_feed: Feed;
	// The account directory entry. Only an owner command sets owner_recoverable_verified_at.
	account: { owner_login: string; recovery_email: string; owner_recoverable_verified_at: Instant | null };
	bootstrap_steps: readonly string[];
	expiry: string;
	revocation: string;
	recovery: string;
	// G-14: a processor's dispute window for the payment methods its checkout accepts, and its fee per dispute. A
	// connector on the `processor_refund` rail must record it, and the treasury policy may not hold a dispute holdback
	// for fewer days. A manifest may leave it out, and it parses to null.
	disputes: { window_days: number; fee_cents: number } | null;
};

// G-14: a treasury policy may not release a dispute holdback before the processor's dispute window closes. The executor
// checks it when it loads a processor connector, and the ledger when it loads the policy to open holdbacks.
export function disputeWindowProblem(disputeDays: number, m: Pick<Manifest, "provider" | "disputes">): string | null {
	if (!m.disputes) return `${m.provider} records no dispute window`;
	return disputeDays < m.disputes.window_days ? `holdbacks.dispute_days is ${disputeDays}, shorter than ${m.provider}'s ${m.disputes.window_days}-day dispute window` : null;
}

// G-57: the words of a money-movement route. No manifest may declare a route with one in any segment, and the executor
// refuses a request to one whatever the manifest says. A segment's words are split at `-`, `_` and `.`, so
// `ach-transfers` and `outbound_payments` count. Every method but GET counts, and a path matches lowercased and
// percent-decoded, so a case change, an encoded slash or another verb is the same route. Outbound transfers stay owner
// acts (docs/spec/05-treasury.md#payment-rails).
const SEND_MONEY_WORDS = /^(transactions?|transfers?|recipients?|ach|wires?|money|outbound|checks?|withdrawals?|disbursements?|payments?|payouts?)$/;

// A path's segments as a server may read them: percent-decoded until nothing is left to decode, lowercased, and split
// at a slash or a backslash. Null when it does not decode, or when it then holds a `?` or `#`, which could hide a dot
// segment behind what a server reads as a query or a fragment. A query travels in `Request.query`, never in the path.
function segments(path: string): string[] | null {
	let p = path;
	try {
		while (p.includes("%")) {
			const next = decodeURIComponent(p);
			if (next === p) break;
			p = next;
		}
	} catch {
		return null;
	}
	return /[?#]/.test(p) ? null : p.toLowerCase().split(/[/\\]/);
}

// The route a server reaches from a path: its segments with `.` and `..` resolved, as URL normalization resolves them.
function readable(path: string): string | null {
	const s = segments(path);
	if (!s) return null;
	const out: string[] = [];
	for (const seg of s) {
		if (seg === "..") {
			if (out.length > 1) out.pop();
		} else if (seg !== ".") out.push(seg);
	}
	return out.join("/");
}

// A path with a `.` or `..` segment, in any spelling, which a server reads as another route. The executor sends none
// (G-57).
export const movesRoute = (path: string): boolean => segments(path)?.some((seg) => seg === "." || seg === "..") ?? true;

export function sendsMoney(method: string, path: string): boolean {
	if (method === "GET") return false;
	const p = readable(path);
	return p === null || p.split(/[/._-]/).some((word) => SEND_MONEY_WORDS.test(word));
}

// G-57: the bank connector exposes card operations and the read-only feed, and nothing else
// (docs/spec/05-treasury.md#payment-rails). It binds every connector whose account sends bank transfers, whatever its
// provider is called, and every connector that holds a secret from the treasury vault scope, where the bank token
// lives, whatever rail it declares. Its allowlist: a GET, or a write to a card route.
export const isBank = (m: Pick<Manifest, "rail" | "auth">): boolean => m.rail === "bank_transfer" || m.auth.secrets.some((ref) => ref.startsWith("treasury/"));
export const bankAllows = (method: string, path: string): boolean => method === "GET" || /\/cards?(\/|$)/.test(readable(path) ?? "");

// An operation's path: plain segments and {placeholders}. No query, fragment or percent-encoding, so one route has
// one spelling.
const OPERATION_PATH = /^(\/([A-Za-z0-9_-][A-Za-z0-9_.-]*|\{\w+\}))+\/?$/;
// A query key, and a fixed value: unreserved characters only, so each has one spelling. A bracketed key passes only
// when named here: Stripe's `created[gte]`, the inclusive lower bound of a list's creation time
// (docs.stripe.com/api/events/list, read 6 December 2026), and Stripe's `expand[]`, which returns a related object in
// place of its id, `data.` first on a list (docs.stripe.com/api/expanding_objects, read 17 December 2026).
const QUERY_KEY = /^[A-Za-z$][A-Za-z0-9_.$-]{0,63}$/;
const BRACKETED_KEYS = new Set(["created[gte]", "expand[]"]);
const QUERY_VALUE = /^[A-Za-z0-9._~-]{1,128}$/;

const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const fail = (path: string, what: string): Parsed<never> => ({ ok: false, errors: [`${path} must be ${what}`] });
const text: Parser<string> = (raw, path) => parseKey(raw, path) as Parsed<string>;
const bool: Parser<boolean> = (raw, path) => (typeof raw === "boolean" ? ok(raw) : fail(path, "true or false"));
const seconds: Parser<number> = (raw, path) => (Number.isSafeInteger(raw) && (raw as number) > 0 ? ok(raw as number) : fail(path, "a positive whole number of seconds"));
const host: Parser<string> = (raw, path) => (typeof raw === "string" && /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(raw) ? ok(raw) : fail(path, "a lowercase host name"));
const nullable =
	<T>(p: Parser<T>): Parser<T | null> =>
	(raw, path) =>
		raw === null ? ok(null) : p(raw, path);
const days: Parser<number> = (raw, path) => (Number.isSafeInteger(raw) && (raw as number) > 0 ? ok(raw as number) : fail(path, "a positive whole number of days"));
const cents: Parser<number> = (raw, path) => (Number.isSafeInteger(raw) && (raw as number) >= 0 ? ok(raw as number) : fail(path, "a nonnegative whole number of cents"));

function object<T>(spec: { [K in keyof T]: Parser<T[K]> }): Parser<T> {
	return (raw, path) => {
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail(path, "an object");
		const r = raw as Record<string, unknown>;
		const errors = Object.keys(r).filter((k) => !Object.hasOwn(spec, k)).map((k) => `${path}.${k} is not a field`);
		const out: Record<string, unknown> = {};
		for (const [k, p] of Object.entries(spec) as [string, Parser<unknown>][]) {
			const v = p(r[k], `${path}.${k}`);
			if (v.ok) out[k] = v.value;
			else errors.push(...v.errors);
		}
		return errors.length ? { ok: false, errors } : ok(out as T);
	};
}

const record =
	<T>(item: Parser<T>): Parser<Record<string, T>> =>
	(raw, path) => {
		if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !Object.keys(raw).length) return fail(path, "a nonempty object");
		const out: Record<string, T> = {};
		const errors: string[] = [];
		for (const [k, v] of Object.entries(raw)) {
			const p = item(v, `${path}.${k}`);
			if (p.ok) out[k] = p.value;
			else errors.push(...p.errors);
		}
		return errors.length ? { ok: false, errors } : ok(out);
	};

// An operation's query keys. A manifest may leave `query` out, and it parses to {}.
const query: Parser<Record<string, string | null>> = (raw, path) => {
	if (raw === undefined) return ok({});
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail(path, "an object of query keys");
	const errors: string[] = [];
	for (const [k, v] of Object.entries(raw)) {
		if (!QUERY_KEY.test(k) && !BRACKETED_KEYS.has(k)) errors.push(`${path} key ${JSON.stringify(k)} must be a letter or $, then up to 63 letters, digits, _ . $ or -, or created[gte] or expand[]`);
		if (v !== null && !(typeof v === "string" && QUERY_VALUE.test(v))) errors.push(`${path}.${k} must be null or a fixed value of 1 to 128 unreserved characters`);
	}
	return errors.length ? { ok: false, errors } : ok({ ...(raw as Record<string, string | null>) });
};

const feed: Parser<Feed> = (raw, path) => {
	const r = raw as Record<string, unknown> | null;
	if (typeof r === "object" && r !== null && "operation" in r) return object<{ operation: string }>({ operation: text })(raw, path);
	return object<{ none: string }>({ none: text })(raw, path);
};

const MANIFEST = object<Manifest>({
	provider: text,
	rail: oneOf([...RAILS, "none"]),
	owner: oneOf(ROLE_TITLES),
	vendor: text,
	endpoints: listOf(host),
	sdk_version: text,
	environment: oneOf(ENVIRONMENTS),
	operations: record(object<Operation>({ effect: oneOf(["read", "write"] as const), method: oneOf(METHODS), host, path: (raw, path) => (typeof raw === "string" && OPERATION_PATH.test(raw) ? ok(raw) : fail(path, "a path of plain segments and {placeholders}, with no ?, # or %")), query, checkout: (raw, path) => (raw === undefined ? ok(false) : bool(raw, path)) })),
	data_classes: listOf(oneOf(DATA_CLASSES)),
	auth: object({ method: text, secrets: listOf(text), scopes: listOf(text) }),
	automated_access: object({ allowed: bool, clause: text, checked_on: text }),
	price: text,
	rate_limits: text,
	retry: object({ idempotency: bool, lookup: nullable(text), max_landing_seconds: seconds, key_lifetime_seconds: seconds }),
	approvals: listOf(text),
	audit_fields: listOf(text),
	usage_feed: feed,
	effects_feed: feed,
	account: object({ owner_login: text, recovery_email: text, owner_recoverable_verified_at: nullable(parseInstant) }),
	bootstrap_steps: listOf(text),
	expiry: text,
	revocation: text,
	recovery: text,
	disputes: (raw, path) => (raw === undefined ? ok(null) : nullable(object({ window_days: days, fee_cents: cents }))(raw, path)),
});

// The schema, and the rules any manifest must keep whether or not it is live.
export function parseManifest(raw: unknown): Parsed<Manifest> {
	const parsed = MANIFEST(raw, "manifest");
	if (!parsed.ok) return parsed;
	const m = parsed.value;
	const errors: string[] = [];
	for (const [name, op] of Object.entries(m.operations)) {
		if (!m.endpoints.includes(op.host)) errors.push(`manifest.operations.${name}: ${op.host} is not one of the endpoints`);
		// The account read (account.ts) only reads: control counts its answer as the account's existence.
		if (name === "account.read" && (op.effect !== "read" || op.method !== "GET")) errors.push(`manifest.operations.${name}: an account read is a GET with effect read`);
		if (sendsMoney(op.method, op.path)) errors.push(`manifest.operations.${name}: ${op.method} ${op.path} moves money, which no connector may do (G-57)`);
		else if (isBank(m) && !bankAllows(op.method, op.path)) errors.push(`manifest.operations.${name}: the bank connector allows reads and card operations only, not ${op.method} ${op.path} (G-57)`);
	}
	const writes = Object.values(m.operations).some((o) => o.effect === "write");
	const lookup = m.retry.lookup === null ? undefined : m.operations[m.retry.lookup];
	if (writes && !(m.retry.idempotency && lookup?.effect === "read")) errors.push("manifest.retry: a connector that writes needs an idempotency key and a read operation that looks an effect up by it (G-16)");
	if (m.retry.key_lifetime_seconds < m.retry.max_landing_seconds) errors.push("manifest.retry: the idempotency key must outlive the landing bound, or a late request could land as a new one (G-16)");
	if (m.rail === "processor_refund" && m.disputes === null) errors.push("manifest.disputes: a processor records its dispute window and fee (G-14)");
	for (const f of [m.usage_feed, m.effects_feed]) if ("operation" in f && m.operations[f.operation]?.effect !== "read") errors.push(`manifest: feed operation ${f.operation} is not a read operation`);
	return errors.length ? { ok: false, errors } : parsed;
}

// G-24: why a valid manifest may not back a live connector in this environment. Empty means it may.
export function liveProblems(m: Manifest, environment: Environment): string[] {
	const out: string[] = [];
	if (m.account.owner_recoverable_verified_at === null) out.push("the owner has not verified that the account is owner-recoverable");
	if (m.environment !== environment) out.push(`the manifest is tagged ${m.environment}, and this process runs in ${environment}`);
	if (!m.automated_access.allowed) out.push("the provider's terms do not allow automated access");
	return out;
}
