// Gate G-01: a new database migration takes the next free number, so two pull requests never apply in a different order
// on different databases. packages/db/migrate.ts refuses a change to a migration a database already ran.
//   node tools/check-migrations.ts              check the numbers in packages/db/migrations
//   node tools/check-migrations.ts --pr         also that each file added since BASE_SHA comes after every one there
//   node tools/check-migrations.ts --self-test  plant defects and fail unless each is caught
// Without HEAD_SHA, --pr compares BASE_SHA to the working tree, untracked files included.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const DIR = "packages/db/migrations/";
const number = (file: string) => /^(\d{4})_[a-z0-9_]+\.sql$/.exec(file)?.[1];

export function check(files: readonly string[]): string[] {
	const seen = new Map<string, string>();
	return files.flatMap((f) => {
		const n = number(f);
		if (!n) return [`migration ${f} must be named with four digits and lower-case words, such as 0066_name.sql`];
		const other = seen.get(n);
		seen.set(n, f);
		return other ? [`migrations ${other} and ${f} share the number ${n}`] : [];
	});
}

export function checkAdded(added: readonly string[], base: readonly string[]): string[] {
	const last = Math.max(0, ...base.map((f) => Number(number(f) ?? 0)));
	return added.filter((f) => Number(number(f) ?? Infinity) <= last).map((f) => `migration ${f} must come after ${String(last).padStart(4, "0")}, the highest on the base branch: rename it to the next free number`);
}

function sinceBase(): { added: string[]; base: string[] } {
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean).map((f) => f.slice(DIR.length));
	const { BASE_SHA: base, HEAD_SHA: head } = process.env;
	if (!base) throw new Error("BASE_SHA is not set");
	return {
		added: [...git("diff", "--name-only", "--no-renames", "--diff-filter=A", ...(head ? [`${base}...${head}`] : [base]), "--", DIR), ...(head ? [] : git("ls-files", "--others", "--exclude-standard", "--", DIR))],
		base: git("ls-tree", "-r", "--name-only", base, "--", DIR),
	};
}

function selfTest(): string[] {
	const failures: string[] = [];
	const expect = (name: string, got: string[], want: RegExp | null) => {
		if (want ? !got.some((g) => want.test(g)) : got.length) failures.push(`self-test: ${name}: got ${JSON.stringify(got)}`);
	};
	const base = ["0001_schema.sql", "0003_ledger.sql"];
	expect("numbered files pass", check(base), null);
	expect("a file with no number fails", check([...base, "ledger.sql"]), /must be named/);
	expect("two files with one number fail", check([...base, "0003_other.sql"]), /share the number 0003/);
	expect("the next number passes", checkAdded(["0004_new.sql"], base), null);
	expect("a number already taken fails", checkAdded(["0003_new.sql"], base), /must come after 0003/);
	expect("a gap below the highest number fails", checkAdded(["0002_new.sql"], base), /must come after 0003/);
	return failures;
}

const mode = process.argv[2];
let failures: string[];
if (mode === "--self-test") failures = selfTest();
else if (mode && mode !== "--pr") failures = [`unknown flag ${mode}`];
else {
	failures = check(readdirSync(join(root, DIR)));
	if (mode === "--pr") {
		try {
			const { added, base } = sinceBase();
			failures.push(...checkAdded(added, base));
		} catch (e) {
			failures.push((e as Error).message);
		}
	}
}
for (const f of failures) console.log(`FAIL ${f}`);
if (!failures.length) console.log(mode === "--self-test" ? "ok: check-migrations self-test caught every planted defect" : "ok: every migration has its own number, and a new one comes last");
process.exit(failures.length ? 1 : 0);
