// How the executor's infrastructure work sends a call (build plan PR-12h). `Send` is the one seam: production wires
// either `direct`, below, or a connector's recorded `call` on the executor. `direct` is the executor's own request path,
// as executor.ts's request() builds every request: requestFor on the manifest (only its operations, its endpoints, its
// fixed query keys, never a money route), then the adapter's check, then the transport, once.
import { readFileSync } from "node:fs";
import type { Action } from "../../core/authority/action.ts";
import { type Manifest, parseManifest } from "../../core/connector/manifest.ts";
import { type Call, type Request, requestFor, type Transport } from "../connector.ts";

export type Send = (c: Call) => Promise<unknown>;

export function direct(m: Manifest, transport: Transport, credential: () => string | Promise<string>, check?: (r: Request, action: Action | null) => void): Send {
	return async (c) => {
		const r = requestFor(m, c, await credential());
		check?.(r, null);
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

// The path parameters of an Azure resource id: `/subscriptions/{s}/resourcegroups/{g}/providers/{namespace}/{type}/{name}`.
export function armParams(id: string, type: "microsoft.compute/virtualmachines" | "microsoft.app/jobs"): { subscription: string; group: string; name: string } {
	const m = /^\/subscriptions\/([^/]+)\/resourcegroups\/([^/]+)\/providers\/([^/]+\/[^/]+)\/([^/]+)$/i.exec(id);
	if (!m || m[3]!.toLowerCase() !== type) throw new Error(`${id} is not a ${type} resource id`);
	return { subscription: m[1]!, group: m[2]!, name: m[4]! };
}
