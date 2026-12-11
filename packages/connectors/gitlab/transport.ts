// The HTTPS transport to the internal GitLab. It builds the URL only with urlOf, sends the automation token in the
// PRIVATE-TOKEN header and the body as JSON, trusts only the company's internal CA (the instance's certificate is not
// publicly signed, and the VM has no public name), and sends each request once. A lost answer is NoResponse, and an
// error answer throws with its HTTP status, as the executor expects.
import { request as httpsRequest } from "node:https";
import { NoResponse, type Request, type Transport, urlOf } from "../../executor/connector.ts";
import { GitLabError } from "./gitlab.ts";

export function gitlabTransport(o: { ca: string; timeoutMs?: number }): Transport {
	return {
		send: (r: Request) =>
			new Promise((resolve, reject) => {
				const body = r.body ? JSON.stringify(r.body) : null;
				const req = httpsRequest(urlOf(r), { method: r.method, ca: o.ca, timeout: o.timeoutMs ?? 30_000, headers: { "private-token": r.credential, ...(body ? { "content-type": "application/json" } : {}) } }, (res) => {
					let text = "";
					res.setEncoding("utf8");
					res.on("data", (c: string) => {
						text += c;
					});
					res.on("end", () => {
						let json: unknown = null;
						try {
							json = text ? JSON.parse(text) : null;
						} catch {
							// A gateway's error page carries only its status.
						}
						const status = res.statusCode ?? 0;
						if (status >= 400) reject(new GitLabError(status, String((json as { message?: unknown } | null)?.message ?? "")));
						else resolve(json);
					});
					res.on("error", (e) => reject(new NoResponse(`gitlab: the answer to ${r.method} ${r.path} broke off: ${e.name}`)));
				});
				req.on("timeout", () => req.destroy(new Error("timeout")));
				req.on("error", (e) => reject(new NoResponse(`gitlab: no answer to ${r.method} ${r.path}: ${e.name}`)));
				if (body) req.write(body);
				req.end();
			}),
	};
}
