// Connector manifests (docs/spec/08-connectors.md#manifest) and when one may go live (gate G-24). control validates a
// manifest when a connector moves from tested to live, and the executor checks it again when it loads the connector.
import { DATA_CLASSES, type DataClass, ROLE_TITLES, type RoleTitle } from "../authority/kinds.ts";
import type { Parsed } from "../parse.ts";
import { type Instant, listOf, oneOf, type Parser, parseInstant, parseKey } from "../treasury/keys.ts";

export const ENVIRONMENTS = ["development", "production"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type Method = (typeof METHODS)[number];

// One allowed call. `host` is one of the manifest's endpoints, and `path` may hold `{name}` placeholders.
export type Operation = { effect: "read" | "write"; method: Method; host: string; path: string };

// A feed operation, or the reason the provider has none.
export type Feed = { operation: string } | { none: string };

export type Manifest = {
	provider: string;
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
};

// G-57: the bank API's money-movement routes. No manifest may declare one, and the executor refuses a request to one
// whatever the manifest says. Every method but GET counts, and a path matches lowercased and percent-decoded, so a case
// change, an encoded slash or another verb is the same route. Outbound transfers stay owner acts
// (docs/spec/05-treasury.md#payment-rails).
export const SEND_MONEY_SEGMENTS = /\/(transactions|request-send-money|transfers?|recipients?|ach|wires?|payments?|payouts?)(\/|$)/;

// The route a provider may read from a path: without its query or fragment, percent-decoded until nothing is left to
// decode, and lowercased. Null when it does not decode.
function readable(path: string): string | null {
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
	return (p.split(/[?#]/)[0] ?? "").toLowerCase();
}

export function sendsMoney(method: string, path: string): boolean {
	if (method === "GET") return false;
	const p = readable(path);
	return p === null || SEND_MONEY_SEGMENTS.test(p) || SEND_MONEY_SEGMENTS.test(path.toLowerCase());
}

// G-57: the bank connector exposes card operations and the read-only feed, and nothing else
// (docs/spec/05-treasury.md#payment-rails). Its allowlist: a GET, or a write to a card route.
export const BANK_PROVIDER = "bank";
export const bankAllows = (method: string, path: string): boolean => method === "GET" || /\/cards?(\/|$)/.test(readable(path) ?? "");

// An operation's path: plain segments and {placeholders}. No query, fragment or percent-encoding, so one route has
// one spelling.
const OPERATION_PATH = /^(\/([A-Za-z0-9_-][A-Za-z0-9_.-]*|\{\w+\}))+\/?$/;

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

const feed: Parser<Feed> = (raw, path) => {
	const r = raw as Record<string, unknown> | null;
	if (typeof r === "object" && r !== null && "operation" in r) return object<{ operation: string }>({ operation: text })(raw, path);
	return object<{ none: string }>({ none: text })(raw, path);
};

const MANIFEST = object<Manifest>({
	provider: text,
	owner: oneOf(ROLE_TITLES),
	vendor: text,
	endpoints: listOf(host),
	sdk_version: text,
	environment: oneOf(ENVIRONMENTS),
	operations: record(object<Operation>({ effect: oneOf(["read", "write"] as const), method: oneOf(METHODS), host, path: (raw, path) => (typeof raw === "string" && OPERATION_PATH.test(raw) ? ok(raw) : fail(path, "a path of plain segments and {placeholders}, with no ?, # or %")) })),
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
});

// The schema, and the rules any manifest must keep whether or not it is live.
export function parseManifest(raw: unknown): Parsed<Manifest> {
	const parsed = MANIFEST(raw, "manifest");
	if (!parsed.ok) return parsed;
	const m = parsed.value;
	const errors: string[] = [];
	for (const [name, op] of Object.entries(m.operations)) {
		if (!m.endpoints.includes(op.host)) errors.push(`manifest.operations.${name}: ${op.host} is not one of the endpoints`);
		if (sendsMoney(op.method, op.path)) errors.push(`manifest.operations.${name}: ${op.method} ${op.path} moves money, which no connector may do (G-57)`);
		else if (m.provider === BANK_PROVIDER && !bankAllows(op.method, op.path)) errors.push(`manifest.operations.${name}: the bank connector allows reads and card operations only, not ${op.method} ${op.path} (G-57)`);
	}
	const writes = Object.values(m.operations).some((o) => o.effect === "write");
	const lookup = m.retry.lookup === null ? undefined : m.operations[m.retry.lookup];
	if (writes && !(m.retry.idempotency && lookup?.effect === "read")) errors.push("manifest.retry: a connector that writes needs an idempotency key and a read operation that looks an effect up by it (G-16)");
	if (m.retry.key_lifetime_seconds < m.retry.max_landing_seconds) errors.push("manifest.retry: the idempotency key must outlive the landing bound, or a late request could land as a new one (G-16)");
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
