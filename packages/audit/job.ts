// The audit job's entry (docs/spec/17-audit-and-transcripts.md, build plan PR-09c). Each task is one scheduled
// Container Apps job in infra/audit/main.json, with the audit-job managed identity and the office_audit database role:
//   segments      every audit.segment_minutes
//   verify        every audit.verify_interval_hours
//   reconcile     every audit.reconcile_interval_hours, over twice that window, so a late effect is still read
//   purge         daily: the general chain past audit.general_retention_days, then transcripts past their retention
//   close         daily: the ledger export of each closed period not yet archived, to the accounting container
// It prints one JSON line per outcome. A broken chain also leaves a breaks/ marker blob, which the job's own alert rule
// in infra/audit/ matches and sends to the owner through the job's action group, not through control.
//   DATABASE_URL=postgresql://office_audit@... AUDIT_ENTITY=ent_... AUDIT_ACCOUNT_URL=https://<audit>.blob.core.windows.net \
//   TRANSCRIPTS_ACCOUNT_URL=https://<transcripts>.blob.core.windows.net AZURE_CLIENT_ID=<audit-job client id> \
//   node packages/audit/job.ts <task>
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { closeArchives } from "./close.ts";
import { gapFeed, LAUNCH_GAPS, reconcile, storedFeed } from "./reconcile.ts";
import { azureStore, type BlobStore } from "./store.ts";
import { purgeGeneral, verifyAll, writeSegments } from "./trail.ts";
import { purgeTranscripts } from "./transcripts.ts";

export const TASKS = ["segments", "verify", "reconcile", "purge", "close"] as const;
export type Task = (typeof TASKS)[number];
export type AuditPolicy = {
	segment_minutes: number;
	verify_interval_hours: number;
	reconcile_interval_hours: number;
	general_retention_days: number;
	transcript_retention_days: number;
};

// The pool the entry builds: run() holds one connection for its lock, and a task holds at most one more at a time.
export const poolOptions = (connectionString: string | undefined): pg.PoolConfig => ({ connectionString, max: 2 });

// One run of one task. Two runs of the job never overlap: each takes the same advisory lock, and a run that finds it
// taken does nothing.
export async function run(task: Task, deps: { db: pg.Pool; store: BlobStore; entity: string; policy: AuditPolicy; now: Date }): Promise<unknown[]> {
	const ctx = { db: deps.db, store: deps.store, entity: deps.entity };
	const lock = await deps.db.connect();
	try {
		if (!(await lock.query("select pg_try_advisory_lock(hashtext('theoffice audit job')) as ok")).rows[0].ok) return [{ type: "audit.job_busy", task }];
		try {
			switch (task) {
				case "segments":
					return (await writeSegments(ctx)).map((s) => ({ type: "audit.segment_written", ...s }));
				case "verify":
					return (await verifyAll(ctx)).map((v) => (v.break ? { type: "audit.chain_broken", chain: v.chain, ...v.break } : { type: "audit.verified", chain: v.chain, head_seq: v.head_seq }));
				case "reconcile": {
					const since = new Date(deps.now.getTime() - 2 * deps.policy.reconcile_interval_hours * 3_600_000);
					// Each launch connector answers what its feed lacks. Every live connector of the entity, and every connector
					// with a read that ends inside this run's window, is matched from those reads, and one never read, or whose
					// reads stopped, answers a gap. A connector taken out of service stops being reconciled once its last read
					// leaves the window.
					const read = (
						await deps.db.query(
							`select c.id as c from connector c join business b on b.id = c.business where b.entity = $1 and c.state = 'live'
							union select payload ->> 'connector' from event where type = 'effects.read' and (payload ->> 'until')::timestamptz > $2 order by 1`,
							[deps.entity, since.toISOString()],
						)
					).rows.map((r) => storedFeed(deps.db, String(r.c), deps.policy.reconcile_interval_hours));
					const r = await reconcile(ctx, [...Object.keys(LAUNCH_GAPS).map(gapFeed), ...read], since, deps.now);
					return [...r.unexplained.map((e) => ({ type: "effect.unexplained", ...e })), ...r.gaps.map((g) => ({ type: "audit.feed_gap", ...g })), { type: "audit.reconciled", matched: r.matched }];
				}
				case "purge": {
					const general = await purgeGeneral(ctx, deps.policy.general_retention_days, deps.now);
					const runs = await purgeTranscripts(ctx, deps.policy.transcript_retention_days, deps.now);
					return [
						general && "refused" in general ? { type: "audit.general_purge_refused", ...general } : { type: "audit.general_purged", ...general },
						...runs.purged.map((run) => ({ type: "transcript.purged", run })),
						...runs.refused.map((r) => ({ type: "transcript.purge_refused", ...r })),
					];
				}
				case "close":
					return (await closeArchives(ctx)).map((a) => ({ type: "audit.close_archived", ...a }));
			}
		} finally {
			await lock.query("select pg_advisory_unlock(hashtext('theoffice audit job'))");
		}
	} finally {
		lock.release();
	}
}

// A token for https://storage.azure.com/ from the Container Apps job's managed identity: IDENTITY_ENDPOINT with the
// X-IDENTITY-HEADER of IDENTITY_HEADER and api-version 2019-08-01, and client_id naming audit-job, since without it the
// endpoint asks for a system-assigned identity the job does not have ("Managed identities in Azure Container Apps", read
// on Microsoft Learn 11 December 2026). infra/audit/ sets AZURE_CLIENT_ID to audit-job's client id. The request ends
// after `timeoutMs`, as each store call does.
export async function storageToken(env: Record<string, string | undefined> = process.env, get: typeof fetch = fetch, timeoutMs = 30_000): Promise<string> {
	if (!env.AZURE_CLIENT_ID) throw new Error("no managed identity: AZURE_CLIENT_ID is unset");
	const q = new URLSearchParams({ resource: "https://storage.azure.com/", "api-version": "2019-08-01", client_id: env.AZURE_CLIENT_ID });
	const r = await get(`${env.IDENTITY_ENDPOINT}?${q}`, {
		headers: { "x-identity-header": env.IDENTITY_HEADER ?? "" },
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!r.ok) throw new Error(`managed identity token: ${r.status}`);
	return ((await r.json()) as { access_token: string }).access_token;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const task = process.argv[2] as Task;
	if (!TASKS.includes(task)) throw new Error(`usage: node packages/audit/job.ts ${TASKS.join("|")}`);
	// The operating policy's audit section, from the file as the console and the other control jobs read their
	// sections (G-30). A signed policy_version document holds only treasury keys, so there is no audit section to read.
	const policy: AuditPolicy = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8")).audit;
	const db = new pg.Pool(poolOptions(process.env.DATABASE_URL));
	const store = azureStore(
		(url, init) => fetch(url, init),
		{ audit: process.env.AUDIT_ACCOUNT_URL ?? "", transcripts: process.env.TRANSCRIPTS_ACCOUNT_URL ?? "" },
		storageToken,
	);
	try {
		for (const line of await run(task, { db, store, entity: process.env.AUDIT_ENTITY ?? "", policy, now: new Date() })) console.log(JSON.stringify(line));
	} finally {
		await db.end();
	}
}
