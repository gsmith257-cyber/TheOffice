// A sandboxed task's project token (lead decisions L30 and L76, docs/spec/18-venture-infrastructure.md#the-internal-gitlab).
// The runner's only egress is control (docs/spec/07-security.md#trust-boundaries), and only the executor holds GitLab's
// automation token, so the runner asks control's port for the task it is about to run, control checks the task, and
// asks the executor to mint the token on that task's venture's own project. control asks only for a task of its own
// entity that names a business, whose registered type runs in a sandbox, and that is open and due for its next run by
// control's due rule, the one its `request` answers, so a redone run gets its token as the first run did. The mint is
// keyed to the task and its run count: every ask for the same next run shares one executor call and its token, which
// control keeps in memory until the task's next ask after that run starts, and stores nowhere (L80).
import { join } from "node:path";
import type pg from "pg";
import type { BusinessId, LegalEntityId } from "../../core/ids.ts";
import { noProjects, recordNoProject } from "../loop/store.ts";
import { REPO, taskTypeFiles } from "../tasks/load.ts";
import { dueRuns } from "../tasks/tasks.ts";

export type SandboxToken = { project: string; value: string; expires_at: string };
export type SandboxRefusal = { ok: false; reason: "unknown_task" | "not_sandboxed" | "not_due" | "no_mint" | "no_project"; message: string };
export type NoProject = { ok: false; reason: "no_project" };

// The task types whose file sets `sandbox` (task-types/).
export const SANDBOXED: ReadonlySet<string> = new Set(
	taskTypeFiles(join(REPO, "task-types"))
		.map((f) => JSON.parse(f.text) as { name?: unknown; sandbox?: unknown })
		.filter((t) => t.sandbox === true)
		.map((t) => String(t.name)),
);

export function sandboxTokens(cfg: { pool: pg.Pool; entity: LegalEntityId; mint: ((x: { business: BusinessId; task: string }) => Promise<SandboxToken | NoProject>) | undefined }) {
	const refuse = (reason: SandboxRefusal["reason"], message: string): SandboxRefusal => ({ ok: false, reason, message });
	// Per task, the run count of the next run its token is for, and that one executor call. A failed call, and an
	// answer of no project, are forgotten.
	const minted = new Map<string, { runs: number; token: Promise<SandboxToken | NoProject> }>();
	return async (task: string): Promise<SandboxToken | SandboxRefusal> => {
		const t = (await cfg.pool.query("select t.business, y.name from task t join task_type y on y.id = t.task_type join business b on b.id = t.business where t.id = $1 and b.entity = $2", [task, cfg.entity])).rows[0];
		if (!t) return refuse("unknown_task", `${task} is no task of a venture of ${cfg.entity}`);
		if (!SANDBOXED.has(t.name)) return refuse("not_sandboxed", `${t.name} does not run in a sandbox`);
		const runs = await dueRuns(cfg.pool, task);
		if (runs === null) {
			minted.delete(task);
			return refuse("not_due", `${task} is due no run: it is closed, a run of it is going, waits for its verdict or was accepted, or it has used its runs`);
		}
		if (!cfg.mint) return refuse("no_mint", "no executor port mints a sandbox token here");
		// L79: a venture the executor found no GitLab project for is recorded once, and control asks the executor for none of
		// its tokens until a gitlab.create_project makes the project.
		const none = () => refuse("no_project", `${t.business} has no GitLab project yet, so ${task}'s sandbox waits until a gitlab.create_project makes it`);
		if ((await noProjects(cfg.pool, cfg.entity, t.business)).length) return none();
		let next = minted.get(task);
		if (next?.runs !== runs) {
			const made = { runs, token: cfg.mint({ business: t.business, task }) };
			minted.set(task, made);
			made.token.catch(() => minted.get(task) === made && minted.delete(task));
			next = made;
		}
		const token = await next.token;
		if (!("ok" in token)) return token;
		if (minted.get(task) === next) minted.delete(task);
		await recordNoProject(cfg.pool, cfg.entity, t.business);
		return none();
	};
}
