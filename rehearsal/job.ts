// The audit job as a cron runs it: `node packages/audit/job.ts <task>` in its own process, on the night's database,
// file store and offset clock. Each run's JSON lines are its result.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

export type JobEnv = { DATABASE_URL: string; AUDIT_ENTITY: string; AUDIT_STORE_DIR: string; OFFICE_CLOCK_FILE: string };
export type AuditJob = (task: string) => Promise<Record<string, unknown>[]>;

export function auditJob(env: JobEnv): AuditJob {
	return (task) =>
		new Promise((resolve, reject) =>
			execFile(process.execPath, [`${ROOT}packages/audit/job.ts`, task], { env: { ...process.env, ...env, OFFICE_ENV: "development" }, timeout: 300_000 }, (err, stdout, stderr) => {
				if (err) return reject(new Error(`audit job ${task}: ${err.message}\n${stderr}`));
				resolve(stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
			}),
		);
}
