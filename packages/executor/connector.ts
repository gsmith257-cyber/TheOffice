// What the executor needs from a connector (docs/spec/08-connectors.md): its manifest, the calls an action maps to,
// and how to read the provider's answer. Every request leaves through `requestFor`, which allows only the manifest's
// operations on its endpoints and never a money-movement route (G-57).
import { createHash } from "node:crypto";
import type { Action, Restore } from "../core/authority/action.ts";
import { canonical } from "../core/authority/digest.ts";
import type { ConnectorId } from "../core/ids.ts";
import { bankAllows, isBank, type Manifest, type Method, movesRoute, type Operation, sendsMoney } from "../core/connector/manifest.ts";

// One call an adapter asks for: a manifest operation, the values of its path's placeholders, the values of the query
// keys the operation sets per call, and a body. A provider's next-page link is parsed into a Call too, so no URL from
// a provider is ever sent as it came.
export type Call = { operation: string; params: Readonly<Record<string, string>>; query: Readonly<Record<string, string>>; body: Readonly<Record<string, unknown>> | null; key: string | null };

// What a provider did, as the executor stores it. Typed fields only: the provider's raw answer is never stored, so
// a secret or card field in it never reaches the database (G-25).
export type Effect = { provider_ref: string; amount_cents: number };

export interface Adapter {
	// The manifest as its manifest.json holds it. The executor parses it when it loads the connector.
	readonly manifest: unknown;
	// The write an action asks for, or its first call. It uses only the action's fields and resolves nothing.
	write(action: Action, key: string): Call | Promise<Call>;
	// For a write that takes several calls, such as a Graph reply (createReply, PATCH, send): the call after `call`,
	// built from its answer, or null when `call` was the last. Only the last call can have the write's effect. It throws
	// Disallowed when the answer shows the write must not go on, and the executor then records no effect.
	next?(call: Call, answer: unknown, action: Action): Call | null | Promise<Call | null>;
	// For a write that can leave something at the provider when it ends without its effect, such as a reply draft: the
	// read that lists what carries the write's key, and the calls that remove each item that answer names and shows
	// carrying that key. `made`: the write's first call, when its answer names an item before the key is on it, such as
	// createReply's draft; the id that answer names, which the executor records on the call's receipt; and the call that
	// removes that item by its id. The executor never searches for an item it has no key or id for.
	discard?: {
		list(key: string, action: Action): Call;
		remove(answer: unknown, action: Action, key: string): Call[];
		made?: { operation: string; id(answer: unknown): string | null; remove(id: string, action: Action): Call };
	};
	// The read that finds the write's effect by its idempotency key, with the action for the route it names (a mail
	// reply's mailbox).
	lookup(key: string, action: Action): Call;
	// What an answer to `call` says happened: the effect; null when the provider confirms there is none; or "unknown"
	// when the provider accepted the call and said nothing of its effect (Graph answers a send with 202 and no body), so
	// the executor looks the effect up by its key, as after a lost answer.
	read(call: Call, answer: unknown): Effect | null | "unknown";
	// A runbook action, which is several calls, such as the stop runbook's (docs/spec/07-security.md#the-owner-stop):
	// the writes still needed, found with reads that `read` sends as the executor sends every call, judged at the
	// executor's `now`. The plan leaves out what the reads show is already done, and each write sets a state rather
	// than adding one, so a plan made again from fresh reads sends nothing that already landed, and a plan with nothing
	// to send confirms the effect.
	runbook?(action: Action, key: string, read: (call: Call) => Promise<unknown>, now: number): Promise<Step[]>;
	// The write operations no capability covers, which the executor's `call` may send: a hosted checkout session, which
	// moves no money. Every other write runs only under a capability.
	readonly writesWithoutCapability?: readonly string[];
	// The provider's own rule for a request the executor built, with the action it runs for, or null for a call no
	// capability covers. The executor runs it on every request before its provider.called row, so a request it throws
	// Disallowed for never leaves, however the adapter built it: SendGrid's refuses a suppression bypass flag and a body
	// without its footer (G-50). It may answer through a Promise, as SendGrid's does when it reads the business's sender
	// and footer from the database; the executor awaits it before the row.
	check?(r: Request, action: Action | null): void | Promise<void>;
	// The window read of the manifest's effects feed, for an adapter whose feed can list a time window (G-71): the first
	// call for [since, until) of one connector, on the feed's operation, and what each answer lists with the call after it,
	// or null. The connector names what its own account holds, such as a business's shared mailbox.
	readonly effects?: { window(since: string, until: string, connector: ConnectorId): Call; read(call: Call, answer: unknown): { effects: FeedEffect[]; next: Call | null } };
}

// One effect the provider's own record lists, as the audit job matches it against the trail. `order` is the order a
// processor's sale names, which ties it to the hosted checkout that opened it (G-71).
export type FeedEffect = { kind: string; ref: string; at: string; amount_cents: number | null; order?: string };

// One write of a runbook's plan. `restore` is the call that puts back what it changes, as the adapter read it before
// the write, which the write's provider.called row records for the owner's resume before the write is sent. `left`: a
// write the adapter will not send, because its target is no longer as the action expects, which the outcome reports
// as left.
export type Step = Call & { restore?: Restore; left?: true };

// Milliseconds since the epoch. Tests pass a virtual clock, so waiting out a landing bound takes no real time.
export type Clock = { now(): number; sleep(ms: number): Promise<void> };

// `query` holds decoded values. `urlOf` is the one place they are encoded.
export type Request = { method: Method; host: string; path: string; query: Readonly<Record<string, string>>; body: Readonly<Record<string, unknown>> | null; key: string | null; credential: string };

// A provider call whose answer never arrived: a timeout, a dropped connection or a lost response. The request may
// still land.
export class NoResponse extends Error {}

// The HTTP status of a provider's error answer, which a transport throws as an Error with a numeric `status` (build plan
// PR-17), or null for anything else thrown.
export function errorStatus(e: unknown): number | null {
	const status = e instanceof Error ? (e as { status?: unknown }).status : undefined;
	return typeof status === "number" ? status : null;
}

// A transport sends each request once. It never resends a POST, such as Graph's createReply or send: a provider that
// keeps no idempotency key would make a second item that no receipt names. An error answer or a lost one goes back to
// the executor, which resolves it by lookup.
export interface Transport {
	send(r: Request): Promise<unknown>;
}

export class Disallowed extends Error {}

// The one way a request is built. It refuses an operation the manifest does not list, a missing placeholder, a query
// key the operation does not declare or fixes, a value that is not well-formed Unicode, a host outside its endpoints,
// and any money-movement route, whatever the manifest says, all before provider.called commits. It adds every fixed
// query key with its value, and fixes the body as the JSON a transport sends, so the adapter's check, the digest
// provider.called records and the wire read one value, whatever toJSON or getter the adapter's object had.
export function requestFor(m: Manifest, c: Call, credential: string): Request {
	const op = m.operations[c.operation];
	if (!op) throw new Disallowed(`${m.provider}: ${c.operation} is not an operation of the manifest`);
	const path = op.path.replace(/\{(\w+)\}/g, (_, k: string) => {
		const v = c.params[k];
		if (v === undefined) throw new Disallowed(`${m.provider}: ${c.operation} needs ${k}`);
		if (!wellFormed(v)) throw new Disallowed(`${m.provider}: ${c.operation}'s ${k} is not well-formed Unicode`);
		return encodeURIComponent(v);
	});
	const query: Record<string, string> = {};
	for (const [k, v] of Object.entries(op.query)) if (v !== null) query[k] = v;
	for (const [k, v] of Object.entries(c.query)) {
		if (op.query[k] !== null) throw new Disallowed(`${m.provider}: ${c.operation} does not let a call set the query key ${k}`);
		query[k] = v;
	}
	return guard(m, { method: op.method, host: op.host, path, query, body: c.body === null ? null : asSent(m, c.body), key: c.key, credential });
}

// The deepest a body may nest, the body itself one level. Provider bodies nest a few levels, and a far deeper one could
// overflow the stack of a later step that walks it, such as the digest's canonical JSON.
const MAX_DEPTH = 64;

// The body parsed back from its JSON text, deep-frozen. It refuses a body that does not serialize to one JSON object,
// or that nests deeper than MAX_DEPTH.
function asSent(m: Manifest, body: NonNullable<Call["body"]>): NonNullable<Request["body"]> {
	let v: unknown;
	try {
		v = JSON.parse(JSON.stringify(body));
	} catch {
		v = undefined;
	}
	if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Disallowed(`${m.provider}: the body does not serialize to one JSON object`);
	const freeze = (x: unknown, depth: number): void => {
		if (typeof x !== "object" || x === null) return;
		if (depth > MAX_DEPTH) throw new Disallowed(`${m.provider}: the body nests deeper than ${MAX_DEPTH} levels`);
		for (const y of Object.values(x)) freeze(y, depth + 1);
		Object.freeze(x);
	};
	freeze(v, 1);
	return v as Record<string, unknown>;
}

// The allowlist every request passes. Every part well-formed Unicode, so urlOf can encode it, and the query an object
// of strings. The path alone: an endpoint of the manifest, no query or fragment, no dot segment a server reads as
// another route, the method and path of one of its operations, never a money-movement route, and on the bank only a
// read or a card operation (G-57). Then the query: it fits an operation that matches the request, with only keys that
// operation declares and each fixed key at its value. No free-form query leaves.
export function guard(m: Manifest, r: Request): Request {
	if (!m.endpoints.includes(r.host)) throw new Disallowed(`${m.provider}: ${r.host} is not an endpoint of the manifest`);
	if (!wellFormed(r.path)) throw new Disallowed(`${m.provider}: ${JSON.stringify(r.path)} is not well-formed Unicode`);
	if (typeof r.query !== "object" || r.query === null || !Object.entries(r.query).every(([k, v]) => typeof v === "string" && wellFormed(k) && wellFormed(v)))
		throw new Disallowed(`${m.provider}: the query ${JSON.stringify(r.query)} is not an object of well-formed strings`);
	if (movesRoute(r.path)) throw new Disallowed(`${m.provider}: ${r.path} has a dot segment, or a ? or # in some spelling, which a server reads as another route`);
	const ops = Object.values(m.operations).filter((op) => op.method === r.method && op.host === r.host && route(op.path).test(r.path));
	if (!ops.length) throw new Disallowed(`${m.provider}: ${r.method} ${r.path} is not an operation of the manifest`);
	if (sendsMoney(r.method, r.path)) throw new Disallowed(`${m.provider}: ${r.method} ${r.path} moves money, and the executor never sends it`);
	if (isBank(m) && !bankAllows(r.method, r.path)) throw new Disallowed(`${m.provider}: ${r.method} ${r.path} is neither a read nor a card operation`);
	if (!ops.some((op) => fits(op.query, r.query))) throw new Disallowed(`${m.provider}: ${r.method} ${r.path} does not allow the query ${JSON.stringify(r.query)}`);
	return r;
}

// Every key is declared, and every fixed key is the query's own, at its value.
const fits = (declared: Operation["query"], query: Request["query"]): boolean =>
	Object.keys(query).every((k) => Object.hasOwn(declared, k)) && Object.entries(declared).every(([k, v]) => v === null || (Object.hasOwn(query, k) && query[k] === v));

// No lone surrogate, which encodeURIComponent cannot encode.
const wellFormed = (s: string): boolean => !/\p{Cs}/u.test(s);

// A provider's next-page link as a Call to `operation`, with the path params the adapter already holds. Only the
// link's scheme, host and query are read, never its path. Keys and values are percent-decoded per RFC 3986, so `+`
// stays `+`. A fixed key at its own value is dropped, since requestFor adds it, and every other key is kept, so
// requestFor refuses one the operation does not declare.
export function callFromLink(m: Manifest, operation: string, params: Readonly<Record<string, string>>, link: string): Call {
	const op = m.operations[operation];
	if (!op) throw new Disallowed(`${m.provider}: ${operation} is not an operation of the manifest`);
	const refuse = (why: string) => new Disallowed(`${m.provider}: the link for ${operation} ${why}`);
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		throw refuse("is not a URL");
	}
	if (url.protocol !== "https:") throw refuse("is not https");
	if (url.host !== op.host) throw refuse(`is not on ${op.host}`);
	if (link.includes("#")) throw refuse("has a fragment");
	const query = new Map<string, string>();
	for (const pair of url.search.slice(1).split("&").filter(Boolean)) {
		const at = pair.includes("=") ? pair.indexOf("=") : pair.length;
		let k: string, v: string;
		try {
			k = decodeURIComponent(pair.slice(0, at));
			v = decodeURIComponent(pair.slice(at + 1));
		} catch {
			throw refuse("holds a key or value that does not decode");
		}
		if (query.has(k)) throw refuse(`repeats ${k}`);
		const fixed = op.query[k];
		if (typeof fixed === "string" && v !== fixed) throw refuse(`sets ${k}, which the operation fixes at ${fixed}`);
		query.set(k, v);
	}
	for (const [k, v] of Object.entries(op.query)) if (v !== null) query.delete(k);
	return { operation, params, query: Object.fromEntries(query), body: null, key: null };
}

// The one place a URL is built. Transports call it.
export function urlOf(r: Request): string {
	const q = Object.keys(r.query)
		.sort()
		.map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(r.query[k] ?? "")}`)
		.join("&");
	return `https://${r.host}${r.path}${q ? `?${q}` : ""}`;
}

// An operation's path as a pattern: its text as written, and each placeholder one encoded segment.
function route(template: string): RegExp {
	const literal = template.split(/\{\w+\}/).map((t) => t.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"));
	return new RegExp(`^${literal.join("[^/?#]+")}$`);
}

// The digest provider.called records: the request without its credential.
export const requestDigest = (r: Request): string => createHash("sha256").update(canonical({ method: r.method, host: r.host, path: r.path, query: r.query, body: r.body, key: r.key }), "utf8").digest("hex");
