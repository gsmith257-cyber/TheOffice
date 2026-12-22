// GitLab Runner as Container Apps jobs, one per venture (build plan PR-12h, gate G-77,
// docs/spec/18-venture-infrastructure.md#runners). The trigger is the executor's poll: each venture's job has a manual
// trigger, so only the executor's identity starts it, and it starts one execution per pending CI job of the venture's
// own project, with no template override, so no execution can name a secret or an image the job does not hold. Each
// execution runs `gitlab-runner run-single` for one job and exits. The runner is a project runner locked to that
// project, so GitLab hands it no other project's job, and `startRunner` refuses a CI job of another venture's project
// before any call to Azure.
import { calls } from "../../connectors/gitlab/gitlab.ts";
import type { FixMerge, FixRead, GitLabWork } from "../../control/delivery/gitlab-work.ts";
import type pg from "pg";
import type { BusinessId, LegalEntityId } from "../../core/ids.ts";
import type { Power } from "./power.ts";
import { armParams, OwnerStopped, type Send } from "./send.ts";

// A venture's runner: its project on the internal GitLab, by GitLab's id, and its Container Apps job's resource id.
export type Venture = { business: BusinessId; project: number; job: string };
export type CiJob = { id: number; status: string; pipeline: { id: number; project_id: number } };
export type Started = { ok: true; business: BusinessId; ci_job: number; execution: string | null } | { ok: false; business: BusinessId; ci_job: number; reason: "other_venture" | "public_repository" };

const LIVE = new Set(["Running", "Processing"]);

export function runners(cfg: { gitlab: Send; arm: Send; ventures: () => readonly Venture[] | Promise<readonly Venture[]>; perVenture?: number }) {
	const perVenture = cfg.perVenture ?? 2;
	let busy = false;
	const jobParams = (v: Venture) => {
		const j = armParams(v.job, "microsoft.app/jobs");
		return { subscription: j.subscription, group: j.group, job: j.name };
	};

	// One execution of the venture's own runner job, for a CI job of the venture's own project.
	async function startRunner(v: Venture, ci: CiJob): Promise<Started> {
		if (ci.pipeline?.project_id !== v.project) return { ok: false, business: v.business, ci_job: ci.id, reason: "other_venture" };
		// PR-12e: a runner refuses a public repository, whose workflows anyone could write (G-77), however it became public.
		const p = (await cfg.gitlab(calls.project(v.business))) as { visibility?: unknown };
		if (p.visibility !== "private") return { ok: false, business: v.business, ci_job: ci.id, reason: "public_repository" };
		const answer = (await cfg.arm({ operation: "job.start", params: jobParams(v), query: {}, body: null, key: `${v.business}:${ci.id}` })) as { name?: unknown } | null;
		return { ok: true, business: v.business, ci_job: ci.id, execution: typeof answer?.name === "string" ? answer.name : null };
	}

	// One poll: for each venture, its pending and running CI jobs and its live executions. An execution that has not yet
	// taken a job counts against the pending ones, so a CI job starts one execution. Returns what it started.
	async function dispatch(): Promise<Started[]> {
		const out: Started[] = [];
		let active = false;
		for (const v of await cfg.ventures()) {
			const [pending, running, answer] = (await Promise.all([
				cfg.gitlab(calls.jobs(v.business, "pending")),
				cfg.gitlab(calls.jobs(v.business, "running")),
				cfg.arm({ operation: "job.executions", params: jobParams(v), query: {}, body: null, key: null }),
			])) as [CiJob[], CiJob[], { value?: { properties?: { status?: string } }[] }];
			const live = (answer.value ?? []).filter((e) => LIVE.has(e.properties?.status ?? "")).length;
			active ||= pending.length + running.length + live > 0;
			const waiting = Math.max(0, live - running.length);
			const n = Math.max(0, Math.min(pending.length - waiting, perVenture - live));
			for (const ci of pending.slice(0, n)) out.push(await startRunner(v, ci));
		}
		busy = active;
		return out;
	}

	return { dispatch, startRunner, busy: () => busy };
}

export type Runners = ReturnType<typeof runners>;

// The provider of a venture's runner connector, the business's vault scope that holds its runner token. packages/core
// holds it, with the other providers that have no effects feed.
export { RUNNER_PROVIDER } from "../../core/connector/manifest.ts";
import { RUNNER_PROVIDER } from "../../core/connector/manifest.ts";

// A venture's runner job's name: `job-` and the ULID of its business id in lower case, 30 characters. A Container Apps
// job's name takes lower-case letters, digits and hyphens, starts with a letter and is under 32 characters, so the id's
// `biz_` prefix cannot stay. infra/gitlab/main.json names each venture's job by the same rule.
export const runnerJob = (business: BusinessId): string => `job-${business.slice(business.indexOf("_") + 1).toLowerCase()}`;

// The poll's ventures, from the database: each business of the entity with a live runner connector. Its project's id is
// read once from the internal GitLab by the venture's path, and its runner job is runnerJob's name in the VM's resource
// group (infra/gitlab).
export function venturesOf(cfg: { pool: Pick<pg.Pool, "query">; entity: LegalEntityId; vm: string; gitlab: Send }): () => Promise<Venture[]> {
	const projects = new Map<BusinessId, number>();
	const group = cfg.vm.slice(0, cfg.vm.toLowerCase().indexOf("/providers/"));
	return async () => {
		const sql = "select distinct c.business from connector c join business b on b.id = c.business where b.entity = $1 and c.provider = $2 and c.state = 'live' order by c.business";
		const out: Venture[] = [];
		for (const { business } of (await cfg.pool.query(sql, [cfg.entity, RUNNER_PROVIDER])).rows as { business: BusinessId }[]) {
			const project = projects.get(business) ?? ((await cfg.gitlab(calls.project(business))) as { id: number }).id;
			projects.set(business, project);
			out.push({ business, project, job: `${group}/providers/Microsoft.App/jobs/${runnerJob(business)}` });
		}
		return out;
	};
}

// The runners.dispatch cycle's port (packages/control/loop/store.ts dispatchRunners): a dispatch while GitLab answers.
// A tool that is off or still starting has no CI job to start, and the poll never starts it. `running` says whether the
// VM ran at this minute, which the watchdog's backups check counts.
// While it runs, the same minute reads the ventures' default-branch heads (`heads`, L39), and names each venture whose
// read failed in `unread`, which the run's output keeps. Then it does control's GitLab work for the minute (`act`, L138).
// An approved fix is queued work: `start` starts a deallocated VM for its merge, which a later minute then does (L140),
// and a closed venture's archive is too (L147).
// `images` builds the green commits the heads' reads found, and reads the builds under way at Azure, which go on whether
// the VM runs or not (L141).
export const dispatchPort = (ci: Pick<Runners, "dispatch">, tool: Pick<Power, "state">, heads?: () => Promise<HeadReads>, act?: (work: GitLabWork) => Promise<HeadReads["unread"]>, start?: () => void, images?: (running: boolean) => Promise<HeadReads["unread"]>) => async (work: GitLabWork): Promise<{ started: Started[]; running: boolean; unread?: HeadReads["unread"] }> => {
	const running = tool.state() === "running" || tool.state() === "backing_up";
	if ((work.merges.length || work.archives.length) && tool.state() === "deallocated") start?.();
	const started = running ? await ci.dispatch() : [];
	const unread = [...(running ? ((await heads?.())?.unread ?? []) : []), ...((await images?.(running)) ?? []), ...(running ? ((await act?.(work)) ?? []) : [])];
	return unread.length ? { started, running, unread } : { started, running };
};

// Control's GitLab work (packages/control/delivery/gitlab-work.ts), each item on its own: one that fails is named with its
// venture and the error, control asks for it again, and the others go on. An owner stop ends the minute's work, as it
// ends the head reads. A venture of another entity gets nothing.
export function gitlabWorker(cfg: { mine: (business: BusinessId) => Promise<boolean>; readFix: (x: FixRead) => Promise<unknown>; mergeFix: (x: FixMerge) => Promise<unknown>; setExceptions: (business: BusinessId, exceptions: readonly string[]) => Promise<void>; archive: (business: BusinessId) => Promise<void> }) {
	return async (work: GitLabWork): Promise<HeadReads["unread"]> => {
		const failed: HeadReads["unread"] = [];
		const acts = [...work.exceptions.map((x) => ({ business: x.business, act: () => cfg.setExceptions(x.business, x.exceptions) })), ...work.merges.map((x) => ({ business: x.business, act: () => cfg.mergeFix(x) })), ...work.fixes.map((x) => ({ business: x.business, act: () => cfg.readFix(x) })), ...work.archives.map((business) => ({ business, act: () => cfg.archive(business) }))];
		for (const { business, act } of acts)
			try {
				if (!(await cfg.mine(business))) throw new Error(`${business} is no venture of this entity`);
				await act();
			} catch (e) {
				if (e instanceof OwnerStopped) break;
				failed.push({ business, reason: e instanceof Error ? e.message : String(e) });
			}
		return failed;
	};
}

// A pipeline status after which GitLab runs nothing more of it.
export const FINISHED = ["success", "failed", "canceled", "skipped"] as const;
// L39 (docs/spec/16-objectives-and-delivery.md#releases): on the dispatch minute, while the VM runs, the executor reads
// CI for each venture's default-branch head that no ci_result of a finished pipeline names yet, so control opens
// developer.release on the first green commit with no preview. A venture here is one whose gitlab.create_project the
// executor ran with effect_confirmed (L45): the receipt its action.executed names, written in the same transaction,
// since the executor's row policy on `event` hides action.executed from it. A claim whose create then failed has no such
// receipt, so its venture, which has no project, is not read, and nor is one whose repository is archived (L147). A venture whose head or CI read fails is skipped and named
// in `unread` with the error, which control keeps as the cycle run's output, and the minute goes on with the others.
// The read takes no lease on the VM, so it never starts the VM or keeps it from its idle stop: no pipeline completes
// while the VM is deallocated, and the next start's first dispatch reads whatever finished before the stop.
export type HeadReads = { read: { business: BusinessId; commit: string }[]; unread: { business: BusinessId; reason: string }[] };
export function headReads(cfg: { pool: Pick<pg.Pool, "query">; entity: LegalEntityId; head: (business: BusinessId) => Promise<string>; readCi: (business: BusinessId, commit: string) => Promise<unknown> }) {
	const sql = `select distinct q.action ->> 'business' as business from receipt r join action_request q on q.id = r.action_request
		join business b on b.id = q.action ->> 'business'
		where b.entity = $1 and q.action ->> 'kind' = 'gitlab.create_project' and r.result ->> 'trigger' = 'effect_confirmed'
			and not exists (select from event e where e.type = 'repository.archived' and e.business = b.id) order by 1`;
	return async (): Promise<HeadReads> => {
		const out: HeadReads = { read: [], unread: [] };
		for (const { business } of (await cfg.pool.query(sql, [cfg.entity])).rows as { business: BusinessId }[]) {
			try {
				const commit = await cfg.head(business);
				if ((await cfg.pool.query("select from ci_result where business = $1 and commit_sha = $2 and status = any($3)", [business, commit, FINISHED])).rowCount) continue;
				await cfg.readCi(business, commit);
				out.read.push({ business, commit });
			} catch (e) {
				// Under an owner stop the sender refuses each read before anything is sent, so the minute reads no more and
				// still completes: the first dispatch after the stop lifts reads what finished meanwhile.
				if (e instanceof OwnerStopped) break;
				out.unread.push({ business, reason: e instanceof Error ? e.message : String(e) });
			}
		}
		return out;
	};
}
