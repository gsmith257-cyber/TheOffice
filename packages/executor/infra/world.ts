// The test world for the executor's infrastructure work: a virtual clock, the fake Azure with the GitLab VM and one
// runner job per venture, and the fake GitLab, which answers only while the VM runs and has finished booting. Every
// call goes through `direct`, the executor's request path, with the GitLab connector's check.
import { FakeGitLab } from "../../connectors/gitlab/fake.ts";
import { calls, gitlab, MANIFEST as GITLAB_MANIFEST } from "../../connectors/gitlab/gitlab.ts";
import { parseManifest } from "../../core/connector/manifest.ts";
import { type BusinessId, newId } from "../../core/ids.ts";
import { virtualClock } from "../fake.ts";
import { FakeAzure } from "./fake.ts";
import { type Backup, type LastBackup, power } from "./power.ts";
import { runners, type Venture } from "./runners.ts";
import { COMPUTE, direct, type Send } from "./send.ts";

export const SUB = "/subscriptions/00000000-0000-4000-8000-000000000001/resourcegroups/rg-office-tools/providers";
export const VM = `${SUB}/microsoft.compute/virtualmachines/vm-gitlab`;
export const jobOf = (name: string) => `${SUB}/microsoft.app/jobs/${name}`;
export const AUTOMATION = "glpat-automation-a";
export const ARM_TOKEN = "arm-token-a";
// GitLab's own boot after the VM reports running.
export const GITLAB_BOOT_MS = 3 * 60_000;

export function world(o: { idleMinutes?: number; vm?: "deallocated" | "running"; busy?: () => boolean; record?: (b: Backup) => Promise<void>; lastBackup?: LastBackup } = {}) {
	const clock = virtualClock("2026-12-11T09:00:00Z");
	const azure = new FakeAzure(clock, ARM_TOKEN);
	azure.addVm("vm-gitlab", o.vm ?? "deallocated");
	const gl = new FakeGitLab({ automationToken: AUTOMATION });
	gl.reachable = () => {
		const since = azure.runningSince("vm-gitlab");
		return since !== null && clock.now() - since >= GITLAB_BOOT_MS;
	};
	const parsed = parseManifest(GITLAB_MANIFEST);
	if (!parsed.ok) throw new Error(parsed.errors.join("; "));
	const adapter = gitlab({ now: clock.now });
	// The owner stop over the company's tools, which the executor reads before each call.
	const stop = { on: false };
	const stopped = () => stop.on;
	const glSend = direct(parsed.value, gl, { credential: () => AUTOMATION, stopped, check: adapter.check });
	const arm = direct(COMPUTE, azure, { credential: () => ARM_TOKEN, stopped });
	const ventures: Venture[] = [];
	const ci = runners({ gitlab: glSend, arm, ventures: () => ventures });
	// The backups the executor recorded, as the record port received them.
	const recorded: Backup[] = [];
	const record = o.record ?? (async (b: Backup) => void recorded.push(b));
	const tool = power({ vm: VM, location: "eastus", arm, gitlab: glSend, clock, idleMinutes: o.idleMinutes ?? 30, backup: { script: "/usr/local/sbin/office-gitlab-backup", timeoutMs: 30 * 60_000 }, record, busy: o.busy ?? ci.busy, lastBackup: o.lastBackup ?? null });
	return { clock, azure, gl, glSend, arm, stop, stopped, ventures, ci, tool, recorded, newVenture: () => newId("business") };
}

// The runner job's image: `gitlab-runner run-single` with the venture's runner token takes one job, runs it, and
// reports its end. The token is the job's secret, which the venture's runner job holds (infra/gitlab).
export function runnerImage(gl: FakeGitLab, tokens: Map<string, string>, ran: { job: string; project: number; ci_job: number }[]) {
	return async (job: string): Promise<"Succeeded" | "Failed"> => {
		const token = tokens.get(job);
		if (!token) return "Failed";
		const taken = (await gl.api("", "POST", "/api/v4/jobs/request", {}, { token })) as { id: number; project_id: number } | null;
		if (!taken) return "Succeeded";
		ran.push({ job, project: taken.project_id, ci_job: taken.id });
		await gl.api("", "PUT", `/api/v4/jobs/${taken.id}`, {}, { token, state: "success" });
		return "Succeeded";
	};
}

// A venture's project runner, as projectMaker registers it, without its vault write and its cleanup.
export async function registerRunner(gitlab: Send, business: BusinessId, description: string): Promise<{ project: number; runner: number; token: string }> {
	const project = (await gitlab(calls.project(business))) as { id: number };
	const r = (await gitlab(calls.projectRunner(project.id, description))) as { id: number; token: string };
	return { project: project.id, runner: r.id, token: r.token };
}
