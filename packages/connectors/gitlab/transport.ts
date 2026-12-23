// The HTTPS transport to the internal GitLab. It builds the URL only with urlOf, sends the automation token in the
// PRIVATE-TOKEN header and the body as JSON, trusts only the company's internal CA (the instance's certificate is not
// publicly signed, and the VM has no public name), and sends each request once. A lost answer is NoResponse, and any
// answer outside 2xx, a redirect included, throws with its HTTP status and GitLab's error code, as the executor expects.
import type { Agent } from "node:http";
import { request as httpsRequest } from "node:https";
import { NoResponse, type Request, type Transport, urlOf } from "../../executor/connector.ts";
import { ARCHIVE_LIMIT, ARCHIVE_ROUTE, ArchiveTooLarge, GitLabError } from "./gitlab.ts";

// The answers that are not JSON: a file's own text, whatever it holds, and a commit's archive, as bytes.
const RAW = /\/repository\/files\/[^/]+\/raw$/;

// agent: the connection pool, https's global one unless a test hands it a local server's.
// archiveLimit: the most bytes of an archive it reads, ARCHIVE_LIMIT unless a test sets less.
export function gitlabTransport(o: { ca: string; timeoutMs?: number; agent?: Agent; archiveLimit?: number }): Transport {
	return {
		send: (r: Request) =>
			new Promise((resolve, reject) => {
				const body = r.body ? JSON.stringify(r.body) : null;
				const req = httpsRequest(urlOf(r), { method: r.method, ca: o.ca, agent: o.agent, timeout: o.timeoutMs ?? 30_000, headers: { "private-token": r.credential, ...(body ? { "content-type": "application/json" } : {}) } }, (res) => {
					const status = res.statusCode ?? 0;
					const archive = ARCHIVE_ROUTE.test(r.path) && status >= 200 && status <= 299;
					const chunks: Buffer[] = [];
					let size = 0;
					res.on("data", (c: Buffer) => {
						chunks.push(c);
						size += c.length;
						if (!archive || size <= (o.archiveLimit ?? ARCHIVE_LIMIT)) return;
						reject(new ArchiveTooLarge(`the commit's files are over ${o.archiveLimit ?? ARCHIVE_LIMIT} bytes`));
						req.destroy();
					});
					res.on("end", () => {
						const all = Buffer.concat(chunks);
						if (archive) return resolve(all);
						const text = all.toString("utf8");
						let json: unknown = null;
						try {
							json = text ? JSON.parse(text) : null;
						} catch {
							// A gateway's error page carries only its status.
						}
						// GitLab answers an error with `message`, or, for a token it refuses, OAuth's `error` and its description.
						const e = (json ?? {}) as { message?: unknown; error?: unknown; error_description?: unknown };
						if (status < 200 || status > 299) reject(new GitLabError(status, String(e.message ?? e.error_description ?? ""), typeof e.error === "string" ? e.error : null));
						else resolve(RAW.test(r.path) ? text : json);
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
