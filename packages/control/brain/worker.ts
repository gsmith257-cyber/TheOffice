// control's side of the `brain` worker (docs/spec/09-memory.md#search): the port, the HTTP client control uses, and a
// fake that CI's TypeScript tests use in its place, since CI has no Faiss. The worker answers over its ingress only: it
// has no egress and no database.
import type { Instant } from "../../core/treasury/keys.ts";
import { isCurrent, parseClaim, parseClaimPath } from "./claim.ts";
import { repo } from "./repo.ts";

export type SearchRequest = { scopes: readonly string[]; query: string; limit: number; current_at: Instant | null };
// One claim the worker matched, with its best passage. The worker's view may lag the repository: control reads the file
// again before it answers.
export type Hit = { claim: string; path: string; scope: string; passage: string; score: number };
export type Worker = {
	// Index the repository up to this commit.
	sync(commit: string): Promise<void>;
	search(q: SearchRequest): Promise<{ commit: string | null; hits: Hit[] }>;
	// The nightly full rebuild, with each scope's chunk count and build seconds.
	rebuild(): Promise<{ commit: string | null; scopes: Record<string, { chunks: number; seconds: number }> }>;
};

export function httpWorker(base: string): Worker {
	async function post<T>(path: string, body: unknown): Promise<T> {
		const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		if (!r.ok) throw new Error(`brain worker ${path} answered ${r.status}`);
		return (await r.json()) as T;
	}
	return {
		sync: async (commit) => void (await post("/sync", { commit })),
		search: (q) => post("/search", q),
		rebuild: () => post("/rebuild", {}),
	};
}

// A stand-in with the worker's contract: it reads only the scopes it is given, from the repository at its head, and
// ranks claims by how many of the query's words they hold. `asked` records the scopes of each search.
export function fakeWorker(dir: string): Worker & { asked: string[][] } {
	const git = repo(dir);
	const asked: string[][] = [];
	const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
	return {
		asked,
		sync: async () => {},
		rebuild: async () => ({ commit: await git.head(), scopes: {} }),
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
