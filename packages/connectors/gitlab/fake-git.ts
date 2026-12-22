// The fake GitLab's git side, for tests and the rehearsal: the projects of a FakeGitLab served over HTTP by git's own
// http-backend, so a real `git clone` and `git push` run against them. A project's bare repository is made from the files
// the fake holds, and its default branch follows them, as after a merge. A push hands its branch's files and its
// commit's id back, so both sides name a pushed commit alike. A commit the fake GitLab made itself, such as a project's
// first, has another id here. GitLab takes a project token as the password of any user name.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FakeGitLab } from "./fake.ts";

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=fake", "-c", "user.email=fake@localhost", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

type Files = Readonly<Record<string, string>>;
export type Push = { token: string; project: string; branch: string; commit: string; files: Files; options: readonly string[] };
// Lists a push's branches and its options (`git push -o`), which git gives only to a hook.
const HOOK = '#!/bin/sh\nwhile read -r old new ref; do echo "ref $ref"; done >> pushed\ni=0\nwhile [ "$i" -lt "${GIT_PUSH_OPTION_COUNT:-0}" ]; do eval "echo \\"option \\$GIT_PUSH_OPTION_$i\\"" >> pushed; i=$((i + 1)); done\n';

// The default branch is protected, as GitLab protects it: a sandbox's token is a Developer's, and only a merge writes it.
const PROTECTED = '#!/bin/sh\nwhile read -r old new ref; do\n  if [ "$ref" = refs/heads/main ]; then echo "GitLab: You are not allowed to push code to protected branches on this project."; exit 1; fi\ndone\n';

// files: the project's files on its default branch as the token may read them, or a throw as GitLab's 404.
// pushed: told of each branch a push wrote, before git hears that the push is done. It answers the branch's merge request,
// if it has one, whose head GitLab serves as refs/merge-requests/<iid>/head.
export function fakeGit(files: (token: string, project: string) => Files, pushed: (p: Push) => Promise<number | void> = async () => {}): { server: http.Server; root: string; close(): Promise<void> } {
	const root = mkdtempSync(join(tmpdir(), "fake-git-"));
	const backend = join(git(root, "--exec-path"), "git-http-backend");
	const held = new Map<string, string>();
	const heads = (bare: string) => git(bare, "for-each-ref", "--format=%(objectname) %(tree)", "refs/heads").split("\n").map((l) => ({ commit: l.split(" ")[0]!, tree: l.split(" ")[1]! }));
	const make = (project: string, tree: Files) => {
		const bare = join(root, `${project}.git`);
		const now = JSON.stringify(tree);
		if (held.get(project) === now) return;
		held.set(project, now);
		const work = mkdtempSync(join(tmpdir(), "fake-git-work-"));
		if (existsSync(bare)) {
			git(work, "clone", "-q", "--branch", "main", bare, ".");
			for (const f of readdirSync(work)) if (f !== ".git") rmSync(join(work, f), { recursive: true });
		} else git(work, "init", "-q");
		for (const [path, text] of Object.entries(tree)) {
			mkdirSync(dirname(join(work, path)), { recursive: true });
			writeFileSync(join(work, path), text);
		}
		git(work, "add", "-A");
		// A fast-forward merge puts the pushed branch's own commit on the default branch.
		const merged = existsSync(bare) ? heads(bare).find((h) => h.tree === git(work, "write-tree")) : undefined;
		if (merged) {
			git(bare, "update-ref", "refs/heads/main", merged.commit);
			return rmSync(work, { recursive: true, force: true });
		}
		git(work, "commit", "-q", "--allow-empty", "-m", "main");
		if (existsSync(bare)) git(bare, "fetch", "-q", work, "main:main");
		else {
			mkdirSync(dirname(bare), { recursive: true });
			git(root, "clone", "-q", "--bare", work, bare);
			git(bare, "config", "http.receivepack", "true");
			git(bare, "config", "receive.advertisePushOptions", "true");
			writeFileSync(join(bare, "hooks", "post-receive"), HOOK, { mode: 0o755 });
			writeFileSync(join(bare, "hooks", "pre-receive"), PROTECTED, { mode: 0o755 });
		}
		rmSync(work, { recursive: true, force: true });
	};
	const tell = async (token: string, project: string) => {
		const bare = join(root, `${project}.git`);
		const list = join(bare, "pushed");
		if (!existsSync(list)) return;
		const lines = readFileSync(list, "utf8").trim().split("\n");
		rmSync(list);
		const of = (word: string) => lines.flatMap((l) => (l.startsWith(`${word} `) ? [l.slice(word.length + 1)] : []));
		for (const ref of of("ref")) {
			const names = git(bare, "ls-tree", "-r", "--name-only", ref).split("\n").filter(Boolean);
			const commit = git(bare, "rev-parse", ref);
			const iid = await pushed({ token, project, branch: ref.replace(/^refs\/heads\//, ""), commit, files: Object.fromEntries(names.map((f) => [f, execFileSync("git", ["show", `${ref}:${f}`], { cwd: bare, encoding: "utf8" })])), options: of("option") });
			if (iid) git(bare, "update-ref", `refs/merge-requests/${iid}/head`, commit);
		}
	};
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://git");
		const project = /^\/(.+?)\.git\//.exec(url.pathname)?.[1];
		const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
		if (!project || !basic) return void res.writeHead(project ? 401 : 404, { "www-authenticate": 'Basic realm="GitLab"' }).end();
		const token = Buffer.from(basic, "base64").toString("utf8").replace(/^[^:]*:/, "");
		try {
			make(project, files(token, project));
		} catch {
			return void res.writeHead(404).end();
		}
		const h = req.headers;
		const cgi = spawn(backend, [], {
			env: {
				PATH: process.env.PATH ?? "",
				GIT_PROJECT_ROOT: root,
				GIT_HTTP_EXPORT_ALL: "1",
				REMOTE_USER: "oauth2",
				REQUEST_METHOD: req.method ?? "GET",
				PATH_INFO: url.pathname,
				QUERY_STRING: url.search.slice(1),
				CONTENT_TYPE: h["content-type"] ?? "",
				...(h["content-length"] ? { CONTENT_LENGTH: h["content-length"] } : {}),
				...(h["content-encoding"] ? { HTTP_CONTENT_ENCODING: String(h["content-encoding"]) } : {}),
				...(h["git-protocol"] ? { GIT_PROTOCOL: String(h["git-protocol"]) } : {}),
			},
			stdio: ["pipe", "pipe", "ignore"],
		});
		req.pipe(cgi.stdin);
		cgi.stdin.on("error", () => {});
		const out: Buffer[] = [];
		cgi.stdout.on("data", (c: Buffer) => out.push(c));
		cgi.on("close", () => {
			const all = Buffer.concat(out);
			const end = all.indexOf("\r\n\r\n");
			const headers = Object.fromEntries(all.subarray(0, end).toString("utf8").split("\r\n").map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
			const { status, ...rest } = headers;
			void tell(token, project).then(
				() => res.writeHead(status ? Number.parseInt(status, 10) : 200, rest).end(all.subarray(end + 4)),
				() => res.writeHead(500).end(),
			);
		});
	});
	return {
		server,
		root,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((r) => server.close(() => r()));
			rmSync(root, { recursive: true, force: true });
		},
	};
}

// The git side of `gl`: a push lands there, and one with `-o merge_request.create` opens its merge request, as in GitLab.
export const gitOf = (gl: FakeGitLab) =>
	fakeGit(
		(token, project) => gl.clone(token, project).get("main") ?? {},
		async ({ token, project, branch, commit, files, options }) => {
			gl.push(token, project, branch, { ...files }, commit);
			const path = `/api/v4/projects/${encodeURIComponent(project)}/merge_requests`;
			const open = (await gl.api(token, "GET", path, { state: "opened" })) as { iid: number; source_branch: string }[];
			const mine = open.find((m) => m.source_branch === branch);
			if (mine || !options.includes("merge_request.create")) return mine?.iid;
			const made = (await gl.api(token, "POST", path, {}, { source_branch: branch, target_branch: "main", title: options.find((o) => o.startsWith("merge_request.title="))?.slice(20) ?? branch })) as { iid: number };
			return made.iid;
		},
	);
