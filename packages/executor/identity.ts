// The executor's managed identity (build plan PR-17): an access token for one resource, such as Azure Resource Manager
// or Key Vault, read as the audit job's storageToken reads one (packages/audit/job.ts). A GET to IDENTITY_ENDPOINT with
// the X-IDENTITY-HEADER of IDENTITY_HEADER, api-version 2019-08-01, and client_id naming the executor's user-assigned
// identity, which AZURE_CLIENT_ID holds. The answer holds `access_token` and `expires_on`, in seconds since the epoch
// ("Managed identities in Azure Container Apps", Microsoft Learn, read 17 December 2026).
//
// The token is kept until REFRESH_BEFORE_MS before it expires, by the executor's clock, and then read again. Callers
// that ask while a read is in flight share it. An answer without a usable expiry is used once and not kept.
export const ARM_RESOURCE = "https://management.azure.com/";
export const REFRESH_BEFORE_MS = 5 * 60_000;

export type IdentityConfig = {
	resource: string;
	now: () => number;
	env?: Readonly<Record<string, string | undefined>>;
	fetchFn?: typeof fetch;
	timeoutMs?: number;
};

export function managedIdentity(o: IdentityConfig): () => Promise<string> {
	const env = o.env ?? process.env;
	const get = o.fetchFn ?? fetch;
	let kept: { token: string; until: number } | null = null;
	let reading: Promise<string> | null = null;
	async function read(): Promise<string> {
		if (!env.AZURE_CLIENT_ID || !env.IDENTITY_ENDPOINT) throw new Error("no managed identity: AZURE_CLIENT_ID or IDENTITY_ENDPOINT is unset");
		const q = new URLSearchParams({ resource: o.resource, "api-version": "2019-08-01", client_id: env.AZURE_CLIENT_ID });
		const r = await get(`${env.IDENTITY_ENDPOINT}?${q}`, { headers: { "x-identity-header": env.IDENTITY_HEADER ?? "" }, signal: AbortSignal.timeout(o.timeoutMs ?? 30_000) });
		if (!r.ok) throw new Error(`managed identity token: ${r.status}`);
		const a = (await r.json()) as { access_token?: unknown; expires_on?: unknown };
		if (typeof a.access_token !== "string" || !a.access_token) throw new Error("managed identity token: the answer has no access_token");
		const expires = Number(a.expires_on) * 1000;
		kept = Number.isFinite(expires) ? { token: a.access_token, until: expires - REFRESH_BEFORE_MS } : null;
		return a.access_token;
	}
	return () => {
		if (kept && o.now() < kept.until) return Promise.resolve(kept.token);
		reading ??= read().finally(() => {
			reading = null;
		});
		return reading;
	};
}
