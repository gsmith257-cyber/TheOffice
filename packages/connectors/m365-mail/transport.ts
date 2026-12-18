// The HTTPS transport to Microsoft Graph (build plan PR-17). It builds the URL only with urlOf, mints an app-only token
// from the request's credential, the business's client secret, and sends each request once. Graph behavior relied on
// here, read on Microsoft Learn on 17 December 2026:
//   - the client credentials grant: POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token with client_id,
//     scope https://graph.microsoft.com/.default, client_secret and grant_type client_credentials answers token_type,
//     expires_in in seconds and access_token; an error answer carries `error` and `error_description`
//     (https://learn.microsoft.com/graph/auth-v2-service, https://learn.microsoft.com/entra/identity-platform/v2-oauth2-client-creds-grant-flow)
//   - an error answer is {"error": {"code", "message", "innererror"}}, and innererror can nest more specific codes
//     (https://learn.microsoft.com/graph/errors)
//   - a 429 carries Retry-After, in seconds, and Graph keeps counting requests that ignore it
//     (https://learn.microsoft.com/graph/throttling)
//   - `Prefer: odata.maxpagesize` sets a delta page's size, and a page continues by its @odata.nextLink, which carries
//     the request's other query options (https://learn.microsoft.com/graph/delta-query-messages,
//     https://learn.microsoft.com/graph/paging)
import { NoResponse, type Request, type Transport, urlOf } from "../../executor/connector.ts";

// An error answer as Graph sends it: the HTTP status, the body's `error.code`, its `error.innererror`, which can nest
// more specific codes, and a throttled answer's Retry-After in seconds, or null.
export class GraphError extends Error {
	readonly status: number;
	readonly code: string;
	readonly innererror: unknown;
	readonly retryAfter: number | null;
	constructor(status: number, code: string, innererror?: unknown, retryAfter: number | null = null) {
		super(`${status} ${code}`);
		this.status = status;
		this.code = code;
		this.innererror = innererror;
		this.retryAfter = retryAfter;
	}
}

export const LOGIN = "login.microsoftonline.com";
// A token is minted again this long before Graph's expiry, so a request never leaves with a token that lapses in flight.
export const TOKEN_MARGIN_MS = 5 * 60_000;

// Retry-After as seconds, or as an HTTP date counted from `now`.
function retryAfter(header: string | null, now: number): number | null {
	if (header === null) return null;
	if (/^\d+$/.test(header.trim())) return Number(header.trim());
	const at = Date.parse(header);
	return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

async function body(res: Response): Promise<unknown> {
	const text = await res.text();
	try {
		return text ? JSON.parse(text) : null;
	} catch {
		// A gateway's error page carries only its status.
		return null;
	}
}

// `now`: milliseconds since the epoch, the executor's clock. The credential each request carries is the client secret
// from the business's vault scope; its token is kept in memory for that secret only, until TOKEN_MARGIN_MS before it
// expires. A 401 from Graph means it refused the token before it read the request, so the transport drops the token,
// mints one more and sends the request again, once. A token that cannot be minted throws before the request leaves.
export function graphTransport(o: { tenant: string; clientId: string; now: () => number; fetchFn?: typeof fetch; timeoutMs?: number; pageSize?: number }): Transport {
	const fetchFn = o.fetchFn ?? fetch;
	const timeout = () => AbortSignal.timeout(o.timeoutMs ?? 30_000);
	let held: { secret: string; token: string; until: number } | null = null;

	async function token(secret: string): Promise<string> {
		if (held && held.secret === secret && o.now() < held.until) return held.token;
		const form = new URLSearchParams({ client_id: o.clientId, scope: "https://graph.microsoft.com/.default", client_secret: secret, grant_type: "client_credentials" });
		let res: Response;
		try {
			res = await fetchFn(`https://${LOGIN}/${encodeURIComponent(o.tenant)}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString(), signal: timeout() });
		} catch (e) {
			throw new NoResponse(`m365-mail: no token, so the request did not leave: ${(e as Error).name}`);
		}
		const t = (await body(res)) as { access_token?: unknown; expires_in?: unknown; error?: unknown } | null;
		if (!res.ok || typeof t?.access_token !== "string" || !t.access_token || typeof t.expires_in !== "number")
			throw new GraphError(res.ok ? 502 : res.status, typeof t?.error === "string" ? t.error : "token_not_issued", undefined, retryAfter(res.headers.get("retry-after"), o.now()));
		held = { secret, token: t.access_token, until: o.now() + t.expires_in * 1000 - TOKEN_MARGIN_MS };
		return t.access_token;
	}

	async function once(r: Request, bearer: string): Promise<Response> {
		const headers: Record<string, string> = { authorization: `Bearer ${bearer}`, accept: "application/json" };
		if (r.method === "GET") headers.prefer = `odata.maxpagesize=${o.pageSize ?? 50}`;
		if (r.body) headers["content-type"] = "application/json";
		try {
			return await fetchFn(urlOf(r), { method: r.method, headers, signal: timeout(), ...(r.body ? { body: JSON.stringify(r.body) } : {}) });
		} catch (e) {
			throw new NoResponse(`m365-mail: no answer to ${r.method} ${r.path}: ${(e as Error).name}`);
		}
	}

	return {
		async send(r: Request): Promise<unknown> {
			let res = await once(r, await token(r.credential));
			if (res.status === 401) {
				held = null;
				res = await once(r, await token(r.credential));
			}
			const answer = await body(res);
			if (res.status >= 400) {
				const e = (answer as { error?: { code?: unknown; innererror?: unknown } } | null)?.error;
				throw new GraphError(res.status, typeof e?.code === "string" ? e.code : String(res.status), e?.innererror, retryAfter(res.headers.get("retry-after"), o.now()));
			}
			return res.status === 202 || res.status === 204 ? undefined : answer;
		},
	};
}
