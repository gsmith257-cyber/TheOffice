// The rehearsal's network: a `fetch` that sends each provider host's requests to its in-process fake, so the real HTTPS
// transports (stripeTransport, the SendGrid and Graph transports) build their URLs, headers and bodies as in production
// and the fake reads them back. TLS and DNS stay the operator's Live items. The internal GitLab's transport uses
// node:https, not fetch, so the rehearsal hands FakeGitLab to the executor as a transport (startExecutor's `transports`).
// A host with no fake fails as a network error would, and the log names it.
import type { Method } from "../packages/core/connector/manifest.ts";
import { redact } from "../packages/core/redact/redact.ts";
import { errorStatus, NoResponse, type Request, type Transport } from "../packages/executor/connector.ts";

export type Logged = { at: string; host: string; method: string; path: string; status: number | "lost" | "unrouted"; body: string };

// Stripe's form encoding read back: `a[b][0]=c` is { a: { b: ["c"] } }.
export function unform(text: string): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of new URLSearchParams(text)) {
		const path = k.split(/\[|\]\[|\]/).filter(Boolean);
		let at: Record<string, unknown> = out;
		path.forEach((p, i) => {
			if (i === path.length - 1) at[p] = v;
			else at = (at[p] ??= /^\d+$/.test(path[i + 1]!) ? [] : {}) as Record<string, unknown>;
		});
	}
	return out;
}

// The request log is an artifact of the night, so a logged body keeps no secret: each JSON key or form field whose name
// names a secret, token, password, credential or key loses its value, and core's store redactor then takes any token,
// card or personal data left in the text. Headers, where the authorization lives, are never logged.
const SECRET_NAME = /secret|token|passw(or)?d|credential|(^|[^a-z])(api|access|private)?_?key(\]|$)/i;
const HIDDEN = "[redacted:secret]";
function hide(v: unknown): unknown {
	if (typeof v === "string") return redact(v, "store");
	if (Array.isArray(v)) return v.map(hide);
	if (v === null || typeof v !== "object") return v;
	return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_NAME.test(k) ? HIDDEN : hide(x)]));
}
export function redactBody(text: string, type: string): string {
	if (type.includes("form")) return [...new URLSearchParams(text)].map(([k, v]) => `${encodeURIComponent(k)}=${SECRET_NAME.test(k) ? HIDDEN : encodeURIComponent(redact(v, "store"))}`).join("&");
	if (type.includes("json")) {
		try {
			return JSON.stringify(hide(JSON.parse(text)));
		} catch {}
	}
	return redact(text, "store");
}

const credentialOf = (h: Headers) => h.get("private-token") ?? h.get("authorization")?.replace(/^(Bearer|Basic)\s+/i, "") ?? "";

// The executor's own calls to control's port (the release recheck before a traffic switch, and the forwarded
// confirmation and unsubscribe routes) go out on loopback; every other request goes to `fakes`. Only control's exact
// origin leaves, so the night still talks to no provider.
export function withControl(control: string | undefined, fakes: typeof fetch): typeof fetch {
	const origin = control ? new URL(control).origin : null;
	return (input, init) => (origin !== null && new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).origin === origin ? fetch(input, init) : fakes(input, init));
}

export function fakeFetch(routes: Readonly<Record<string, Transport>>, log: (entry: Logged) => void = () => {}, now: () => number = Date.now): typeof fetch {
	return async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		const headers = new Headers(init?.headers);
		const text = typeof init?.body === "string" ? init.body : init?.body ? Buffer.from(init.body as ArrayBuffer).toString("utf8") : "";
		const type = headers.get("content-type") ?? "";
		const entry = { at: new Date(now()).toISOString(), host: url.host, method: init?.method ?? "GET", path: url.pathname, body: redactBody(text, type) };
		const fake = routes[url.host];
		if (!fake) {
			log({ ...entry, status: "unrouted" });
			throw new TypeError(`fetch failed: the rehearsal has no fake for ${url.host}`);
		}
		const req: Request = {
			method: entry.method as Method,
			host: url.host,
			path: decodeURI(url.pathname),
			query: Object.fromEntries(url.searchParams),
			body: !text ? null : type.includes("json") ? JSON.parse(text) : type.includes("form") ? unform(text) : { text },
			key: headers.get("idempotency-key"),
			credential: credentialOf(headers),
		};
		try {
			const answer = await fake.send(req);
			log({ ...entry, status: 200 });
			return new Response(JSON.stringify(answer ?? null), { status: 200, headers: { "content-type": "application/json" } });
		} catch (e) {
			if (e instanceof NoResponse) {
				log({ ...entry, status: "lost" });
				throw new TypeError("fetch failed: the fake lost the answer", { cause: e });
			}
			const status = errorStatus(e);
			if (status === null) throw e;
			log({ ...entry, status });
			// The providers' error bodies: Graph's `error` with `code` and `innerError`, GitLab's and SendGrid's `message`.
			const x = e as { code?: unknown; innererror?: unknown; message: string };
			return new Response(JSON.stringify({ message: x.message, error: { code: x.code ?? null, message: x.message, innerError: x.innererror ?? null } }), { status, headers: { "content-type": "application/json" } });
		}
	};
}
