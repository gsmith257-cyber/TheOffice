// G-44's lint: the console and its read-only API read metrics only through the registry (registry.ts). Console code
// may not name the stored readings, the metric table, or the records a metric is computed from; tests, fixtures and
// the harness that seed those records are not console code.
//   node packages/core/metrics/lint.ts               lint packages/console
//   node packages/core/metrics/lint.ts --self-test   plant each defect and fail unless it is caught
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const RULES: [RegExp, string][] = [
	[/\bmetric_reading\b/, "names metric_reading"],
	[/\b(from|join)\s+metric\b(?!_)/i, "reads the metric table"],
	[/\bprocessor_event\b/, "reads processor_event, a metric source"],
	[/\b(from|join)\s+(posting|journal_entry)\b/i, "reads the ledger, a metric source"],
];
const NOT_CONSOLE = /(\.test\.ts|fixture\.ts|harness\.ts|fake-[a-z-]+\.ts|perf\.ts|\.live\.ts)$|(^|\/)live\//;

export function lintMetricReads(files: readonly { path: string; text: string }[]): string[] {
	const out: string[] = [];
	for (const f of files) {
		if (NOT_CONSOLE.test(f.path)) continue;
		f.text.split("\n").forEach((line, i) => {
			for (const [re, what] of RULES) if (re.test(line)) out.push(`${f.path}:${i + 1}: ${what}; read metrics through packages/core/metrics (G-44)`);
		});
	}
	return out;
}

const repo = fileURLToPath(new URL("../../../", import.meta.url));
export function consoleFiles(root = join(repo, "packages/console")): { path: string; text: string }[] {
	return readdirSync(root, { recursive: true, encoding: "utf8" })
		.filter((p) => p.endsWith(".ts") && !p.includes("node_modules"))
		.map((p) => ({ path: relative(repo, join(root, p)), text: readFileSync(join(root, p), "utf8") }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--self-test")) {
		const plants = ["select value from metric_reading", "select name from metric where x", "join processor_event e on", "from posting p join x", "select * from journal_entry"];
		const missed = plants.filter((t) => lintMetricReads([{ path: "packages/console/read.ts", text: t }]).length === 0);
		const spared = lintMetricReads([{ path: "packages/console/board/board.db.test.ts", text: plants[0]! }, { path: "packages/console/read.ts", text: "select metric from key_result" }]);
		if (missed.length || spared.length) {
			console.error(`self-test failed: missed ${JSON.stringify(missed)}, flagged ${JSON.stringify(spared)}`);
			process.exit(1);
		}
		console.log(`ok: ${plants.length} planted reads caught`);
	} else {
		const problems = lintMetricReads(consoleFiles());
		console.log(problems.length ? problems.join("\n") : "ok: console reads metrics only through the registry");
		process.exit(problems.length ? 1 : 0);
	}
}
