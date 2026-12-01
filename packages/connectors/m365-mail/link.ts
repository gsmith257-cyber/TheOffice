// The one place this connector reads a Graph `@odata.nextLink` or `@odata.deltaLink`. It follows the contract of the
// executor's `callFromLink` (docs/spec/08-connectors.md#manifest): the adapter names the operation the link continues
// and the path params it already holds, the link's path is never read, and the query goes through requestFor, which
// refuses a key the operation does not declare. When the executor exports callFromLink, this file re-exports it.
import type { Manifest } from "../../core/connector/manifest.ts";
import { type Call, Disallowed } from "../../executor/connector.ts";

export function callFromLink(m: Manifest, operation: string, params: Readonly<Record<string, string>>, link: string): Call {
	const op = m.operations[operation];
	if (!op) throw new Disallowed(`${m.provider}: ${operation} is not an operation of the manifest`);
	let u: URL;
	try {
		u = new URL(link);
	} catch {
		throw new Disallowed(`${m.provider}: a link that is not a URL`);
	}
	if (u.protocol !== "https:") throw new Disallowed(`${m.provider}: a link that is not https`);
	if (u.host !== op.host) throw new Disallowed(`${m.provider}: a link to ${u.host}, not ${op.host}`);
	if (link.includes("#")) throw new Disallowed(`${m.provider}: a link with a fragment`);
	// No prototype, so a key such as __proto__ is an own key, which requestFor refuses as undeclared.
	const query: Record<string, string> = Object.create(null);
	const raw = u.search.replace(/^\?/, "");
	for (const pair of raw ? raw.split("&") : []) {
		const at = pair.indexOf("=");
		let k: string;
		let v: string;
		try {
			k = decodeURIComponent(at < 0 ? pair : pair.slice(0, at));
			v = decodeURIComponent(at < 0 ? "" : pair.slice(at + 1));
		} catch {
			throw new Disallowed(`${m.provider}: a link whose query does not decode`);
		}
		if (Object.hasOwn(query, k)) throw new Disallowed(`${m.provider}: a link that repeats the query key ${k}`);
		const fixed = op.query[k];
		if (typeof fixed === "string") {
			if (v !== fixed) throw new Disallowed(`${m.provider}: a link that sets the fixed key ${k} to another value`);
			continue;
		}
		query[k] = v;
	}
	return { operation, params, query, body: null, key: null };
}
