// A sandboxed task's project token (lead decision L30, docs/spec/18-venture-infrastructure.md#the-internal-gitlab). The
// runner's only egress is control (docs/spec/07-security.md#trust-boundaries), and only the executor holds GitLab's
// automation token, so the runner asks control's port for the task it is about to run, control checks the task, and
// asks the executor to mint the token on that task's venture's own project. control asks only for a task of its own
// entity that is open with no run yet, names a business, and whose registered type runs in a sandbox. control relays
// the token to the runner and keeps no copy.
import { join } from "node:path";
import type pg from "pg";
import type { BusinessId, LegalEntityId } from "../../core/ids.ts";
import { REPO, taskTypeFiles } from "../tasks/load.ts";

export type SandboxToken = { project: string; value: string; expires_at: string };
export type SandboxRefusal = { ok: false; reason: "unknown_task" | "not_sandboxed" | "not_open" | "no_mint"; message: string };

// The task types whose file sets `sandbox` (task-types/).
export const SANDBOXED: ReadonlySet<string> = new Set(
	taskTypeFiles(join(REPO, "task-types"))
		.map((f) => JSON.parse(f.text) as { name?: unknown; sandbox?: unknown })
		.filter((t) => t.sandbox === true)
		.map((t) => String(t.name)),
);

export function sandboxTokens(cfg: { pool: pg.Pool; entity: LegalEntityId; mint: ((x: { business: BusinessId; task: string }) => Promise<SandboxToken>) | undefined }) {
	const refuse = (reason: SandboxRefusal["reason"], message: string): SandboxRefusal => ({ ok: false, reason, message });
	return async (task: string): Promise<SandboxToken | SandboxRefusal> => {
		const t = (
			await cfg.pool.query(
				`select t.business, t.state, y.name, exists (select from agent_run r where r.task = t.id) as ran
				from task t join task_type y on y.id = t.task_type join business b on b.id = t.business where t.id = $1 and b.entity = $2`,
				[task, cfg.entity],
			)
		).rows[0];
		if (!t) return refuse("unknown_task", `${task} is no task of a venture of ${cfg.entity}`);
		if (!SANDBOXED.has(t.name)) return refuse("not_sandboxed", `${t.name} does not run in a sandbox`);
		if (t.state !== "open" || t.ran) return refuse("not_open", `${task} is ${t.state}${t.ran ? " and has a run" : ""}`);
		if (!cfg.mint) return refuse("no_mint", "no executor port mints a sandbox token here");
		return cfg.mint({ business: t.business, task });
	};
}
