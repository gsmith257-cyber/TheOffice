// Break one rule of the audit model at a time, in a temporary copy, and check that
// spec/audit/check.ts fails each time.   node spec/audit/mutations.ts
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const source = readFileSync(join(root, "spec/audit/chain.ts"), "utf8");

const MUTATIONS: [string, string, string][] = [
	["skip the hash check", "if (hashOf(unsigned) !== hash) return", "if (false) return"],
	["skip the prev-hash check", 'return { seq: e.seq, reason: "prev_mismatch" }', "{}"],
	["skip the sequence check", 'if (e.seq !== i + 1) return { seq: i + 1, reason: "seq_gap" };', ""],
	["compare only segment heads", 'if (canonical(a) !== canonical(b)) return { seq: a.seq, reason: "segment_mismatch" };', ""],
	["skip the segment head check", 'if (log[s.to_seq - 1].hash !== s.head_hash) return { seq: s.to_seq, reason: "segment_mismatch" };', ""],
	["accept a log shorter than its anchors", 'if (log.length < s.to_seq) return { seq: log.length + 1, reason: "missing_after_anchor" };', "if (log.length < s.to_seq) return null;"],
	["accept segment holes", "if (s.from_seq !== next ||", "if (false &&"],
	["leave the hash out of the chain link", "unsigned = { ...body, seq: last ? last.seq + 1 : 1, prev_hash: last ? last.hash : GENESIS }", "unsigned = { ...body, seq: last ? last.seq + 1 : 1, prev_hash: GENESIS }"],
	["hash without the previous hash", "return sha256(`${prev_hash}\\n${canonical(rest)}`);", "return sha256(canonical(rest));"],
	["keep key order as given", "const keys = Object.keys(v as object).sort();", "const keys = Object.keys(v as object);"],
	["allow fractional numbers", "if (!Number.isSafeInteger(v)) throw", "if (false) throw"],
	["restore nothing", "for (const s of segs) for (const e of s.events) if (e.seq === out.length + 1) out.push({ ...e });", ""],
	["purge held transcripts", 'return ageDays >= retentionDays && !held ? "purge" : "keep";', 'return ageDays >= retentionDays ? "purge" : "keep";'],
	["delete before retention", "return ageDays >= retentionDays && !held;", "return !held;"],
];

let survived = 0;
for (const [name, from, to] of MUTATIONS) {
	if (!source.includes(from)) {
		console.log(`MISSING  ${name}: the text to mutate is not in chain.ts`);
		survived++;
		continue;
	}
	const dir = mkdtempSync(join(tmpdir(), "audit-mut-"));
	try {
		cpSync(join(root, "spec/audit"), join(dir, "spec/audit"), { recursive: true });
		cpSync(join(root, "spec/policy"), join(dir, "spec/policy"), { recursive: true });
		writeFileSync(join(dir, "spec/audit/chain.ts"), source.replace(from, to));
		const run = spawnSync(process.execPath, [join(dir, "spec/audit/check.ts")], { encoding: "utf8" });
		const caught = run.status !== 0;
		if (!caught) survived++;
		console.log(`${caught ? "ok      " : "SURVIVED"} ${name}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
console.log(survived ? `${survived} of ${MUTATIONS.length} mutations survived` : `all ${MUTATIONS.length} mutations caught`);
process.exit(survived ? 1 : 0);
