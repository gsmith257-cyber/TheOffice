// How the executor's infrastructure work sends a call (build plan PR-12h). `Send` is the one seam: production wires
// either `direct`, below, or a connector's recorded `call` on the executor. `direct` is the executor's own request path,
// as executor.ts's request() builds every request: the owner stop first, checked again before each call
// (docs/spec/07-security.md), then requestFor on the manifest (only its operations, its endpoints, its fixed query keys,
// never a money route), then the adapter's check, then `record`, which commits the call's provider.called row, as the
// executor's graph() records a call before it sends it (G-70), then the transport, once. A call the stop refuses has
// no row, and one whose record fails is not sent.
import { readFileSync } from "node:fs";
import type { Action } from "../../core/authority/action.ts";
import { type Manifest, parseManifest } from "../../core/connector/manifest.ts";
import { type Call, type Request, requestFor, type Transport } from "../connector.ts";

export type Send = (c: Call) => Promise<unknown>;

// A call refused because an owner stop is in force: nothing was sent.
export class OwnerStopped extends Error {}

// A credential is its secret, or its secret with the vault reference it was read from, which the check then sees.
type Secret = string | { ref: string; secret: string };
export type Direct = {
	credential: () => Secret | Promise<Secret>;
	// Whether an owner stop over the company's own tools is in force now.
	stopped: () => boolean | Promise<boolean>;
	check?: ((r: Request, action: Action | null, ref?: string | null) => void | Promise<void>) | undefined;
	// Commits the call's provider.called row (record.ts toolCalled). The deployed executor always passes it; tests that
	// check only a request's shape leave it out.
	record?: ((r: Request, c: Call) => Promise<void>) | undefined;
};

export function direct(m: Manifest, transport: Transport, o: Direct): Send {
	return async (c) => {
		if (await o.stopped()) throw new OwnerStopped(`${c.operation} was not sent: an owner stop is in force`);
		const cred = await o.credential();
		const { secret, ref } = typeof cred === "string" ? { secret: cred, ref: null } : cred;
		const r = requestFor(m, c, secret);
		await o.check?.(r, null, ref);
		await o.record?.(r, c);
		return transport.send(r);
	};
}

// A manifest next to this file, parsed as the executor parses a connector's.
export function manifestOf(file: string): Manifest {
	const parsed = parseManifest(JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")));
	if (!parsed.ok) throw new Error(`${file}: ${parsed.errors.join("; ")}`);
	return parsed.value;
}

export const COMPUTE = manifestOf("./compute.json");
export const RELEASES = manifestOf("./releases.json");
export const DEPLOYMENTS = manifestOf("./deployments.json");
// The company subscription's account read, under the executor's managed identity (L82 D1 a, verify.ts).
export const SUBSCRIPTION = manifestOf("./subscription.json");

// The path parameters of an Azure resource id: `/subscriptions/{s}/resourcegroups/{g}/providers/{namespace}/{type}/{name}`.
export function armParams(id: string, type: "microsoft.compute/virtualmachines" | "microsoft.app/jobs"): { subscription: string; group: string; name: string } {
	const m = /^\/subscriptions\/([^/]+)\/resourcegroups\/([^/]+)\/providers\/([^/]+\/[^/]+)\/([^/]+)$/i.exec(id);
	if (!m || m[3]!.toLowerCase() !== type) throw new Error(`${id} is not a ${type} resource id`);
	return { subscription: m[1]!, group: m[2]!, name: m[4]! };
}
