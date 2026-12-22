// Record a transcript hold or its release as control does: the owner's way to keep a session's record, and the operator's
// Live step in infra/audit/README.md. Compliance and the independent reviewer place theirs through `submit`.
// DATABASE_URL names office_control.
//   node packages/audit/hold.ts hold <entity> <run> <hold id> <reason>
//   node packages/audit/hold.ts release <entity> <run> <hold id>
import pg from "pg";
import { recordHold, recordRelease } from "./transcripts.ts";

const [op, entity, run, hold, reason] = process.argv.slice(2);
if (!entity || !run || !hold || !(op === "release" || (op === "hold" && reason))) throw new Error("usage: node packages/audit/hold.ts hold <entity> <run> <hold id> <reason> | release <entity> <run> <hold id>");
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
try {
	if (op === "hold") await recordHold(db, entity, run, hold, reason!);
	else await recordRelease(db, entity, run, hold);
	console.log(JSON.stringify({ type: op === "hold" ? "transcript.held" : "transcript.released", run, hold }));
} finally {
	await db.end();
}
