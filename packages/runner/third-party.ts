// The runner image's pinned third-party copies (lead decision L29, roles/third-party.json, G-67, G-80). The image build
// fetches each pin at its commit with git and checks it, the way AGENTS.md's setup installs pstack, into the folder the
// runner's thirdPartyRoot names: <root>/<name>/<commit>/ holds the source at that commit, and skills.ts stages the pin's
// `path` from it. Nothing fetches at run time: a run whose skill uses a pin with no copy is refused third_party_missing.
//   node packages/runner/third-party.ts --install <root>   fetch each pin at its commit, check it, and place it
//   node packages/runner/third-party.ts --check <root>     name each pin with no copy at its commit, and exit 1 if any
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type Pin = { name: string; source: string; commit: string; path: string };
export const PINS: readonly Pin[] = (JSON.parse(readFileSync(new URL("../../roles/third-party.json", import.meta.url), "utf8")) as { skills: Pin[] }).skills;

// Where a pin's copy lives.
export const pinDir = (root: string, p: Pin): string => join(root, p.name, p.commit);

// The commit a copy's checkout is at: a detached checkout's .git/HEAD holds it.
function headOf(dir: string): string | null {
	try {
		return readFileSync(join(dir, ".git", "HEAD"), "utf8").trim();
	} catch {
		return null;
	}
}

// Each pin whose copy is missing, lacks the pin's path, or is checked out at another commit.
export function missing(root: string, pins: readonly Pin[] = PINS): string[] {
	return pins.flatMap((p) => {
		const dir = pinDir(root, p);
		if (!existsSync(join(dir, p.path))) return [`${p.name} has no copy of ${p.path} at ${p.commit}`];
		const head = headOf(dir);
		return head === p.commit ? [] : [`${p.name}'s copy is at ${head ?? "no commit"}, not ${p.commit}`];
	});
}

// Fetches each pin that has no good copy, at its commit only, and places it once the checkout is that commit and holds
// the pin's path. Answers what it refused; a refused pin leaves no copy.
export function install(root: string, pins: readonly Pin[] = PINS): string[] {
	const refused: string[] = [];
	const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	for (const p of pins) {
		if (!missing(root, [p]).length) continue;
		const dir = pinDir(root, p);
		mkdirSync(dirname(dir), { recursive: true });
		const tmp = mkdtempSync(`${dir}.fetch-`);
		try {
			git(["init", "-q", tmp]);
			git(["-C", tmp, "fetch", "-q", "--depth", "1", p.source, p.commit]);
			git(["-C", tmp, "checkout", "-q", "--detach", "FETCH_HEAD"]);
			const head = git(["-C", tmp, "rev-parse", "HEAD"]);
			if (head !== p.commit) throw new Error(`${p.source} gave ${head} for ${p.commit}`);
			if (!existsSync(join(tmp, p.path))) throw new Error(`${p.commit} has no ${p.path}`);
			rmSync(dir, { recursive: true, force: true });
			renameSync(tmp, dir);
		} catch (e) {
			rmSync(tmp, { recursive: true, force: true });
			refused.push(`${p.name}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
		}
	}
	return refused;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [mode, root] = process.argv.slice(2);
	if ((mode !== "--install" && mode !== "--check") || !root) {
		console.error("usage: third-party.ts --install <root> | --check <root>");
		process.exit(2);
	}
	const problems = mode === "--install" ? [...install(root), ...missing(root)] : missing(root);
	console.log(problems.length ? problems.map((x) => `refused: ${x}`).join("\n") : `ok: ${PINS.length} pins at ${root}`);
	process.exit(problems.length ? 1 : 0);
}
