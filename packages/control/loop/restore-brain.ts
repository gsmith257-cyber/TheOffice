// The brain half of the restore drill (docs/spec/07-security.md#backups-restore-and-replay), which the operator runs
// while control is stopped, after the audit job restored the events and cleared the write freeze:
//   DATABASE_URL=<control's URL> ENTITY=ent_... BRAIN_DIR=<new bare repository> BRAIN_WORKER_URL=http://... BRAIN_BUNDLES=<container URL or directory> \
//     [BRAIN_WORKER_APP_ID=<the worker's app client id>] node packages/control/loop/restore-brain.ts [bundle]
// It takes the latest nightly bundle, or the one named, into BRAIN_DIR, then appends the event of every commit the
// restored database lacks. It prints the bundle, its commit and what the replay did, and never writes over a repository.
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { storageToken } from "../../audit/job.ts";
import { restoreBrain } from "../brain/cycles.ts";
import { brainWorker, bundleStore } from "./main.ts";

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const e = process.env;
	const missing = ["DATABASE_URL", "ENTITY", "BRAIN_DIR", "BRAIN_WORKER_URL", "BRAIN_BUNDLES"].filter((k) => !e[k]);
	const [url, entity, dir, worker, bundles] = [e.DATABASE_URL!, e.ENTITY as LegalEntityId, e.BRAIN_DIR!, e.BRAIN_WORKER_URL!, e.BRAIN_BUNDLES!];
	const why = missing.length ? `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} unset` : existsSync(dir) && readdirSync(dir).length ? `${dir} is not empty: name a new folder, and point control at it once the restore is checked` : null;
	if (why) {
		console.error(`restore-brain: ${why}`);
		process.exit(2);
	}
	const pool = new pg.Pool({ connectionString: url, max: 4 });
	try {
		const now = new Date().toISOString() as Instant;
		console.log(JSON.stringify(await restoreBrain({ pool, entity, dir, worker: brainWorker(e, worker), bundles: bundleStore(bundles, () => new Date(), () => storageToken(e)), ...(process.argv[2] ? { blob: process.argv[2] } : {}) }, now), null, "\t"));
	} catch (err) {
		console.error(`restore-brain: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	} finally {
		await pool.end();
	}
}
