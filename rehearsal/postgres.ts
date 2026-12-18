// The rehearsal's Postgres: one cluster under libfaketime on the night's offset file, with WAL archived for the restore
// drill. Every server command runs through `exec`, a command prefix: locally `runuser -u postgres --`, in CI
// `docker exec -u postgres <container>` on the image in rehearsal/postgres/, so the drill runs the same steps in both.
import { spawnSync } from "node:child_process";
import pg from "pg";
import type { Instant } from "../packages/core/treasury/keys.ts";

export type ClusterOptions = {
	exec: readonly string[];
	bin: string;
	// A folder the server's user owns: data/, archive/ and backup/ go under it.
	dir: string;
	port: number;
	host: string;
	offsetFile: string;
	// libfaketime built without its sleep wrappers (rehearsal/README.md), or null to run on the wall clock.
	faketime: string | null;
	locale?: string;
};

export type Cluster = ReturnType<typeof cluster>;

export function cluster(o: ClusterOptions) {
	const env = o.faketime ? [`LD_PRELOAD=${o.faketime}`, `FAKETIME_TIMESTAMP_FILE=${o.offsetFile}`, "FAKETIME_NO_CACHE=1", "DONT_FAKE_MONOTONIC=1"] : [];
	const run = (args: readonly string[], what: string): string => {
		const r = spawnSync(o.exec[0]!, [...o.exec.slice(1), "env", ...env, ...args], { encoding: "utf8", timeout: 120_000 });
		if (r.status !== 0) throw new Error(`${what} failed (${r.status ?? r.signal}): ${r.stderr || r.stdout}`);
		return r.stdout;
	};
	const sh = (script: string, what: string) => run(["sh", "-c", script], what);
	const settings = (data: string) =>
		`-p ${o.port} -k /tmp -c listen_addresses=${o.host} -c max_connections=200 -c wal_level=replica -c archive_mode=on -c archive_timeout=0 -c "archive_command=test ! -f ${o.dir}/archive/%f && cp %p ${o.dir}/archive/%f" -D ${data}`;
	const url = (db = "office", user = "postgres") => `postgresql://${user}@${o.host}:${o.port}/${db}`;
	const query = async <T>(sql: string, args: unknown[] = []): Promise<T[]> => {
		const c = new pg.Client({ connectionString: url() });
		await c.connect();
		try {
			return (await c.query(sql, args)).rows as T[];
		} finally {
			await c.end();
		}
	};
	const start = (data: string) => run([`${o.bin}/pg_ctl`, "-w", "-t", "120", "-l", `${o.dir}/server.log`, "-o", settings(data), "start", "-D", data], "pg_ctl start");
	return {
		url,
		query,
		init() {
			// A fresh cluster starts its WAL names again, so an earlier night's archive would refuse its first segment.
			sh(`rm -rf ${o.dir}/data ${o.dir}/data.lost ${o.dir}/archive ${o.dir}/backup && mkdir -p ${o.dir}/archive`, "mkdir");
			run([`${o.bin}/initdb`, "-D", `${o.dir}/data`, "-A", "trust", "-E", "UTF8", `--locale=${o.locale ?? "C"}`], "initdb");
		},
		start: () => start(`${o.dir}/data`),
		stop: () => run([`${o.bin}/pg_ctl`, "-w", "-m", "fast", "stop", "-D", `${o.dir}/data`], "pg_ctl stop"),
		createdb: (name: string) => run([`${o.bin}/createdb`, "-h", "/tmp", "-p", String(o.port), name], "createdb"),
		basebackup: () => {
			sh(`rm -rf ${o.dir}/backup`, "clear backup");
			run([`${o.bin}/pg_basebackup`, "-h", "/tmp", "-p", String(o.port), "-D", `${o.dir}/backup`, "-c", "fast"], "pg_basebackup");
		},
		// Close the current WAL segment and wait until the archiver has copied it, so a recovery can replay up to now.
		async archiveNow(): Promise<string> {
			const { wal } = (await query<{ wal: string }>("select pg_walfile_name(pg_switch_wal()) as wal"))[0]!;
			for (let i = 0; i < 600; i++) {
				const { last } = (await query<{ last: string | null }>("select last_archived_wal as last from pg_stat_archiver"))[0]!;
				if (last && last >= wal) return wal;
				await new Promise((r) => setTimeout(r, 100));
			}
			throw new Error(`the archiver did not copy ${wal} within 60 s`);
		},
		// Stop the server, put the base backup in place of its data, and recover from the archive to `target`, promoting
		// there. The old data stays beside it as data.lost/ for evidence.
		async recover(target: Instant): Promise<void> {
			// recovery_target_time takes Postgres's own form, to the second, not an ISO instant.
			const at = `${target.slice(0, 10)} ${target.slice(11, 19)}+00`;
			run([`${o.bin}/pg_ctl`, "-w", "-m", "fast", "stop", "-D", `${o.dir}/data`], "pg_ctl stop");
			sh(
				`rm -rf ${o.dir}/data.lost && mv ${o.dir}/data ${o.dir}/data.lost && cp -a ${o.dir}/backup ${o.dir}/data && touch ${o.dir}/data/recovery.signal && ` +
					`printf "restore_command = 'cp ${o.dir}/archive/%%f %%p'\\nrecovery_target_time = '${at}'\\nrecovery_target_action = 'promote'\\n" >> ${o.dir}/data/postgresql.auto.conf`,
				"prepare recovery",
			);
			start(`${o.dir}/data`);
			for (let i = 0; i < 1200; i++) {
				const recovering = await query<{ recovering: boolean }>("select pg_is_in_recovery() as recovering").then((r) => r[0]!.recovering, () => true);
				if (!recovering) return;
				await new Promise((r) => setTimeout(r, 100));
			}
			throw new Error("the recovered server did not promote within 120 s");
		},
		log: () => sh(`cat ${o.dir}/server.log`, "read the server log"),
	};
}
