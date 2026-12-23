// Every check a pull request gets in ci.yml and pr-body.yml that needs neither a database, a container nor a browser, on your machine:
//   pnpm check              run them, a few at a time, and print each result
//   pnpm check links roles  only the commands that contain one of these words
//   node tools/check.ts --self-test
// It reads the commands from the workflows, so a check added there runs here too.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// The one-line commands under `run:` that start a script of this repository, against the whole tree: what follows only on
// a pull request, in an expression or as --pr, compares it with its base. A job with a service needs its database.
export function commands(workflow: string): string[] {
	const jobs = workflow.slice(workflow.indexOf("\njobs:")).split(/\n(?= {2}[\w-]+:\n)/).slice(1);
	const runs = jobs.filter((j) => !/^ {4}services:/m.test(j)).flatMap((j) => [...j.matchAll(/^\s+(?:- )?run: (.+)$/gm)].map((m) => m[1]!));
	const whole = runs.map((r) => r.replace(/ \$\{\{[^}]*'--pr'[^}]*\}\}$/, ""));
	return [...new Set(whole.filter((r) => /^(node|tools\/\S+\.sh|pnpm exec tsc)\b/.test(r) && !r.includes("${{") && !r.includes("--pr")))];
}

const run = (command: string) =>
	new Promise<{ command: string; code: number | null; out: string; ms: number }>((done) => {
		const start = Date.now();
		const p = spawn("bash", ["-c", command], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => (out += d));
		p.on("close", (code) => done({ command, code, out, ms: Date.now() - start }));
	});

const checks = ["ci.yml", "pr-body.yml"].flatMap((f) => commands(readFileSync(`${ROOT}/.github/workflows/${f}`, "utf8")));
const args = process.argv.slice(2);
if (args.includes("--self-test")) {
	const planted = "\njobs:\n  a:\n    steps:\n      - run: node a.ts\n      - name: b\n        run: node b.ts\n      - run: node c.ts --pr\n      - run: node d.ts ${{ x == 'y' && '--pr' || '' }}\n      - run: node f.ts ${{ x }}\n      - run: pnpm test\n  e:\n    services:\n      db: 1\n    steps:\n      - run: node e.ts\n";
	const got = commands(planted).join();
	if (got !== "node a.ts,node b.ts,node d.ts") throw new Error(`self-test: read ${got}`);
	if (checks.length < 20) throw new Error(`self-test: the workflows give only ${checks.length} commands`);
	console.log(`ok: ${checks.length} commands`);
} else {
	const queue = checks.filter((c) => !args.length || args.some((a) => c.includes(a)));
	if (!queue.length) throw new Error(`no check contains ${args.join(" or ")}`);
	const failed: string[] = [];
	const worker = async () => {
		for (let c = queue.shift(); c; c = queue.shift()) {
			const r = await run(c);
			console.log(`${r.code === 0 ? "ok  " : "FAIL"} ${(r.ms / 1000).toFixed(1).padStart(5)} s  ${c}`);
			if (r.code !== 0) failed.push(`\n--- ${c}\n${r.out.trim()}`);
		}
	};
	await Promise.all(Array.from({ length: Math.max(2, Math.min(4, availableParallelism())) }, worker));
	if (failed.length) {
		console.error(failed.join("\n"));
		process.exit(1);
	}
}
