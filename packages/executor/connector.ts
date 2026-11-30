// What the executor needs from a connector (docs/spec/08-connectors.md): its manifest, the calls an action maps to,
// and how to read the provider's answer. Every request leaves through `requestFor`, which allows only the manifest's
// operations on its endpoints and never a money-movement route (G-57).
import { createHash } from "node:crypto";
import type { Action } from "../core/authority/action.ts";
import { canonical } from "../core/authority/digest.ts";
import { bankAllows, isBank, type Manifest, type Method, movesRoute, sendsMoney } from "../core/connector/manifest.ts";

// One call an adapter asks for: a manifest operation, the values of its path's placeholders, and a body.
export type Call = { operation: string; params: Readonly<Record<string, string>>; body: Readonly<Record<string, unknown>> | null; key: string | null };

// What a provider did, as the executor stores it. Typed fields only: the provider's raw answer is never stored, so
// a secret or card field in it never reaches the database (G-25).
export type Effect = { provider_ref: string; amount_cents: number };

export interface Adapter {
	// The manifest as its manifest.json holds it. The executor parses it when it loads the connector.
	readonly manifest: unknown;
	// The write an action asks for. It uses only the action's fields and resolves nothing.
	write(action: Action, key: string): Call;
	// The read that finds the write's effect by its idempotency key.
	lookup(key: string): Call;
	// What an answer to `call` says happened: the effect, or null when the provider confirms there is none.
	read(call: Call, answer: unknown): Effect | null;
}

// Milliseconds since the epoch. Tests pass a virtual clock, so waiting out a landing bound takes no real time.
export type Clock = { now(): number; sleep(ms: number): Promise<void> };

export type Request = { method: Method; host: string; path: string; body: Readonly<Record<string, unknown>> | null; key: string | null; credential: string };

// A provider call whose answer never arrived: a timeout, a dropped connection or a lost response. The request may
// still land.
export class NoResponse extends Error {}

export interface Transport {
	send(r: Request): Promise<unknown>;
}

export class Disallowed extends Error {}

// The one way a request is built. It refuses an operation the manifest does not list, a host outside its endpoints,
// and any money-movement route, whatever the manifest says.
export function requestFor(m: Manifest, c: Call, credential: string): Request {
	const op = m.operations[c.operation];
	if (!op) throw new Disallowed(`${m.provider}: ${c.operation} is not an operation of the manifest`);
	const path = op.path.replace(/\{(\w+)\}/g, (_, k: string) => {
		const v = c.params[k];
		if (v === undefined) throw new Disallowed(`${m.provider}: ${c.operation} needs ${k}`);
		return encodeURIComponent(v);
	});
	return guard(m, { method: op.method, host: op.host, path, body: c.body, key: c.key, credential });
}

// The allowlist every request passes: an endpoint of the manifest, no query or fragment, no dot segment a server reads
// as another route, the method and path of one of its operations, never a money-movement route, and on the bank only a
// read or a card operation (G-57).
export function guard(m: Manifest, r: Request): Request {
	if (!m.endpoints.includes(r.host)) throw new Disallowed(`${m.provider}: ${r.host} is not an endpoint of the manifest`);
	if (/[?#]/.test(r.path)) throw new Disallowed(`${m.provider}: ${r.path} carries a query or a fragment`);
	if (movesRoute(r.path)) throw new Disallowed(`${m.provider}: ${r.path} has a dot segment, which a server reads as another route`);
	if (!Object.values(m.operations).some((op) => op.method === r.method && op.host === r.host && route(op.path).test(r.path)))
		throw new Disallowed(`${m.provider}: ${r.method} ${r.path} is not an operation of the manifest`);
	if (sendsMoney(r.method, r.path)) throw new Disallowed(`${m.provider}: ${r.method} ${r.path} moves money, and the executor never sends it`);
	if (isBank(m) && !bankAllows(r.method, r.path)) throw new Disallowed(`${m.provider}: ${r.method} ${r.path} is neither a read nor a card operation`);
	return r;
}

// An operation's path as a pattern: its text as written, and each placeholder one encoded segment.
function route(template: string): RegExp {
	const literal = template.split(/\{\w+\}/).map((t) => t.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"));
	return new RegExp(`^${literal.join("[^/?#]+")}$`);
}

// The digest provider.called records: the request without its credential.
export const requestDigest = (r: Request): string => createHash("sha256").update(canonical({ method: r.method, host: r.host, path: r.path, body: r.body, key: r.key }), "utf8").digest("hex");
