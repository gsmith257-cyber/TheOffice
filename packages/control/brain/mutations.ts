// The brain cycles' and the runner main's plants: each breaks one rule in place and must fail a named test. Run it from a
// `git archive` snapshot with node_modules installed, never in a worktree a test run reads, with DATABASE_URL set:
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/brain/mutations.ts [name...]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { caught, failure, judged } from "../../core/mutants.ts";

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
	{ name: "the runner claims a task a run already took", file: "packages/runner/main.ts", from: 'if ((await lock.query("select from agent_run where task = $1", [req.task])).rowCount) return null;', to: "", test: "packages/runner/main.db.test.ts" },
];

const only = process.argv.slice(2);
const lines: string[] = [];
for (const p of PLANTS.filter((x) => !only.length || only.includes(x.name))) {
	const text = readFileSync(p.file, "utf8");
	const n = text.split(p.from).length - 1;
	if (n !== 1) {
		lines.push(`BROKEN ${p.name}: its target occurs ${n} times in ${p.file}`);
		continue;
	}
	writeFileSync(p.file, text.replace(p.from, () => p.to));
	try {
		const f = await judged(async () => {
			try {
				execFileSync(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", join(process.cwd(), p.test)], { encoding: "utf8", stdio: "pipe", timeout: 600_000, maxBuffer: 64 << 20, env: { ...process.env, NODE_TEST_CONTEXT: "" } });
				return null;
			} catch (e) {
				return failure(e);
			}
		});
		// RED_DIR keeps each plant's red log, to read.
		if (f && process.env.RED_DIR) writeFileSync(join(process.env.RED_DIR, `${p.name.replaceAll(/[^a-z0-9]+/gi, "-")}.log`), f.output);
		lines.push(f ? caught(p.name, f) : `FAIL ${p.name}: no test failed`);
	} finally {
		writeFileSync(p.file, text);
	}
}
for (const l of lines) console.log(l);
process.exit(lines.some((l) => l.startsWith("FAIL") || l.startsWith("BROKEN")) ? 1 : 0);
