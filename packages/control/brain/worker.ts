// control's side of the `brain` worker (docs/spec/09-memory.md#search): the port, the HTTP client control uses, and a
// fake that CI's TypeScript tests use in its place, since CI has no Faiss. The worker answers over its internal ingress,
// and only control's managed identity; its one outbound call fetches Entra's public signing keys. It has no database.
import type { RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { isCurrent, parseClaim, parseClaimPath, scopeName } from "./claim.ts";
import { repo } from "./repo.ts";

// `proposed` holds the scopes whose proposed claims the caller sees, those it verifies; elsewhere it sees only the proposed
// claims it wrote itself, as `author`. The worker returns no other proposed claim, in any mode, and answers 400 to a
// request that lacks a field or adds one.
export type SearchRequest = { scopes: readonly string[]; query: string; limit: number; current_at: Instant | null; proposed: readonly string[]; author: RoleId };
// The worker answers a search for 1 to this many hits, and 400 to any other limit (packages/brain/server.py).
export const MAX_SEARCH_LIMIT = 100;
// One claim the worker matched, with its best passage. The worker's view may lag the repository: control reads the file
// again before it answers.
export type Hit = { claim: string; path: string; scope: string; passage: string; score: number };
export type Worker = {
	// Index the repository up to this commit.
	sync(commit: string): Promise<void>;
	search(q: SearchRequest): Promise<{ commit: string | null; hits: Hit[] }>;
	// The nightly full rebuild, with each scope's chunk count, build seconds and p95 search time since the last one, null
	// when nothing searched it.
	rebuild(): Promise<{ commit: string | null; scopes: Record<string, { chunks: number; seconds: number; p95_ms?: number | null }> }>;
};

// The worker answers only a request with an Entra token from control's managed identity (packages/brain/auth.py).
// `token` supplies it; a test against a worker started with --no-auth passes none.
export function httpWorker(base: string, token?: () => Promise<string>): Worker {
	async function post<T>(path: string, body: unknown): Promise<T> {
		const headers: Record<string, string> = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${await token()}` } : {}) };
		const r = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
		if (!r.ok) throw new Error(`brain worker ${path} answered ${r.status}`);
		return (await r.json()) as T;
	}
	return {
		sync: async (commit) => void (await post("/sync", { commit })),
		search: (q) => post("/search", q),
		rebuild: () => post("/rebuild", {}),
	};
}

// control's token for the worker, from the managed identity endpoint Container Apps gives each replica: a GET of
// IDENTITY_ENDPOINT with `resource` (the worker's application client id) and api-version 2019-08-01, and the
// X-IDENTITY-HEADER header. It is cached until five minutes before `expires_on`. Source, read 10 December 2026:
// https://learn.microsoft.com/azure/container-apps/managed-identity#connect-to-azure-services-in-app-code
export function managedIdentityToken(resource: string, env: Readonly<Record<string, string | undefined>> = process.env, now: () => number = Date.now): () => Promise<string> {
	let cached: { token: string; until: number } | null = null;
	return async () => {
		if (cached && now() < cached.until) return cached.token;
		const endpoint = env.IDENTITY_ENDPOINT;
		const header = env.IDENTITY_HEADER;
		if (!endpoint || !header) throw new Error("no managed identity endpoint: IDENTITY_ENDPOINT and IDENTITY_HEADER are unset");
		const url = new URL(endpoint);
		url.searchParams.set("resource", resource);
		url.searchParams.set("api-version", "2019-08-01");
		// Without client_id the endpoint asks for a system-assigned identity, which an app with only its own user-assigned one
		// does not have ("Managed identities in Azure Container Apps", Microsoft Learn, read 11 December 2026).
		if (env.AZURE_CLIENT_ID) url.searchParams.set("client_id", env.AZURE_CLIENT_ID);
		const r = await fetch(url, { headers: { "X-IDENTITY-HEADER": header } });
		if (!r.ok) throw new Error(`the managed identity endpoint answered ${r.status}`);
		const body = (await r.json()) as { access_token?: unknown; expires_on?: unknown };
		const expires = Number(body.expires_on) * 1000;
		if (typeof body.access_token !== "string" || !Number.isFinite(expires)) throw new Error("the managed identity endpoint answered without a token");
		cached = { token: body.access_token, until: expires - 300_000 };
		return cached.token;
	};
}

// A stand-in with the worker's contract: it reads only the scopes it is given, from the repository at its head, returns a
// proposed claim only as the request allows, and ranks claims by how many of the query's words they hold. Its rebuild
// counts one chunk per claim file of each scope and takes no time. `asked` records the scopes of each search.
export function fakeWorker(dir: string): Worker & { asked: string[][] } {
	const git = repo(dir);
	const asked: string[][] = [];
	const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
	return {
		asked,
		sync: async () => {},
		async rebuild() {
			const head = await git.head();
			const scopes: Record<string, { chunks: number; seconds: number }> = {};
			for (const path of (await git.files(head)).keys()) {
				const p = parseClaimPath(path);
				if (p) (scopes[scopeName(p.scope)] ??= { chunks: 0, seconds: 0 }).chunks++;
			}
			return { commit: head, scopes };
		},
		async search(q) {
			asked.push([...q.scopes]);
			const head = await git.head();
			const files = await git.files(head);
			const paths = [...files.keys()].filter((p) => q.scopes.some((s) => p.startsWith(`${s}/`)) && parseClaimPath(p));
			const text = await git.blobs(paths.map((p) => files.get(p) ?? ""));
			const want = words(q.query);
			const hits = paths.flatMap((path) => {
				const c = parseClaim(text.get(files.get(path) ?? "") ?? "");
				if (!c.ok || (q.current_at && !isCurrent(c.value, q.current_at))) return [];
				if (c.value.status === "proposed" && c.value.author !== q.author && !q.proposed.some((s) => path.startsWith(`${s}/`))) return [];
				const has = words(`${c.value.title} ${c.value.description} ${c.value.body}`);
				const score = [...want].filter((w) => has.has(w)).length;
				const passage = c.value.body.split(/\n\s*\n/).find((p) => [...words(p)].some((w) => want.has(w))) ?? c.value.body.split(/\n\s*\n/)[0] ?? "";
				return score ? [{ claim: c.value.id, path, scope: c.value.scope, passage, score }] : [];
			});
			hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
			return { commit: head, hits: hits.slice(0, q.limit) };
		},
	};
}
