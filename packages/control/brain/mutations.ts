// The brain cycles' and the runner main's plants: each breaks one rule in place and must fail a named test. Run it from a
// `git archive` snapshot with node_modules installed, never in a worktree a test run reads, with DATABASE_URL set:
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/brain/mutations.ts [name...]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { caught, type Failure, failsSuite, failure, judged } from "../../core/mutants.ts";

type Plant = { name: string; file: string; from: string; to: string; test: string };
const CYCLES = "packages/control/brain/cycles.ts";
const CYCLES_TEST = "packages/control/brain/cycles.db.test.ts";
const PLANTS: readonly Plant[] = [
	{ name: "sample the oldest claims, not the most retrieved", file: CYCLES, from: "group by claim order by sum(retrievals) desc, claim", to: "group by claim order by claim", test: CYCLES_TEST },
	{ name: "bundle without the latest commit", file: CYCLES, from: "x.name.endsWith(`-${b.commit}.bundle`)", to: "x.name.startsWith(prefixOf(cfg.entity))", test: CYCLES_TEST },
	{ name: "skip recording the rebuild stats", file: CYCLES, from: "\t\tawait cfg.pool.query(\n\t\t\t`insert into brain_rebuild", to: "\t\tif (scopes.length < 0) await cfg.pool.query(\n\t\t\t`insert into brain_rebuild", test: CYCLES_TEST },
	{ name: "read Date.now() instead of the clock", file: CYCLES, from: "[cfg.entity, dayOf(at), REVERIFY_DAYS]", to: "[cfg.entity, dayOf(new Date(Date.now()).toISOString() as Instant), REVERIFY_DAYS]", test: CYCLES_TEST },
	{ name: "count a historical read as a retrieval", file: "packages/control/brain/brain.ts", from: 'if (c.mode !== "historical") await retrieved([claim.id], c.at);', to: "await retrieved([claim.id], c.at);", test: CYCLES_TEST },
	{ name: "the runner leaves its child running at stop", file: "packages/runner/main.ts", from: "\t\t\tawait inFlight.catch(() => []);\n", to: "", test: "packages/runner/main.db.test.ts" },
	{ name: "the runner takes an answer control did not sign", file: "packages/runner/main.ts", from: "if (mac.length !== want.length || !timingSafeEqual(mac, want)) return", to: "if (mac.length < 0) return", test: "packages/runner/main.db.test.ts" },
	{ name: "the runner starts a round for every tick a clock jump fires", file: "packages/runner/main.ts", from: "\t\tif (t - last < pollMs) return;\n", to: "", test: "packages/runner/main.db.test.ts" },
	{ name: "PR-17: the runner reads its plan usage from the signed policy version", file: "packages/runner/main.ts", from: "{ ...OPERATING.plan_usage, p0_reserved_bps: OPERATING.p0_reserved_bps }", to: "{ ...(await pool.query(\"select document from policy_version where entity = $1 order by version desc limit 1\", [env.ENTITY])).rows[0]?.document.plan_usage, p0_reserved_bps: undefined as unknown as number }", test: "packages/runner/main.db.test.ts" },
	{ name: "the runner claims a task a run already took", file: "packages/runner/main.ts", from: 'if ((await lock.query("select from agent_run where task = $1", [req.task])).rowCount) return null;', to: "", test: "packages/runner/main.db.test.ts" },
];

// A child `node --test` that inherits NODE_TEST_CONTEXT reports to a parent runner that is not there, runs nothing and
// exits 0, so the child's environment drops it.
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const tests = (file: string): Failure | null => {
	try {
		execFileSync(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", join(process.cwd(), file)], { encoding: "utf8", stdio: "pipe", timeout: 600_000, maxBuffer: 64 << 20, env });
		return null;
	} catch (e) {
		return failure(e);
	}
};

const only = process.argv.slice(2);
const chosen = PLANTS.filter((x) => !only.length || only.includes(x.name));
const lines: string[] = [];
// The unmutated baseline: each suite must pass as it stands, or a red run below proves nothing.
for (const file of new Set(chosen.map((p) => p.test))) {
	const started = performance.now();
	const f = await judged(async () => tests(file));
	if (f) {
		console.log(`BROKEN baseline ${file}: fails unmutated, ${f.text}; it ends: ${f.output.slice(-1500)}`);
		process.exit(1);
	}
	console.log(`ok   baseline ${file}: passes unmutated in ${((performance.now() - started) / 1000).toFixed(1)} s`);
}
for (const p of chosen) {
	const text = readFileSync(p.file, "utf8");
	const n = text.split(p.from).length - 1;
	if (n !== 1) {
		lines.push(`BROKEN ${p.name}: its target occurs ${n} times in ${p.file}`);
		continue;
	}
	writeFileSync(p.file, text.replace(p.from, () => p.to));
	try {
		const f = await judged(async () => tests(p.test));
		// RED_DIR keeps each plant's red log, to read.
		if (f && process.env.RED_DIR) writeFileSync(join(process.env.RED_DIR, `${p.name.replaceAll(/[^a-z0-9]+/gi, "-")}.log`), f.output);
		lines.push(f ? caught(p.name, f) : `FAIL ${p.name}: no test failed`);
	} finally {
		writeFileSync(p.file, text);
	}
}
for (const l of lines) console.log(l);
process.exit(lines.some(failsSuite) ? 1 : 0);
