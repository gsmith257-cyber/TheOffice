// The brain's git repository, bare, through git's plumbing. control holds the only writer (09, storage). A write builds
// its tree in a temporary index and moves refs/heads/main with compare-and-swap, so no working tree exists to leave
// half-written: a crash before the ref moves leaves only unreachable objects, and a crash after it leaves a commit whose
// event the replay appends.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BRANCH = "refs/heads/main";
const IDENTITY = { GIT_AUTHOR_NAME: "brain-publisher", GIT_AUTHOR_EMAIL: "brain-publisher", GIT_COMMITTER_NAME: "brain-publisher", GIT_COMMITTER_EMAIL: "brain-publisher" };
// git's messages in English whatever the host's locale, for the one that write() reads.
const ENV = { GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };

export type Commit = { id: string; message: string; at: string };

export function repo(dir: string) {
	function git(args: readonly string[], opts: { input?: string; env?: Record<string, string>; allow?: number[] } = {}): Promise<{ code: number; out: string; err: string }> {
		return new Promise((resolve, reject) => {
			const p = spawn("git", ["-c", `safe.directory=${dir}`, "--git-dir", dir, ...args], {
				env: { ...process.env, ...ENV, GIT_TERMINAL_PROMPT: "0", ...IDENTITY, ...opts.env },
				stdio: ["pipe", "pipe", "pipe"],
			});
			const out: Buffer[] = [];
			const err: Buffer[] = [];
			p.stdout.on("data", (b: Buffer) => out.push(b));
			p.stderr.on("data", (b: Buffer) => err.push(b));
			p.on("error", reject);
			p.on("close", (code) => {
				const e = Buffer.concat(err).toString("utf8").trim();
				if (code === 0 || opts.allow?.includes(code ?? -1)) resolve({ code: code ?? -1, out: Buffer.concat(out).toString("utf8"), err: e });
				else reject(new Error(`git ${args[0]} exited ${code}: ${e.slice(0, 300)}`));
			});
			// A git command that reads no input may exit before the write: its EPIPE is not a failure, its exit code is.
			p.stdin.on("error", () => {});
			p.stdin.end(opts.input);
		});
	}

	return {
		dir,
		async exists(): Promise<boolean> {
			return existsSync(join(dir, "HEAD"));
		},
		async init(): Promise<void> {
			await git(["init", "--quiet", "--bare", "--initial-branch=main", dir]);
		},
		async head(): Promise<string | null> {
			const r = await git(["rev-parse", "--verify", "--quiet", BRANCH], { allow: [1] });
			return r.code === 0 ? r.out.trim() : null;
		},
		// How long the branch's lock file has existed, in milliseconds, or null when no writer holds it.
		async lockAge(): Promise<number | null> {
			const at = statSync(join(dir, `${BRANCH}.lock`), { throwIfNoEntry: false })?.mtimeMs;
			return at === undefined ? null : Date.now() - at;
		},
		// Every file of the commit, path to blob id.
		async files(commit: string | null): Promise<Map<string, string>> {
			if (!commit) return new Map();
			const out = (await git(["ls-tree", "-r", "-z", "--full-tree", commit])).out;
			return new Map(
				out
					.split("\0")
					.filter(Boolean)
					.map((e) => {
						const tab = e.indexOf("\t");
						return [e.slice(tab + 1), e.slice(0, tab).split(" ")[2] ?? ""] as const;
					}),
			);
		},
		// The blobs' text, in one cat-file --batch.
		async blobs(ids: readonly string[]): Promise<Map<string, string>> {
			const want = [...new Set(ids)];
			if (!want.length) return new Map();
			const proc = spawn("git", ["-c", `safe.directory=${dir}`, "--git-dir", dir, "cat-file", "--batch"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...ENV } });
			const chunks: Buffer[] = [];
			proc.stdout.on("data", (b: Buffer) => chunks.push(b));
			const done = new Promise<void>((resolve, reject) => proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git cat-file exited ${code}`)))));
			proc.stdin.end(`${want.join("\n")}\n`);
			await done;
			const buf = Buffer.concat(chunks);
			const out = new Map<string, string>();
			let at = 0;
			for (const id of want) {
				const nl = buf.indexOf(10, at);
				const [, type, size] = buf.subarray(at, nl).toString("utf8").split(" ");
				if (type !== "blob") throw new Error(`${id} is not a blob`);
				out.set(id, buf.subarray(nl + 1, nl + 1 + Number(size)).toString("utf8"));
				at = nl + 1 + Number(size) + 1;
			}
			return out;
		},
		// A commit on `parent` that writes `files`, a null text removing its file, and moves the branch to it only if the
		// branch is still at `parent`. Null when another writer moved the branch first: the commit is left unreachable and
		// nothing changes.
		async write(parent: string | null, files: Readonly<Record<string, string | null>>, message: string, at: string): Promise<string | null> {
			const tmp = mkdtempSync(join(tmpdir(), "brain-index-"));
			const env = { GIT_INDEX_FILE: join(tmp, "index"), GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
			try {
				if (parent) await git(["read-tree", parent], { env });
				for (const [path, text] of Object.entries(files)) {
					// A bare repository has no work tree for --force-remove: mode 0 in --index-info removes the entry.
					if (text === null) {
						await git(["update-index", "--index-info"], { input: `0 ${"0".repeat(40)}\t${path}\n`, env });
						continue;
					}
					const blob = (await git(["hash-object", "-w", "--stdin"], { input: text, env })).out.trim();
					await git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { env });
				}
				const tree = (await git(["write-tree"], { env })).out.trim();
				const commit = (await git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-F", "-"], { input: message, env })).out.trim();
				const moved = await git(["update-ref", BRANCH, commit, parent ?? "0000000000000000000000000000000000000000"], { allow: [1, 128] });
				if (moved.code === 0) return commit;
				// Decided by the head read again, not by git's message: the branch is elsewhere, or its lock is held by the
				// writer that is moving it.
				const now = await this.head();
				if (now === commit) return commit;
				if (now !== parent || /cannot lock ref/.test(moved.err)) return null;
				throw new Error(`git update-ref exited ${moved.code}: ${moved.err.slice(0, 300)}`);
			} finally {
				rmSync(tmp, { recursive: true, force: true });
			}
		},
		// Moves the branch from `commit` back to `parent`, only if it is still at `commit`: the write's transaction did not
		// commit. False when another writer's commit landed on top of it, which stays.
		async unwrite(commit: string, parent: string): Promise<boolean> {
			return (await git(["update-ref", BRANCH, parent, commit], { allow: [1, 128] })).code === 0;
		},
		// A git bundle of the branch with every object it reaches, and the commit it holds as the branch's tip.
		async bundle(): Promise<{ commit: string; body: Buffer }> {
			const tmp = mkdtempSync(join(tmpdir(), "brain-bundle-"));
			const file = join(tmp, "brain.bundle");
			try {
				await git(["bundle", "create", "--quiet", file, BRANCH]);
				const tip = (await git(["bundle", "list-heads", file, BRANCH])).out.trim().split(" ")[0] ?? "";
				return { commit: tip, body: readFileSync(file) };
			} finally {
				rmSync(tmp, { recursive: true, force: true });
			}
		},
		// A new bare repository here whose branch is the bundle's: the brain half of the restore drill (07, backups).
		async unbundle(body: Buffer): Promise<string | null> {
			const tmp = mkdtempSync(join(tmpdir(), "brain-bundle-"));
			const file = join(tmp, "brain.bundle");
			try {
				writeFileSync(file, body);
				await this.init();
				await git(["fetch", "--quiet", file, `${BRANCH}:${BRANCH}`]);
				return this.head();
			} finally {
				rmSync(tmp, { recursive: true, force: true });
			}
		},
		// Every commit on the branch, oldest first, with the time its write gave it.
		async log(): Promise<Commit[]> {
			if (!(await this.head())) return [];
			const out = (await git(["log", "--reverse", "--format=%H%x00%cI%x00%B%x01", BRANCH])).out;
			return out
				.split("\x01")
				.map((e) => e.replace(/^\n/, ""))
				.filter(Boolean)
				.map((e) => {
					const [id = "", at = "", ...message] = e.split("\0");
					return { id, at: new Date(at).toISOString(), message: message.join("\0") };
				});
		},
	};
}
export type Repo = ReturnType<typeof repo>;
