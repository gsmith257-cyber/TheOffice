// The HTTPS transport to SendGrid's v3 API. It builds the URL only with urlOf, sends the body as JSON with the key as a
// bearer token, and sends each request once. Its sandbox switch comes from the executor's environment and must agree
// with the send it carries: a development transport refuses a send that is not in SendGrid's sandbox mode, so a
// development executor delivers nothing, and a production transport refuses a sandbox send, which would deliver
// nothing and still answer. Both refusals come before any request leaves. An answer that never arrived is NoResponse;
// an error answer throws with its HTTP status, so the executor reads a 4xx as refused and looks a 5xx up by its key
// (G-16).
import type { Environment } from "../../core/connector/manifest.ts";
import { Disallowed, NoResponse, type Request, type Transport, urlOf } from "../../executor/connector.ts";

// Whether sends run in SendGrid's sandbox mode, which validates a send and delivers nothing. A SendGrid key has no test
// mode of its own, so sandbox mode is development's test mode. The adapter reads it from its manifest's environment and
// the transport from the executor's, and the executor loads only a manifest tagged for its own environment (G-24).
export const sandboxIn = (environment: Environment): boolean => environment === "development";

export class SendGridError extends Error {
	readonly status: number;
	readonly errors: unknown;
	constructor(status: number, errors: unknown) {
		super(`sendgrid: ${status} ${JSON.stringify(errors)}`);
		this.status = status;
		this.errors = errors;
	}
}

export const sandboxOf = (body: Request["body"]): boolean => (body?.mail_settings as { sandbox_mode?: { enable?: unknown } } | undefined)?.sandbox_mode?.enable === true;

export function sendgridTransport(o: { environment: Environment; fetchFn?: typeof fetch; timeoutMs?: number }): Transport {
	const fetchFn = o.fetchFn ?? fetch;
	const sandbox = sandboxIn(o.environment);
	return {
		async send(r: Request): Promise<unknown> {
			if (r.method === "POST" && sandboxOf(r.body) !== sandbox) throw new Disallowed(`sendgrid: a ${o.environment} transport ${sandbox ? "sends only in sandbox mode" : "never sends in sandbox mode"}`);
			const headers: Record<string, string> = { authorization: `Bearer ${r.credential}` };
			if (r.body) headers["content-type"] = "application/json";
			let res: Response;
			let text: string;
			try {
				res = await fetchFn(urlOf(r), { method: r.method, headers, signal: AbortSignal.timeout(o.timeoutMs ?? 30_000), ...(r.body ? { body: JSON.stringify(r.body) } : {}) });
				text = await res.text();
			} catch (e) {
				throw new NoResponse(`sendgrid: no answer to ${r.method} ${r.path}: ${(e as Error).name}`);
			}
			let json: Record<string, unknown> = {};
			try {
				json = text ? JSON.parse(text) : {};
			} catch {
				// An answer that is not JSON, such as a gateway's error page, carries only its status.
			}
			if (res.status >= 400) throw new SendGridError(res.status, json.errors ?? null);
			return { ...json, status: res.status };
		},
	};
}
