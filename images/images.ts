// The control plane's images (build plan PR-18a, lane D2, L91): which files the office image holds, and the checks that
// every image definition and every built image must pass.
//   node images/images.ts list                      the office image's files: the import graph of MAINS and the data READS
//                                                   names, and the tests, fakes or rehearsal code in it, which a main imports
//   node images/images.ts copy <dir>                copies those files, with each package's package.json and node_modules,
//                                                   into <dir>; the office image's build stage runs it
//   node images/images.ts lint                      checks every *.Dockerfile in images/
//   node images/images.ts inspect <image> [--ca <pem file>] [--proxy <url>]
//                                                   checks a built image: not root, no proxy or CA setting in its config or
//                                                   history, the commit in its revision label, and none of <pem file>'s
//                                                   certificates in its files
//   node images/images.ts starts <image>            starts each main of the office image with no env, and passes when each
//                                                   refuses with its own message, which proves its imports resolve
//   node images/images.ts --self-test               plants defects in each check and fails unless every one is caught
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Each app the office image runs, with its main, its arguments, and the refusal it prints when it starts with no env.
export const MAINS = {
	control: { main: "packages/control/loop/main.ts", args: [], refusal: /^control: OFFICE_ENV is unset$/m },
	executor: { main: "packages/executor/main.ts", args: [], refusal: /^OFFICE_ENV must be one of development, production$/m },
	console: { main: "packages/console/main.ts", args: [], refusal: /^console: unset: PORT, CONSOLE_HOST, CONTROL_INTERNAL, CONSOLE_KEY, DATABASE_URL, /m },
	audit: {
		main: "packages/audit/job.ts",
		args: ["segments"],
		refusal: /^audit: unset: DATABASE_URL, AUDIT_ENTITY, AUDIT_ACCOUNT_URL, TRANSCRIPTS_ACCOUNT_URL, AZURE_CLIENT_ID, IDENTITY_ENDPOINT, IDENTITY_HEADER$/m,
	},
} as const;

// The folders a module names and reads by a computed path, which no import shows: the files of each that the image
// takes, and who reads them. A folder a module names that is in neither table fails `list`.
export const READS: readonly (readonly [dir: string, take: RegExp, why: string])[] = [
	["roles/", /\.(md|json)$/, "control/tasks/load.ts reads each role's SKILL.md under REPO/roles"],
	["task-types/", /\.(md|json)$/, "control/tasks/load.ts loads every task type under REPO/task-types"],
	["playbooks/", /\.(md|json)$/, "control/compliance/library.ts reads the launch playbooks and templates"],
	["packages/connectors/", /^[^/]+\/manifest\.json$/, "control/provisioning and core/connector/account.ts read each connector's manifest"],
	["packages/executor/infra/", /^[^/]+\.json$/, "core/connector/account.ts and executor/infra/send.ts read its manifests"],
	["packages/executor/deploy/", /^[^/]+\.json$/, "executor/deploy/deploy.ts reads containerapps.json through infra/send.ts's manifestOf"],
	["packages/console/static/", /\.(js|css)$/, "console/server.ts serves STATIC from it"],
];
// Folders a module names only as a base for other paths, or never reads in production: the image takes none of their files.
export const BASES: readonly (readonly [dir: string, why: string])[] = [
	[".", "control/tasks/load.ts's REPO, the base of roles/ and task-types/"],
	["rehearsal/checks/site/", "rehearsal/checks/run.ts's SITE, which only siteFiles reads, and no main calls it"],
];
// The rehearsal and fake files a main imports, so the image holds them. Anything else of that kind fails `list`.
export const IMPORTED_FOREIGN = ["rehearsal/checks/checks.json", "rehearsal/checks/run.ts", "rehearsal/clock.ts"];

const FOREIGN = /(\.test\.ts|\.fake\.ts|(^|\/)fixture\.ts|(^|\/)harness\.ts)$|^rehearsal\//;
// import/export ... from "x", import("x"), import "x", and new URL("x", import.meta.url).
const SPEC = /\b(?:import|export)\s[^"'`;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|(?:^|[;\n])\s*import\s*["']([^"']+)["']|new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;

export type Graph = { files: string[]; dirs: string[]; foreign: string[]; packages: string[]; unresolved: string[] };

// The workspace's packages by name, from pnpm-workspace.yaml's globs (`dir/*` or `dir`).
function workspaces(root: string): Map<string, string> {
	const names = new Map<string, string>();
	const file = join(root, "pnpm-workspace.yaml");
	if (!existsSync(file)) return names;
	for (const m of readFileSync(file, "utf8").matchAll(/^\s*-\s*["']?([^"'\s]+)["']?\s*$/gm)) {
		const glob = m[1]!;
		const dirs = glob.endsWith("/*") ? readdirSync(join(root, glob.slice(0, -2))).map((d) => posix.join(glob.slice(0, -2), d)) : [glob];
		for (const d of dirs) if (existsSync(join(root, d, "package.json"))) names.set(JSON.parse(readFileSync(join(root, d, "package.json"), "utf8")).name, d);
	}
	return names;
}

// The files reachable from `mains` (paths relative to `root`), through every relative import, every import of a
// workspace package by name, and every file a module names with new URL(..., import.meta.url). A folder named that way
// goes to `dirs`, unread. Any other bare specifier is a package, which node_modules provides.
export function graph(root: string, mains: readonly string[]): Graph {
	const named = workspaces(root);
	const files = new Set<string>();
	const dirs = new Set<string>();
	const packages = new Set<string>();
	const unresolved: string[] = [];
	const queue = [...mains];
	while (queue.length) {
		const file = queue.pop()!;
		if (files.has(file) || dirs.has(file)) continue;
		if (!existsSync(join(root, file))) {
			unresolved.push(file);
			continue;
		}
		if (statSync(join(root, file)).isDirectory()) {
			dirs.add(file === "." ? "." : `${file.replace(/\/$/, "")}/`);
			continue;
		}
		files.add(file);
		if (!file.endsWith(".ts")) continue;
		for (const m of readFileSync(join(root, file), "utf8").matchAll(SPEC)) {
			const spec = m[1] ?? m[2] ?? m[3] ?? m[4]!;
			const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
			if (spec.startsWith(".")) queue.push(posix.normalize(posix.join(posix.dirname(file), spec)));
			else if (named.has(pkg)) queue.push(posix.join(named.get(pkg)!, spec.slice(pkg.length)));
			else if (!spec.startsWith("node:")) packages.add(pkg);
		}
	}
	const sorted = [...files].sort();
	return { files: sorted, dirs: [...dirs].sort(), foreign: sorted.filter((f) => FOREIGN.test(f)), packages: [...packages].sort(), unresolved };
}

// What is wrong with a graph for the image: an unresolved import, a folder in neither READS nor BASES, and a test, fake
// or rehearsal file that IMPORTED_FOREIGN does not list.
export function problemsOf(g: Graph): string[] {
	const known = new Set([...READS.map(([d]) => d), ...BASES.map(([d]) => d)]);
	return [
		...g.unresolved.map((u) => `unresolved: ${u}`),
		...g.dirs.filter((d) => !known.has(d)).map((d) => `a module reads the folder ${d}, which neither READS nor BASES lists`),
		...g.foreign.filter((f) => !IMPORTED_FOREIGN.includes(f)).map((f) => `a main imports ${f}, which IMPORTED_FOREIGN does not list`),
	];
}

// The files of READS's folders that the image takes, never a test, a fake or rehearsal code.
function readFiles(root: string): string[] {
	return READS.flatMap(([dir, take]) =>
		(readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }) as string[])
			.map((f) => f.split("\\").join("/"))
			.filter((f) => take.test(f) && !f.split("/").includes("node_modules") && statSync(join(root, dir, f)).isFile())
			.map((f) => posix.join(dir, f))
			.filter((f) => !FOREIGN.test(f)),
	);
}

// The package directories (each holding a package.json) that own `files`, the repository root included.
function packageDirs(root: string, files: readonly string[]): string[] {
	const dirs = new Set<string>(["."]);
	for (const f of files) {
		for (let d = posix.dirname(f); d !== "."; d = posix.dirname(d)) {
			if (existsSync(join(root, d, "package.json"))) {
				dirs.add(d);
				break;
			}
		}
	}
	return [...dirs].sort();
}

// Copies the graph's files, READS's files, and each owning package's package.json and node_modules with its links kept,
// into `out`. It copies nothing while the graph has a problem.
export function copy(root: string, out: string): Graph {
	const g = graph(root, Object.values(MAINS).map((m) => m.main));
	const problems = problemsOf(g);
	if (problems.length) throw new Error(problems.join("\n"));
	const put = (rel: string) => {
		mkdirSync(dirname(join(out, rel)), { recursive: true });
		cpSync(join(root, rel), join(out, rel), { recursive: true, verbatimSymlinks: true });
	};
	for (const f of [...g.files, ...readFiles(root)]) put(f);
	for (const d of packageDirs(root, g.files)) {
		put(posix.join(d, "package.json"));
		if (existsSync(join(root, d, "node_modules"))) put(posix.join(d, "node_modules"));
	}
	return g;
}

const PROXY_OR_CA = /^(https?_proxy|no_proxy|all_proxy|ftp_proxy|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir|requests_ca_bundle|curl_ca_bundle|pip_cert)$/i;
const ROOT_USER = /^(|root|0)(:.*)?$/;
const PINNED = /^mcr\.microsoft\.com\/[a-z0-9./_-]+(:[\w.-]+)?@sha256:[0-9a-f]{64}$/;
const REVISION = "org.opencontainers.image.revision";

// The package managers whose install takes a name from a live repository, and the form that names an exact version.
const INSTALLS = [
	["tdnf", /^[\w.+-]+?-\d[\w.+~^]*-[\w.+~^]+$/, "name-version-release"],
	["apt-get", /^[\w.+-]+=[\w.:+~-]+$/, "name=version"],
] as const;

// What a RUN step leaves to a repository's current state: an OS package installed without its exact version, and a pip
// install without --require-hashes.
function unpinned(run: string): string[] {
	const problems: string[] = [];
	for (const command of run.split(/&&|\|\||[;|]/)) {
		const words = command.trim().split(/\s+/);
		const at = words.indexOf("install");
		if (at < 1) continue;
		const tools = words.slice(0, at).map((w) => w.split("/").pop()!);
		if (tools.some((t) => /^pip3?$/.test(t))) {
			if (!words.includes("--require-hashes")) problems.push(`pip installs without --require-hashes: ${command.trim()}`);
			continue;
		}
		const manager = INSTALLS.find(([tool]) => tools.includes(tool));
		if (!manager) continue;
		for (const name of words.slice(at + 1).filter((w) => !w.startsWith("-")))
			if (!manager[1].test(name)) problems.push(`${manager[0]} installs ${name} without its exact version (${manager[2]})`);
	}
	return problems;
}

// A Dockerfile's problems: every FROM an mcr.microsoft.com image pinned by digest (or an earlier stage), every OS package
// installed at its exact version and every pip install by hash, the final stage run as a user other than root and
// labelled with its revision, no proxy or CA variable set by ENV or ARG, and no certificate copied in. Build secrets
// reach a step only through RUN --mount=type=secret.
export function lint(text: string): string[] {
	const lines = text.replace(/\\\n/g, " ").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
	const problems: string[] = [];
	const stages: string[] = [];
	let user = "";
	let labelled = false;
	for (const l of lines) {
		const [op = "", ...rest] = l.split(/\s+/);
		const args = rest.filter((a) => !a.startsWith("--platform"));
		switch (op.toUpperCase()) {
			case "FROM":
				if (!stages.includes(args[0] ?? "") && !PINNED.test(args[0] ?? "")) problems.push(`FROM ${args[0]} is not an mcr.microsoft.com image pinned by digest`);
				if (args[1]?.toUpperCase() === "AS") stages.push(args[2] ?? "");
				user = "";
				labelled = false;
				break;
			case "USER":
				user = args[0] ?? "";
				break;
			case "RUN":
				problems.push(...unpinned(rest.join(" ")));
				break;
			case "LABEL":
				if (l.includes(`${REVISION}=`)) labelled = true;
				break;
			case "ENV":
			case "ARG":
				for (const a of args) if (PROXY_OR_CA.test(a.split("=")[0]!)) problems.push(`${op} sets ${a.split("=")[0]}, a proxy or CA setting`);
				break;
			case "COPY":
			case "ADD":
				if (/\.(crt|pem)\b|ca-bundle|ca-certificates/i.test(l)) problems.push(`${op} copies a certificate: ${l}`);
				break;
		}
	}
	if (ROOT_USER.test(user)) problems.push(`the final stage runs as root (USER ${user || "unset"})`);
	if (!labelled) problems.push(`the final stage has no ${REVISION} label`);
	return problems;
}

// The exact versions an install step names, as tdnf's name-version-release or apt-get's name=version, with where each is.
const PIN = /(?<=\binstall\b[^\n]*?\s)(?:([\w.+-]+?)-\d[\w.+~^]*-[\w.+~^]+|([\w.+-]+)=[\w.:+~-]+)(?=\s|$)/g;
export function pinsIn(text: string): { at: number; word: string; name: string }[] {
	return [...text.matchAll(PIN)].map((m) => ({ at: m.index, word: m[0], name: (m[1] ?? m[2])! }));
}

type Inspected = { Config: { User?: string; Env?: string[] | null; Labels?: Record<string, string> | null } };

// A built image's problems, from `docker inspect`'s object and `docker history --no-trunc`'s commands.
export function judge(image: Inspected, history: readonly string[], proxy = ""): string[] {
	const problems: string[] = [];
	const user = image.Config.User ?? "";
	if (ROOT_USER.test(user)) problems.push(`runs as root (User ${JSON.stringify(user)})`);
	for (const e of image.Config.Env ?? []) if (PROXY_OR_CA.test(e.split("=")[0]!)) problems.push(`its env sets ${e.split("=")[0]}`);
	if (!/^[0-9a-f]{40}$/.test(image.Config.Labels?.[REVISION] ?? "")) problems.push(`its ${REVISION} label is not a 40-character commit`);
	for (const h of history) {
		if (/\b(https?_proxy|no_proxy|all_proxy|node_extra_ca_certs|ssl_cert_file)=/i.test(h)) problems.push(`its history sets a proxy or CA variable: ${h.slice(0, 120)}`);
		if (proxy && h.includes(proxy)) problems.push(`its history holds the proxy ${proxy}`);
	}
	return problems;
}

// Two base64 lines from the body of each certificate in a PEM file, which identify it in any file that holds it.
export function markers(pem: string): string[] {
	return [...pem.matchAll(/-----BEGIN CERTIFICATE-----\n([^\n]+)\n([^\n]+)\n([^\n]+)\n/g)].map((m) => `${m[2]}\n${m[3]}`);
}

function docker(args: string[]) {
	return spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

// The certificates of `pem` that the image's files hold, read from `docker export`.
function certificatesIn(image: string, pem: string): string[] {
	const id = docker(["create", image]).stdout.trim();
	const dir = mkdtempSync(join(tmpdir(), "image-export-"));
	try {
		const tar = join(dir, "fs.tar");
		if (docker(["export", "-o", tar, id]).status !== 0) throw new Error(`docker export ${image} failed`);
		const text = readFileSync(tar, "latin1");
		return markers(pem).filter((m) => text.includes(m));
	} finally {
		docker(["rm", id]);
		rmSync(dir, { recursive: true, force: true });
	}
}

function inspect(image: string, ca: string | undefined, proxy: string | undefined): string[] {
	const i = docker(["inspect", image]);
	if (i.status !== 0) return [`docker inspect ${image}: ${i.stderr.trim()}`];
	const h = docker(["history", "--no-trunc", "--format", "{{.CreatedBy}}", image]);
	const problems = judge((JSON.parse(i.stdout) as Inspected[])[0]!, h.stdout.split("\n"), proxy ?? "");
	if (ca) for (const m of certificatesIn(image, readFileSync(ca, "utf8"))) problems.push(`its files hold a certificate of ${ca}: ${m.slice(0, 32)}...`);
	return problems;
}

// Each main, started in `image` with no env and no network: it must refuse with its own message, never a module error.
function starts(image: string): string[] {
	const problems: string[] = [];
	for (const [app, m] of Object.entries(MAINS)) {
		const r = docker(["run", "--rm", "--network", "none", image, "node", m.main, ...m.args]);
		const out = `${r.stdout}${r.stderr}`;
		const ok = r.status !== 0 && m.refusal.test(out) && !/ERR_MODULE_NOT_FOUND|Cannot find (module|package)/.test(out);
		console.log(`${ok ? "refused as expected" : "FAILED"}: ${app}: node ${[m.main, ...m.args].join(" ")} exited ${r.status}: ${out.trim().split("\n").slice(0, 3).join(" | ")}`);
		if (!ok) problems.push(`${app} did not refuse with its own message`);
	}
	return problems;
}

function selfTest(): string[] {
	const digest = "a".repeat(64);
	const good = [
		`FROM mcr.microsoft.com/azurelinux/base/core:3.0@sha256:${digest} AS build`,
		"RUN --mount=type=secret,id=ca \\\n  curl --cacert /run/secrets/ca -o /x https://example.com/x",
		`FROM mcr.microsoft.com/azurelinux/base/core:3.0@sha256:${digest}`,
		"COPY --from=build /x /x",
		"RUN tdnf install -y git-2.45.4-4.azl3 && tdnf clean all",
		"ARG REVISION",
		`LABEL ${REVISION}=$REVISION`,
		"USER 65532:65532",
	].join("\n");
	const failures: string[] = [];
	if (lint(good).length) failures.push(`a good Dockerfile fails lint: ${lint(good).join("; ")}`);
	const plants: [string, string][] = [
		["a FROM pinned by tag only", good.replace(`:3.0@sha256:${digest}\nCOPY`, ":3.0\nCOPY")],
		["a FROM outside mcr.microsoft.com", good.replace(`mcr.microsoft.com/azurelinux/base/core:3.0@sha256:${digest} AS`, `docker.io/library/node:22@sha256:${digest} AS`)],
		["the image runs as root", good.replace("USER 65532:65532", "USER root")],
		["the image runs as uid 0", good.replace("USER 65532:65532", "USER 0:0")],
		["no USER in the final stage", good.replace("USER 65532:65532", "")],
		["the proxy left in an ENV", `${good}\nENV HTTPS_PROXY=http://127.0.0.1:3128`],
		["the proxy declared as an ARG, so history keeps it", good.replace("ARG REVISION", "ARG REVISION\nARG https_proxy")],
		["the CA left in an ENV", `${good}\nENV NODE_EXTRA_CA_CERTS=/ca.crt`],
		["the CA copied into the image", `${good}\nCOPY ca-bundle.crt /etc/pki/ca-trust/source/anchors/`],
		["no revision label", good.replace(`LABEL ${REVISION}=$REVISION`, "")],
		["an OS package installed without its exact version", good.replace("git-2.45.4-4.azl3", "git")],
		["a Debian package installed without its exact version", `${good}\nRUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*`],
		["a pip install without --require-hashes", `${good}\nRUN /venv/bin/pip install --no-cache-dir -r requirements.txt`],
	];
	for (const [name, text] of plants) if (!lint(text).length) failures.push(`lint missed: ${name}`);
	const pinnedToo = `${good}\nRUN apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u2\nRUN python -m pip install --require-hashes -r requirements.txt`;
	if (lint(pinnedToo).length) failures.push(`a pinned apt-get or hashed pip install fails lint: ${lint(pinnedToo).join("; ")}`);
	// Each exact version a real definition pins, taken off in turn: lint must fail every such copy.
	for (const f of readdirSync(join(ROOT, "images")).filter((f) => f.endsWith(".Dockerfile"))) {
		const text = readFileSync(join(ROOT, "images", f), "utf8");
		console.log(`images/${f}: ${pinsIn(text).length} pinned packages, each planted unpinned`);
		for (const p of pinsIn(text)) {
			const planted = text.slice(0, p.at) + p.name + text.slice(p.at + p.word.length);
			if (!lint(planted).some((x) => x.includes(`installs ${p.name} without`))) failures.push(`lint missed: images/${f} installs ${p.name} unpinned`);
		}
	}
	const built: Inspected = { Config: { User: "65532:65532", Env: ["PATH=/usr/bin"], Labels: { [REVISION]: "c".repeat(40) } } };
	if (judge(built, ["RUN /bin/sh -c install"], "http://127.0.0.1:3128").length) failures.push("a good image fails judge");
	const images: [string, Inspected, string[]][] = [
		["an image with no user", { Config: { ...built.Config, User: "" } }, []],
		["an image run as root", { Config: { ...built.Config, User: "root" } }, []],
		["an image with the proxy in its env", { Config: { ...built.Config, Env: ["HTTPS_PROXY=http://127.0.0.1:3128"] } }, []],
		["an image with the CA in its env", { Config: { ...built.Config, Env: ["NODE_EXTRA_CA_CERTS=/ca.crt"] } }, []],
		["an image with no revision", { Config: { ...built.Config, Labels: {} } }, []],
		["an image whose history sets the proxy", built, ["RUN |1 https_proxy=http://127.0.0.1:3128 /bin/sh -c install"]],
		["an image whose history holds the proxy", built, ["RUN /bin/sh -c curl -x http://127.0.0.1:3128 x"]],
	];
	for (const [name, image, history] of images) if (!judge(image, history, "http://127.0.0.1:3128").length) failures.push(`judge missed: ${name}`);
	const pem = `-----BEGIN CERTIFICATE-----\nMIIA\n${"B".repeat(64)}\n${"C".repeat(64)}\nD==\n-----END CERTIFICATE-----\n`;
	if (markers(pem)[0] !== `${"B".repeat(64)}\n${"C".repeat(64)}`) failures.push("markers did not read the certificate's body");
	const dir = mkdtempSync(join(tmpdir(), "image-graph-"));
	try {
		const write = (rel: string, text: string) => (mkdirSync(dirname(join(dir, rel)), { recursive: true }), writeFileSync(join(dir, rel), text));
		write("pnpm-workspace.yaml", "packages:\n  - w\n");
		write("w/package.json", '{ "name": "@x/w" }');
		write("w/y.ts", "export const y = 1;\n");
		write("a/main.ts", 'import pg from "pg";\nimport { b } from "./b.ts";\nimport { y } from "@x/w/y.ts";\nconst c = await import("../c/c.ts");\nconst d = new URL("../d.json", import.meta.url);\nconst e = new URL("../e/", import.meta.url);\n');
		write("a/b.ts", 'export type { T } from "./t.ts";\nimport "node:fs";\nexport const b = 1;\n');
		write("a/t.ts", "export type T = 1;\n");
		write("c/c.ts", 'import { f } from "../rehearsal/f.fake.ts";\n');
		write("rehearsal/f.fake.ts", "export const f = 1;\n");
		write("d.json", "{}");
		write("e/data.json", "{}");
		write("a/unused.test.ts", "");
		const g = graph(dir, ["a/main.ts"]);
		const want = ["a/b.ts", "a/main.ts", "a/t.ts", "c/c.ts", "d.json", "rehearsal/f.fake.ts", "w/y.ts"];
		if (JSON.stringify(g.files) !== JSON.stringify(want)) failures.push(`graph read ${JSON.stringify(g.files)}, not ${JSON.stringify(want)}`);
		if (JSON.stringify(g.dirs) !== '["e/"]') failures.push(`graph read the folders ${JSON.stringify(g.dirs)}, not ["e/"]`);
		if (JSON.stringify(g.foreign) !== '["rehearsal/f.fake.ts"]' || JSON.stringify(g.packages) !== '["pg"]') failures.push("graph missed the foreign file or the package");
		const p = problemsOf(g);
		if (!p.some((x) => x.includes("e/")) || !p.some((x) => x.includes("f.fake.ts"))) failures.push("problemsOf missed an unlisted folder or an imported fake");
		write("a/b.ts", 'import { gone } from "./gone.ts";\n');
		if (JSON.stringify(graph(dir, ["a/main.ts"]).unresolved) !== '["a/gone.ts"]') failures.push("graph missed a missing import");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return failures;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [cmd, ...rest] = process.argv.slice(2);
	const flag = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
	let problems: string[];
	if (cmd === "--self-test") {
		problems = selfTest();
		if (!problems.length) console.log("self-test ok: every planted defect is caught");
	} else if (cmd === "list") {
		const g = graph(ROOT, Object.values(MAINS).map((m) => m.main));
		const data = readFiles(ROOT);
		console.log([...g.files, ...data].join("\n"));
		console.log(`${g.files.length} imported files and ${data.length} data files; packages: ${g.packages.join(", ")}; folders: ${g.dirs.join(", ")}; tests, fakes and rehearsal code a main imports: ${g.foreign.join(", ") || "none"}`);
		problems = problemsOf(g);
	} else if (cmd === "copy" && rest[0]) {
		const g = copy(ROOT, rest[0]);
		console.log(`copied ${g.files.length} imported files, READS's data files and their packages to ${rest[0]}`);
		problems = [];
	} else if (cmd === "lint") {
		const files = readdirSync(join(ROOT, "images")).filter((f) => f.endsWith(".Dockerfile"));
		problems = files.flatMap((f) => lint(readFileSync(join(ROOT, "images", f), "utf8")).map((p) => `images/${f}: ${p}`));
		if (!problems.length) console.log(`lint ok: ${files.join(", ")}`);
	} else if (cmd === "inspect" && rest[0]) {
		problems = inspect(rest[0], flag("--ca"), flag("--proxy"));
		if (!problems.length) console.log(`inspect ok: ${rest[0]}`);
	} else if (cmd === "starts" && rest[0]) {
		problems = starts(rest[0]);
	} else {
		problems = ["usage: node images/images.ts list | copy <dir> | lint | inspect <image> [--ca <pem>] [--proxy <url>] | starts <image> | --self-test"];
	}
	for (const p of problems) console.error(p);
	process.exit(problems.length ? 1 : 0);
}
