// Fail on any dependency that is not an exact version, and on an unpinned packageManager (gate G-26).
//   node tools/lint-deps.ts              self-test, then check every workspace package.json
//   node tools/lint-deps.ts --self-test  only the self-test
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PACKAGE_MANAGER = /^pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/;

function checkManifest(file: string, m: Record<string, unknown>, isRoot: boolean): string[] {
	const out: string[] = [];
	for (const field of FIELDS) {
		const deps = m[field];
		if (deps === undefined) continue;
		if (typeof deps !== "object" || deps === null || Array.isArray(deps)) {
			out.push(`FAIL ${file}: ${field} is not an object`);
			continue;
		}
		for (const [name, spec] of Object.entries(deps))
			if (typeof spec !== "string" || !(EXACT.test(spec) || spec === "workspace:*")) out.push(`FAIL ${file}: ${field}.${name} is ${JSON.stringify(spec)}, not an exact version`);
	}
	const pm = m.packageManager;
	if (isRoot && !(typeof pm === "string" && PACKAGE_MANAGER.test(pm))) out.push(`FAIL ${file}: packageManager is ${JSON.stringify(pm)}, not pnpm@x.y.z+sha512.<hex>`);
	if (!isRoot && pm !== undefined) out.push(`FAIL ${file}: packageManager belongs only in the root package.json`);
	return out;
}

function checkWorkspace(dir: string): { failures: string[]; files: number } {
	const yaml = readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8");
	const block = yaml.match(/^packages:[ \t]*\n((?:[ \t]+.*(?:\n|$))*)/m)?.[1] ?? "";
	const failures: string[] = [];
	const files = ["package.json"];
	for (const [, pattern = ""] of block.matchAll(/^[ \t]+-[ \t]+["']?([^"'\s#]+)["']?/gm)) {
		if (/^[\w.-]+(?:\/[\w.-]+)*\/\*$/.test(pattern)) {
			const base = pattern.slice(0, -2);
			for (const d of readdirSync(join(dir, base), { withFileTypes: true }))
				if (d.isDirectory() && existsSync(join(dir, base, d.name, "package.json"))) files.push(`${base}/${d.name}/package.json`);
		} else if (/^[\w.-]+(?:\/[\w.-]+)*$/.test(pattern)) files.push(`${pattern}/package.json`);
		else failures.push(`FAIL pnpm-workspace.yaml: unsupported package pattern ${pattern}`);
	}
	for (const f of files) failures.push(...checkManifest(f, JSON.parse(readFileSync(join(dir, f), "utf8")), f === "package.json"));
	return { failures, files: files.length };
}

const PINNED = `pnpm@10.28.0+sha512.${"0".repeat(128)}`;
const badSpecs = ["^6.0.3", "~6.0.3", ">=6.0.3", "<7", "6.x", "6", "6.0", "*", "", "latest", "next", "6.0.3 || 7.0.0", "6.0.3 - 7.0.0", "v6.0.3", "workspace:^", "npm:typescript@6.0.3", "git+https://example.com/x.git", "github:owner/repo", "https://example.com/x.tgz", "file:../x", "link:../x"];
const badManagers: unknown[] = [undefined, "pnpm@10.28.0", "pnpm@latest", `pnpm@^10.28.0+sha512.${"0".repeat(128)}`, `npm@10.9.0+sha512.${"0".repeat(128)}`, `pnpm@10.28.0+sha256.${"0".repeat(64)}`];
const planted: [string, Record<string, unknown>, boolean][] = [
	...FIELDS.flatMap((field) => badSpecs.map((spec): [string, Record<string, unknown>, boolean] => [`${field} ${JSON.stringify(spec)}`, { packageManager: PINNED, [field]: { dep: spec } }, true])),
	["a numeric version", { packageManager: PINNED, dependencies: { dep: 6 } }, true],
	["dependencies as a list", { packageManager: PINNED, dependencies: ["dep"] }, true],
	...badManagers.map((pm): [string, Record<string, unknown>, boolean] => [`root packageManager ${JSON.stringify(pm)}`, pm === undefined ? {} : { packageManager: pm }, true]),
	["packageManager in a workspace package", { packageManager: PINNED }, false],
];
const good: [string, Record<string, unknown>, boolean][] = [
	["exact root", { packageManager: PINNED, devDependencies: { typescript: "6.0.3", x: "1.0.0-rc.1", y: "2.0.0+build.5" } }, true],
	["workspace link", { dependencies: { "@theoffice/core": "workspace:*" } }, false],
];

function selfTest(): string[] {
	const failures: string[] = [];
	for (const [label, m, isRoot] of planted) if (!checkManifest("planted", m, isRoot).length) failures.push(`FAIL self-test: planted ${label} passed`);
	for (const [label, m, isRoot] of good) for (const f of checkManifest("good", m, isRoot)) failures.push(`FAIL self-test: ${label} failed: ${f}`);
	const dir = mkdtempSync(join(tmpdir(), "lint-deps-self-test-"));
	try {
		mkdirSync(join(dir, "packages/a"), { recursive: true });
		mkdirSync(join(dir, "packages/b"), { recursive: true });
		writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - 'packages/**'\nonlyBuiltDependencies:\n  - esbuild\n");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: PINNED }));
		writeFileSync(join(dir, "packages/a/package.json"), JSON.stringify({ devDependencies: { typescript: "6.0.3" } }));
		writeFileSync(join(dir, "packages/b/package.json"), JSON.stringify({ dependencies: { dep: "^1.0.0" } }));
		const { failures: found, files } = checkWorkspace(dir);
		if (files !== 3 || !found.some((f) => f.includes("packages/b/package.json")) || !found.some((f) => f.includes("packages/**")) || found.length !== 2)
			failures.push(`FAIL self-test: the planted workspace gave ${files} files and ${JSON.stringify(found)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return failures;
}

const failures = selfTest();
let files = 0;
if (!process.argv.includes("--self-test") && !failures.length) {
	const result = checkWorkspace(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
	failures.push(...result.failures);
	files = result.files;
}
for (const f of failures) console.log(f);
if (!failures.length)
	console.log(files ? `ok: exact versions and a pinned packageManager in ${files} workspace package.json files` : `ok: self-test caught ${planted.length + 1} planted defects and passed ${good.length} good manifests`);
process.exit(failures.length ? 1 : 0);
