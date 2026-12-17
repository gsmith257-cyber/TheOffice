// The HTTPS transport to Azure Resource Manager (build plan PR-17), for the compute, deployments and Container Apps
// manifests. It builds the URL only with urlOf, sends the request's credential, the managed identity's token
// (identity.ts), as a bearer token and the body as JSON, and sends each request once. An answer outside 2xx throws as
// ArmError with its HTTP status and Resource Manager's error code, from the body `{ error: { code, message } }`, so the
// executor reads a 4xx as refused and a deploy's read-back sees what Azure said. An answer that never arrived is
// NoResponse.
//
// It follows no Azure-AsyncOperation or Location header. Those status URLs are not scoped to the resource, so reading
// them needs permission on the resource group ("Track asynchronous Azure operations", Microsoft Learn, read 17
// December 2026), and the executor's roles are scoped to each VM, runner job and app. Each caller reads the resource's
// own state instead: power.ts the VM's instance view, applier.ts the deployment's provisioningState, deploy.ts the app's
// revisions and traffic.
import { NoResponse, type Request, type Transport, urlOf } from "./connector.ts";

export class ArmError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string) {
		super(`arm: ${status} ${code}`);
		this.status = status;
		this.code = code;
	}
}

export function armTransport(o: { fetchFn?: typeof fetch; timeoutMs?: number } = {}): Transport {
	const fetchFn = o.fetchFn ?? fetch;
	return {
		async send(r: Request): Promise<unknown> {
			const headers: Record<string, string> = { authorization: `Bearer ${r.credential}` };
			if (r.body) headers["content-type"] = "application/json";
			let res: Response;
			let text: string;
			try {
				res = await fetchFn(urlOf(r), { method: r.method, headers, signal: AbortSignal.timeout(o.timeoutMs ?? 30_000), ...(r.body ? { body: JSON.stringify(r.body) } : {}) });
				text = await res.text();
			} catch (e) {
				throw new NoResponse(`arm: no answer to ${r.method} ${r.path}: ${(e as Error).name}`);
			}
			let json: unknown = null;
			try {
				json = text ? JSON.parse(text) : null;
			} catch {
				// A gateway's error page carries only its status.
			}
			if (res.status < 200 || res.status > 299) {
				const code = (json as { error?: { code?: unknown } } | null)?.error?.code;
				throw new ArmError(res.status, typeof code === "string" ? code : "");
			}
			// A start or deallocate answers 202 with no body.
			return json ?? {};
		},
	};
}
