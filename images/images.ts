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
//                                                   refuses with its own message, which proves its imports resolve; the CI
//                                                   image's tools script must succeed instead
//   node images/images.ts --self-test               plants defects in each check and fails unless every one is caught
// list, copy and starts read the office image unless --kind names another: runner, brain, the brain worker's, or ci, the
// one a venture's CI jobs run in.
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

// The runner's image (images/runner.Dockerfile): the runner's main, the sandbox host's, which runs in an app of its own,
// the bridge and the library command its sessions run, and the hook its managed settings run.
export const RUNNER_MAINS = {
	runner: { main: "packages/runner/main.ts", args: [], refusal: /^main\.ts needs [A-Z_]+$/m },
	sandbox: { main: "packages/runner/sandbox/host.ts", args: [], refusal: /^sandbox: PORT is unset$/m },
	bridge: { main: "packages/control/tools/mcp.ts", args: [], refusal: /^mcp\.ts needs OFFICE_CONTROL_URL, /m },
	library: { main: "packages/runner/sandbox/library.ts", args: [], refusal: /^library: this command runs in a sandboxed session$/m },
	hook: { main: "packages/control/tools/hook.ts", args: [], refusal: /^denied: /m },
} as const;
// The brain worker's image (images/brain.Dockerfile): one Python main, which its app runs as `python /app/server.py` with
// infra/brain/main.json's flags. The worker reads flags, never env. With none it refuses, naming the two it always needs,
// after it has imported its modules, Faiss and NumPy. Only that refusal is checked, because the other flags it requires
// change as the worker gains its model loader (I36).
export const BRAIN_MAINS = {
	worker: { main: "packages/brain/server.py", command: ["python", "/app/server.py"], args: [], refusal: /^server\.py: error: the following arguments are required: --repo, --index$/m },
} as const;
// The CI image (images/ci.Dockerfile), which holds none of the company's data: the license check the CI template runs on
// every pipeline, GitLab Runner, and one shell script, run as a CI job's script is, that must succeed: it uses each other
// program and folder the template needs. Its `pnpm` is corepack's, which downloads a version on first use, so the script
// only finds it.
const LICENSE = "packages/executor/deploy/license.ts";
const CI_TOOLS = [
	"git --version",
	"node --version",
	"npm --version",
	"for t in corepack pnpm xargs mktemp hostname awk; do command -v $t; done",
	"touch /builds/x /cache/x ~/x",
	"page=$(mktemp -d)/a.html",
	"printf '<!doctype html><title>a</title><p>a' > $page",
	"IMPECCABLE_BIN=/opt/impeccable/bin/impeccable /opt/skills/impeccable/scripts/impeccable detect --json $page > found.json || test $? -eq 2",
	"node -p 'Array.isArray(JSON.parse(fs.readFileSync(\"found.json\", \"utf8\"))) && \"tools: every one runs\"'",
].join("\n");
export const CI_MAINS = {
	license: { main: LICENSE, command: ["node", `/opt/office/${LICENSE}`], args: [], refusal: /^license: names no licenses\.json$/m },
	runner: { main: LICENSE, command: ["gitlab-runner", "run-single", "--url", "https://gitlab.invalid", "--executor", "shell"], args: [], refusal: /FATAL: Missing Token/ },
	tools: { main: LICENSE, command: ["bash", "--login", "-ec", CI_TOOLS], args: [], succeeds: true, refusal: /^tools: every one runs$/m },
} as const;
// `command` is what `starts` runs in the image, `node <main>` unless given. An entry that `succeeds` must exit 0 and print
// what `refusal` matches.
type Mains = Readonly<Record<string, { main: string; args: readonly string[]; refusal: RegExp; command?: readonly string[]; succeeds?: true }>>;
export const KINDS: Readonly<Record<string, Mains>> = { office: MAINS, runner: RUNNER_MAINS, brain: BRAIN_MAINS, ci: CI_MAINS };

// The folders a module names and reads by a computed path, which no import shows: the files of each that the image
// takes, and who reads them. A folder a module names that is in neither table fails `list`.
export const READS: readonly (readonly [dir: string, take: RegExp, why: string])[] = [
	["roles/", /\.(md|json)$/, "control/tasks/load.ts reads each role's SKILL.md under REPO/roles"],
	["task-types/", /\.(md|json)$/, "control/tasks/load.ts loads every task type under REPO/task-types"],
	["evaluations/", /\.(md|json)$/, "control/tasks/evaluations.ts reads each committed replay result under REPO/evaluations"],
	["research/", /\.md$/, "control/loop/main.ts imports R-01's memos from REPO/research"],
	["playbooks/", /\.(md|json)$/, "control/compliance/library.ts reads the launch playbooks and templates"],
	["packages/connectors/", /^[^/]+\/manifest\.json$/, "control/provisioning and core/connector/account.ts read each connector's manifest"],
	["packages/executor/infra/", /^[^/]+\.json$/, "core/connector/account.ts and executor/infra/send.ts read its manifests"],
	["packages/executor/deploy/", /^([^/]+\.json|venture\.Dockerfile)$/, "executor/deploy/deploy.ts and image.ts read their manifests through infra/send.ts's manifestOf, and image.ts the ventures' Dockerfile"],
	["packages/control/infra/stack/", /^[^/]+\.json$/, "control/infra/stack.ts reads the hosting templates it files and fills"],
	["packages/console/static/", /\.(js|css)$/, "console/server.ts serves STATIC from it"],
];
// Folders a module names only as a base for other paths, or never reads in production: the image takes none of their files.
export const BASES: readonly (readonly [dir: string, why: string])[] = [
	[".", "control/tasks/load.ts's REPO, the base of roles/ and task-types/"],
];
// The rehearsal and fake files a main imports, so the image holds them: none. No production main imports a test, a fake
// or anything under rehearsal/ (F8), so `list` fails any.
export const IMPORTED_FOREIGN: readonly string[] = [];

const FOREIGN = /(\.test\.ts|\.fake\.ts|(^|\/)fixture\.ts|(^|\/)harness\.ts)$|^rehearsal\//;
// import/export ... from "x", import("x"), import "x", and new URL("x", import.meta.url). Of a new URL(`x/${y}.json`,
// import.meta.url), whose file is known only when it runs, the folder x/.
const SPEC = /\b(?:import|export)\s[^"'`;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|(?:^|[;\n])\s*import\s*["']([^"']+)["']|new URL\(\s*(?:["']([^"']+)["']|`([^`$]*)\$\{[^`]*`)\s*,\s*import\.meta\.url\s*\)/g;
// A file a module runs or reads by its path from the repository's root, such as join(REPO, "packages/x/y.ts").
const NAMED = /\bjoin\(\s*[A-Za-z_]\w*\s*,\s*["']((?:packages|spec)\/[^"']+\.ts)["']/g;
// A Python module's `from x import ...` and `import x`. A name with a module file beside the importer is followed, as
// Python resolves it from the main's folder; any other is the standard library or an installed package.
const PY = /^[ \t]*(?:from[ \t]+(\w+)[ \t]+import\b|import[ \t]+(\w+))/gm;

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
// workspace package by name, and every file a module names with new URL(..., import.meta.url) or join(REPO, ...). A folder named that way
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
		if (file.endsWith(".py")) {
			for (const m of readFileSync(join(root, file), "utf8").matchAll(PY)) {
				const local = posix.join(posix.dirname(file), `${m[1] ?? m[2]}.py`);
				if (existsSync(join(root, local))) queue.push(local);
			}
			continue;
		}
		if (!file.endsWith(".ts")) continue;
		const text = readFileSync(join(root, file), "utf8");
		for (const m of text.matchAll(NAMED)) queue.push(m[1]!);
		for (const m of text.matchAll(SPEC)) {
			const spec = m[1] ?? m[2] ?? m[3] ?? m[4] ?? `./${m[5]!.replace(/[^/]*$/, "")}`;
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
// or rehearsal file that IMPORTED_FOREIGN does not list. A folder inside one of READS's is listed when the image takes a
// file of it.
export function problemsOf(g: Graph, root = ROOT): string[] {
	const listed = (d: string) => BASES.some(([b]) => b === d) || READS.some(([dir, take]) => d === dir || (d.startsWith(dir) && readdirSync(join(root, d)).some((f) => take.test(d.slice(dir.length) + f))));
	return [
		...g.unresolved.map((u) => `unresolved: ${u}`),
		...g.dirs.filter((d) => !listed(d)).map((d) => `a module reads the folder ${d}, which neither READS nor BASES lists`),
		...g.foreign.filter((f) => !IMPORTED_FOREIGN.includes(f)).map((f) => `a main imports ${f}, which IMPORTED_FOREIGN does not list`),
	];
}

// The files of READS's folders that the image takes, never a test, a fake or rehearsal code. A graph that names no folder
// reads none, so its image takes no data.
function readFiles(root: string, g: Graph): string[] {
	if (!g.dirs.length) return [];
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

// Copies the graph's files, READS's files, and each owning package's package.json, with its node_modules and their links
// when the graph imports a package, into `out`. It copies nothing while the graph has a problem.
export function copy(root: string, out: string, mains: Mains = MAINS): Graph {
	const g = graph(root, Object.values(mains).map((m) => m.main));
	const problems = problemsOf(g, root);
	if (problems.length) throw new Error(problems.join("\n"));
	// A Python worker imports its modules from its main's folder, so they go flat into `out`, as its image's /app holds
	// them, with no Node package or data.
	if (python(g)) {
		mkdirSync(out, { recursive: true });
		for (const f of g.files) cpSync(join(root, f), join(out, posix.basename(f)));
		return g;
	}
	const put = (rel: string) => {
		mkdirSync(dirname(join(out, rel)), { recursive: true });
		cpSync(join(root, rel), join(out, rel), { recursive: true, verbatimSymlinks: true });
	};
	for (const f of [...g.files, ...readFiles(root, g)]) put(f);
	for (const d of packageDirs(root, g.files)) {
		put(posix.join(d, "package.json"));
		if (g.packages.length && existsSync(join(root, d, "node_modules"))) put(posix.join(d, "node_modules"));
	}
	return g;
}

const PROXY_OR_CA = /^(https?_proxy|no_proxy|all_proxy|ftp_proxy|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir|requests_ca_bundle|curl_ca_bundle|pip_cert)$/i;
const ROOT_USER = /^(|root|0)(:.*)?$/;
const PINNED = /^mcr\.microsoft\.com\/[a-z0-9./_-]+(:[\w.-]+)?@sha256:[0-9a-f]{64}$/;
const REVISION = "org.opencontainers.image.revision";
// mcr's oryx images set this Application Insights key for oryx's own build tools. An image on one must empty it.
const ORYX = /^mcr\.microsoft\.com\/oryx\//;
const TELEMETRY = "ORYX_AI_CONNECTION_STRING";
const python = (g: Graph) => g.files.length > 0 && g.files.every((f) => f.endsWith(".py"));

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
	let oryx = false;
	let quiet = false;
	for (const l of lines) {
		const [op = "", ...rest] = l.split(/\s+/);
		const args = rest.filter((a) => !a.startsWith("--platform"));
		switch (op.toUpperCase()) {
			case "FROM":
				if (!stages.includes(args[0] ?? "") && !PINNED.test(args[0] ?? "")) problems.push(`FROM ${args[0]} is not an mcr.microsoft.com image pinned by digest`);
				if (args[1]?.toUpperCase() === "AS") stages.push(args[2] ?? "");
				user = "";
				labelled = false;
				oryx = ORYX.test(args[0] ?? "");
				quiet = false;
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
				const telemetry = args.find((a) => a.split("=")[0] === TELEMETRY);
				if (op.toUpperCase() === "ENV" && telemetry !== undefined) {
					if (/^[^=]+=(""|'')?$/.test(telemetry)) quiet = true;
					else problems.push(`ENV sets ${TELEMETRY}, oryx's telemetry key`);
				}
				break;
			case "COPY":
			case "ADD":
				if (/\.(crt|pem)\b|ca-bundle|ca-certificates/i.test(l)) problems.push(`${op} copies a certificate: ${l}`);
				break;
		}
	}
	if (ROOT_USER.test(user)) problems.push(`the final stage runs as root (USER ${user || "unset"})`);
	if (!labelled) problems.push(`the final stage has no ${REVISION} label`);
	if (oryx && !quiet) problems.push(`the final stage's oryx base sets ${TELEMETRY}, its telemetry key, and no ENV empties it`);
	return problems;
}

// The exact versions an install step names, on its line or the lines it continues onto, as tdnf's name-version-release or
// apt-get's name=version, with where each is. A package's name starts with a letter or digit, so a flag such as pip's
// --root-user-action=ignore is not one.
const PIN = /(?<=\binstall\b(?:[^\n]|\\\n)*?\s)(?:(\w[\w.+-]*?)-\d[\w.+~^]*-[\w.+~^]+|(\w[\w.+-]*)=[\w.:+~-]+)(?=\s|$)/g;
export function pinsIn(text: string): { at: number; word: string; name: string }[] {
	return [...text.matchAll(PIN)].map((m) => ({ at: m.index, word: m[0], name: (m[1] ?? m[2])! }));
}

type Inspected = { Config: { User?: string; Env?: string[] | null; Labels?: Record<string, string> | null } };

// A built image's problems, from `docker inspect`'s object and `docker history --no-trunc`'s commands.
export function judge(image: Inspected, history: readonly string[], proxy = ""): string[] {
	const problems: string[] = [];
	const user = image.Config.User ?? "";
	if (ROOT_USER.test(user)) problems.push(`runs as root (User ${JSON.stringify(user)})`);
	for (const e of image.Config.Env ?? []) {
		if (PROXY_OR_CA.test(e.split("=")[0]!)) problems.push(`its env sets ${e.split("=")[0]}`);
		if (e.startsWith(`${TELEMETRY}=`) && e.length > TELEMETRY.length + 1) problems.push(`its env sets ${TELEMETRY}, oryx's telemetry key`);
	}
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

// A plan account's folder or login in an image's files: anything under the accounts volume's mount point, Claude Code's
// credentials file, or Codex's auth file. The accounts are a volume mounted at run time, never in an image.
export const ACCOUNT = /(^|\/)(var\/lib\/runner\/accounts\/[^/]|.*\.credentials\.json$|.*\.codex\/auth\.json$)/;

// An image's files from `docker export`: their names, and the archive's bytes, which can pass a string's length limit.
function exported(image: string): { names: string[]; bytes: Buffer } {
	const id = docker(["create", image]).stdout.trim();
	const dir = mkdtempSync(join(tmpdir(), "image-export-"));
	try {
		const tar = join(dir, "fs.tar");
		if (docker(["export", "-o", tar, id]).status !== 0) throw new Error(`docker export ${image} failed`);
		const names = spawnSync("tar", ["-tf", tar], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout.split("\n");
		return { names, bytes: readFileSync(tar) };
	} finally {
		docker(["rm", id]);
		rmSync(dir, { recursive: true, force: true });
	}
}

// An embedding model's files, matched by how weights are stored, never by a name that holds "model" (the worker's
// model.py is code): the formats an open-weight model ships in and a loader would read (safetensors, GGUF, ONNX, and
// PyTorch's pickles and checkpoints), transformers' weight files and their shards, and a .bin or a manifest.json under a
// models folder. No image holds one: the operator binds the embedding tier's model (O-15), so an image's digest never
// depends on that choice.
export const MODEL = /(\.(safetensors|gguf|ggml|onnx|pt|pth|ckpt)|(^|\/)(pytorch_model|tf_model|flax_model)[\w.-]*\.\w+|(^|\/)models?\/(.+\/)?([^/]+\.bin|manifest\.json))$/;

function inspect(image: string, ca: string | undefined, proxy: string | undefined): string[] {
	const i = docker(["inspect", image]);
	if (i.status !== 0) return [`docker inspect ${image}: ${i.stderr.trim()}`];
	const h = docker(["history", "--no-trunc", "--format", "{{.CreatedBy}}", image]);
	const problems = judge((JSON.parse(i.stdout) as Inspected[])[0]!, h.stdout.split("\n"), proxy ?? "");
	const files = exported(image);
	for (const n of files.names.filter((n) => ACCOUNT.test(n))) problems.push(`its files hold a plan account's folder or login: ${n}`);
	for (const n of files.names.filter((n) => MODEL.test(n))) problems.push(`its files hold a model's weights: ${n}`);
	if (ca) for (const m of markers(readFileSync(ca, "utf8")).filter((m) => files.bytes.includes(m, 0, "latin1"))) problems.push(`its files hold a certificate of ${ca}: ${m.slice(0, 32)}...`);
	return problems;
}

// The runner's CLIs: each at an exact version in images/runner/package.json, and the lockfile's root naming the same.
export function lintClis(pkg: string, lock: string): string[] {
	const deps = (JSON.parse(pkg) as { dependencies?: Record<string, string> }).dependencies ?? {};
	const locked = (JSON.parse(lock) as { packages?: Record<string, { dependencies?: Record<string, string> }> }).packages?.[""]?.dependencies ?? {};
	return [
		...Object.entries(deps).filter(([, v]) => !/^\d+\.\d+\.\d+$/.test(v)).map(([n, v]) => `images/runner/package.json: ${n} is at ${v}, not an exact version`),
		...(JSON.stringify(deps) === JSON.stringify(locked) ? [] : ["images/runner/package-lock.json does not lock package.json's dependencies"]),
	];
}

// Each main, started in `image` with no env and no network: it must refuse with its own message, never a module error.
function starts(image: string, mains: Mains): string[] {
	const problems: string[] = [];
	for (const [app, m] of Object.entries(mains)) {
		const command = [...(m.command ?? ["node", m.main]), ...m.args];
		const r = docker(["run", "--rm", "--network", "none", "--entrypoint", command[0]!, image, ...command.slice(1)]);
		const out = `${r.stdout}${r.stderr}`;
		const ok = (r.status === 0) === (m.succeeds ?? false) && m.refusal.test(out) && !/ERR_MODULE_NOT_FOUND|Cannot find (module|package)|ModuleNotFoundError|ImportError/.test(out);
		console.log(`${ok ? (m.succeeds ? "ran" : "refused as expected") : "FAILED"}: ${app}: ${command.join(" ").split("\n")[0]} exited ${r.status}: ${m.refusal.exec(out)?.[0] ?? out.trim().split("\n").slice(0, 3).join(" | ")}`);
		if (!ok) problems.push(m.succeeds ? `${app} did not succeed` : `${app} did not refuse with its own message`);
	}
	return problems;
}

// For an image that copies its main's import graph by name, as brain.Dockerfile does: the files its COPY lines take from
// the build context must be that graph, no more and no less. A module left out fails the worker's start, and a test
// copied in ships.
export function copiedProblems(dockerfile: string, g: Graph): string[] {
	const copied = dockerfile
		.replace(/\\\n/g, " ")
		.split("\n")
		.filter((l) => /^\s*COPY\s/i.test(l) && !l.includes("--from="))
		.flatMap((l) => l.trim().split(/\s+/).slice(1, -1))
		.filter((w) => !w.startsWith("--"))
		.sort();
	return JSON.stringify(copied) === JSON.stringify(g.files) ? [] : [`it copies ${copied.join(", ") || "nothing"}, not its main's import graph ${g.files.join(", ")}`];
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
	// Each exact version a real definition pins, and each digest its FROMs name, taken off in turn: lint must fail every
	// such copy.
	for (const f of readdirSync(join(ROOT, "images")).filter((f) => f.endsWith(".Dockerfile"))) {
		const text = readFileSync(join(ROOT, "images", f), "utf8");
		const digests = [...text.matchAll(/^FROM\s+\S+?(@sha256:[0-9a-f]{64})/gm)].map((m) => m.index + m[0].length - m[1]!.length);
		console.log(`images/${f}: ${pinsIn(text).length} pinned packages and ${digests.length} FROM digests, each planted off`);
		for (const p of pinsIn(text)) {
			const planted = text.slice(0, p.at) + p.name + text.slice(p.at + p.word.length);
			if (!lint(planted).some((x) => x.includes(`installs ${p.name} without`))) failures.push(`lint missed: images/${f} installs ${p.name} unpinned`);
		}
		for (const at of digests) {
			const planted = text.slice(0, at) + text.slice(at + "@sha256:".length + 64);
			if (!lint(planted).some((x) => x.includes("not an mcr.microsoft.com image pinned by digest"))) failures.push(`lint missed: images/${f} with a FROM by tag only`);
		}
	}
	// The brain image: oryx's telemetry key kept or set fails lint, and its COPY must take the worker's import graph.
	const brain = readFileSync(join(ROOT, "images/brain.Dockerfile"), "utf8");
	const quiet = `ENV ${TELEMETRY}=""`;
	if (!brain.includes(quiet)) failures.push(`images/brain.Dockerfile does not empty ${TELEMETRY}`);
	const telemetry: [string, string][] = [
		["oryx's telemetry key kept", brain.replace(quiet, "")],
		["oryx's telemetry key set", brain.replace(quiet, `ENV ${TELEMETRY}=InstrumentationKey=00000000-0000-0000-0000-000000000000`)],
	];
	for (const [name, text] of telemetry) if (!lint(text).some((x) => x.includes(TELEMETRY))) failures.push(`lint missed: images/brain.Dockerfile with ${name}`);
	const worker = graph(ROOT, [BRAIN_MAINS.worker.main]);
	const own = [...problemsOf(worker), ...copiedProblems(brain, worker)];
	if (own.length) failures.push(`the brain image's files fail: ${own.join("; ")}`);
	const copyLine = brain.match(/^COPY packages\/brain\/.*$/m)?.[0] ?? "";
	const copies: [string, string][] = [
		["a module left out", copyLine.replace("packages/brain/auth.py ", "")],
		["a test copied in", copyLine.replace(" /app/", " packages/brain/test_brain.py /app/")],
	];
	for (const [name, line] of copies) if (!copiedProblems(brain.replace(copyLine, line), worker).length) failures.push(`list missed: images/brain.Dockerfile with ${name}`);
	const weights = ["models/e5/model.safetensors", "app/model.gguf", "opt/m/model.onnx", "root/.cache/huggingface/hub/m/pytorch_model-00001-of-00002.bin", "app/m.pt", "models/e5/weights.bin", "models/e5/manifest.json"];
	for (const n of weights) if (!MODEL.test(n)) failures.push(`MODEL missed ${n}`);
	const code = ["app/model.py", "app/models.py", "opt/python/3.13.18/lib/python3.13/site-packages/faiss/swigfaiss.py", "index/portfolio/vectors.faiss", "usr/share/locale/pt/", "app/node_modules/.bin/", "usr/lib/firmware/x.bin", "app/manifest.json"];
	for (const n of code) if (MODEL.test(n)) failures.push(`MODEL took ${n} for a model's weights`);
	// The runner's CLIs: the real package.json passes, each exact version made a range fails, and so does a lockfile
	// that locks other versions.
	const pkg = readFileSync(join(ROOT, "images/runner/package.json"), "utf8");
	const lock = readFileSync(join(ROOT, "images/runner/package-lock.json"), "utf8");
	if (lintClis(pkg, lock).length) failures.push(`the runner's CLIs fail lint: ${lintClis(pkg, lock).join("; ")}`);
	for (const [name, version] of Object.entries((JSON.parse(pkg) as { dependencies: Record<string, string> }).dependencies)) {
		if (!lintClis(pkg.replace(`"${version}"`, `"^${version}"`), lock).some((x) => x.includes(`${name} is at ^`))) failures.push(`lint missed: ${name} at a range`);
	}
	if (!lintClis(pkg.replace(/"\d+\.\d+\.\d+"/, '"0.0.1"'), lock).length) failures.push("lint missed: a lockfile that does not lock package.json");
	for (const n of ["var/lib/runner/accounts/claude-a/", "home/x/.claude/.credentials.json", "root/.codex/auth.json"]) if (!ACCOUNT.test(n)) failures.push(`ACCOUNT missed ${n}`);
	for (const n of ["var/lib/runner/accounts/", "opt/third-party/impeccable/c/.claude/skills/x/SKILL.md"]) if (ACCOUNT.test(n)) failures.push(`ACCOUNT took ${n} for a plan account`);
	const built: Inspected = { Config: { User: "65532:65532", Env: ["PATH=/usr/bin", `${TELEMETRY}=`], Labels: { [REVISION]: "c".repeat(40) } } };
	if (judge(built, ["RUN /bin/sh -c install"], "http://127.0.0.1:3128").length) failures.push("a good image fails judge");
	const images: [string, Inspected, string[]][] = [
		["an image with no user", { Config: { ...built.Config, User: "" } }, []],
		["an image run as root", { Config: { ...built.Config, User: "root" } }, []],
		["an image with the proxy in its env", { Config: { ...built.Config, Env: ["HTTPS_PROXY=http://127.0.0.1:3128"] } }, []],
		["an image with the CA in its env", { Config: { ...built.Config, Env: ["NODE_EXTRA_CA_CERTS=/ca.crt"] } }, []],
		["an image with no revision", { Config: { ...built.Config, Labels: {} } }, []],
		["an image whose history sets the proxy", built, ["RUN |1 https_proxy=http://127.0.0.1:3128 /bin/sh -c install"]],
		["an image whose history holds the proxy", built, ["RUN /bin/sh -c curl -x http://127.0.0.1:3128 x"]],
		["an image that keeps oryx's telemetry key", { Config: { ...built.Config, Env: [`${TELEMETRY}=InstrumentationKey=x`] } }, []],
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
		write("a/main.ts", 'import pg from "pg";\nimport { b } from "./b.ts";\nimport { y } from "@x/w/y.ts";\nconst c = await import("../c/c.ts");\nconst d = new URL("../d.json", import.meta.url);\nconst e = new URL("../e/", import.meta.url);\nconst t = (n: string) => new URL(`./t/${n}.json`, import.meta.url);\n');
		write("a/b.ts", 'export type { T } from "./t.ts";\nimport "node:fs";\nexport const b = join(REPO, "packages/z/z.ts");\n');
		write("a/t.ts", "export type T = 1;\n");
		write("packages/z/z.ts", "export const z = 1;\n");
		write("c/c.ts", 'import { f } from "../rehearsal/f.fake.ts";\n');
		write("rehearsal/f.fake.ts", "export const f = 1;\n");
		write("d.json", "{}");
		write("e/data.json", "{}");
		write("a/t/data.json", "{}");
		write("a/unused.test.ts", "");
		const g = graph(dir, ["a/main.ts"]);
		const want = ["a/b.ts", "a/main.ts", "a/t.ts", "c/c.ts", "d.json", "packages/z/z.ts", "rehearsal/f.fake.ts", "w/y.ts"];
		if (JSON.stringify(g.files) !== JSON.stringify(want)) failures.push(`graph read ${JSON.stringify(g.files)}, not ${JSON.stringify(want)}`);
		if (JSON.stringify(g.dirs) !== '["a/t/","e/"]') failures.push(`graph read the folders ${JSON.stringify(g.dirs)}, not ["a/t/","e/"]`);
		if (JSON.stringify(g.foreign) !== '["rehearsal/f.fake.ts"]' || JSON.stringify(g.packages) !== '["pg"]') failures.push("graph missed the foreign file or the package");
		const p = problemsOf(g);
		if (!["the folder e/", "the folder a/t/", "f.fake.ts"].every((x) => p.some((y) => y.includes(x)))) failures.push("problemsOf missed an unlisted folder or an imported fake");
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
	// The image whose mains list, copy and starts read: office unless --kind names another.
	const mains = KINDS[flag("--kind") ?? "office"];
	let problems: string[];
	if (!mains) {
		problems = [`--kind is one of ${Object.keys(KINDS).join(", ")}`];
	} else if (cmd === "--self-test") {
		problems = selfTest();
		if (!problems.length) console.log("self-test ok: every planted defect is caught");
	} else if (cmd === "list") {
		const g = graph(ROOT, Object.values(mains).map((m) => m.main));
		const data = python(g) ? [] : readFiles(ROOT, g);
		console.log([...g.files, ...data].join("\n"));
		console.log(`${g.files.length} imported files and ${data.length} data files; packages: ${g.packages.join(", ")}; folders: ${g.dirs.join(", ")}; tests, fakes and rehearsal code a main imports: ${g.foreign.join(", ") || "none"}`);
		problems = problemsOf(g);
		const kind = flag("--kind") ?? "office";
		if (python(g)) problems.push(...copiedProblems(readFileSync(join(ROOT, "images", `${kind}.Dockerfile`), "utf8"), g).map((p) => `images/${kind}.Dockerfile: ${p}`));
	} else if (cmd === "copy" && rest[0]) {
		const g = copy(ROOT, rest[0], mains);
		console.log(`copied ${g.files.length} imported files, READS's data files and their packages to ${rest[0]}`);
		problems = [];
	} else if (cmd === "lint") {
		const files = readdirSync(join(ROOT, "images")).filter((f) => f.endsWith(".Dockerfile"));
		problems = files.flatMap((f) => lint(readFileSync(join(ROOT, "images", f), "utf8")).map((p) => `images/${f}: ${p}`));
		problems.push(...lintClis(readFileSync(join(ROOT, "images/runner/package.json"), "utf8"), readFileSync(join(ROOT, "images/runner/package-lock.json"), "utf8")));
		if (!problems.length) console.log(`lint ok: ${files.join(", ")}`);
	} else if (cmd === "inspect" && rest[0]) {
		problems = inspect(rest[0], flag("--ca"), flag("--proxy"));
		if (!problems.length) console.log(`inspect ok: ${rest[0]}`);
	} else if (cmd === "starts" && rest[0]) {
		problems = starts(rest[0], mains);
	} else {
		problems = ["usage: node images/images.ts list | copy <dir> | lint | inspect <image> [--ca <pem>] [--proxy <url>] | starts <image> | --self-test, with [--kind office|runner|brain|ci]"];
	}
	for (const p of problems) console.error(p);
	process.exit(problems.length ? 1 : 0);
}
