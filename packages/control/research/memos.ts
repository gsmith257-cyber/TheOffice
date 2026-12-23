// R-01's memos (docs/spec/10-research-and-ventures.md): the committed files of research/ the pipeline starts from.
// control imports each one it has not imported, as the Research lead, when it starts and before each weekly research
// review (L126). A memo Screen has no room for waits for the next import.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Ctx, importMemo, type ResearchPolicy } from "./research.ts";

export type MemoImport = { imported: string[]; waiting: string[]; refused: { source: string; reason: string; field?: string }[] };

export async function importMemos(pool: pg.Pool, ctx: Ctx, policy: ResearchPolicy, dir: string, at: Instant): Promise<MemoImport> {
	const out: MemoImport = { imported: [], waiting: [], refused: [] };
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md").sort()) {
		const source = `research/${file}`;
		const r = await importMemo(pool, ctx, policy, { source, markdown: readFileSync(join(dir, file), "utf8"), at });
		if (r.ok) {
			if (r.value.created) out.imported.push(source);
		} else if (r.reason === "stage_full") out.waiting.push(source);
		else out.refused.push({ source, reason: r.reason, ...(r.field ? { field: r.field } : {}) });
	}
	return out;
}
