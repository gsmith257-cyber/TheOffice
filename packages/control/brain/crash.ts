// A test helper for brain.db.test.ts: control with the brain open on a scratch database, killed by SIGKILL after its
// first commit lands and before the commit's event is appended.
//   node packages/control/brain/crash.ts <database url> <entity> <repository> <role> <draft json> <at>
import pg from "pg";
import type { LegalEntityId, RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { brain } from "./brain.ts";
import { fakeWorker } from "./worker.ts";

const [url, entity, dir, role, draft, at] = process.argv.slice(2) as [string, LegalEntityId, string, RoleId, string, Instant];
const pool = new pg.Pool({ connectionString: url });
const b = brain({
	pool,
	entity,
	dir,
	worker: fakeWorker(dir),
	afterCommit: async () => {
		process.kill(process.pid, "SIGKILL");
		await new Promise(() => {});
	},
});
await b.propose({ role, draft: JSON.parse(draft), at });
