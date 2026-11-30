// Check that every relative link in every git-tracked Markdown file resolves.
//   node tools/check-links.ts              check the repository
//   node tools/check-links.ts --self-test  plant broken links in memory and require each to fail
// A link resolves when its path is a tracked file or a folder that holds one, and its #anchor
// matches a heading in the target under GitHub's slug rules, or an explicit id or name.
// Links with a scheme (http, https, mailto) or a leading // are external and skipped.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Repo = Map<string, string>; // tracked path -> contents (Markdown only; other files map to "")

// GitHub's heading slug: render inline Markdown to text, lowercase, drop punctuation, spaces to hyphens.
function slug(heading: string): string {
	const text = heading
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/<[^>]+>/g, "")
		.replace(/[`*]/g, "")
		.replace(/(^|\s)_+|_+(\s|$)/g, "$1$2")
		.trim()
		.toLowerCase();
	return text.replace(/[^\p{L}\p{N}\p{M} _-]/gu, "").replace(/ /g, "-");
}

// Strip fenced code blocks, keeping line numbers.
function prose(md: string): string[] {
	let fence = "";
	return md.split("\n").map((line) => {
		const m = line.match(/^\s{0,3}(`{3,}|~{3,})/);
		if (fence) {
			if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = "";
			return "";
		}
		if (m) {
			fence = m[1];
			return "";
		}
		return line;
	});
}

function anchors(md: string): Set<string> {
	const out = new Set<string>();
	const seen = new Map<string, number>();
	for (const line of prose(md)) {
		const h = line.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
		if (h) {
			const base = slug(h[1]);
			const n = seen.get(base) ?? 0;
			seen.set(base, n + 1);
			out.add(n ? `${base}-${n}` : base);
		}
		for (const m of line.matchAll(/\b(?:id|name)\s*=\s*["']([^"']+)["']/g)) out.add(m[1]);
	}
	return out;
}

function links(md: string): { line: number; target: string }[] {
	const out: { line: number; target: string }[] = [];
	prose(md).forEach((raw, i) => {
		const line = raw.replace(/`[^`]*`/g, "");
		const add = (t: string) => out.push({ line: i + 1, target: t.trim().replace(/^<(.*)>$/, "$1") });
		for (const m of line.matchAll(/\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+["'(][^)]*)?\)/g)) add(m[1]);
		const ref = line.match(/^\s{0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/);
		if (ref) add(ref[1]);
		for (const m of line.matchAll(/\b(?:href|src)\s*=\s*["']([^"']*)["']/g)) add(m[1]);
	});
	return out;
}

let checked = 0;
function check(repo: Repo): string[] {
	const folders = new Set<string>();
	for (const f of repo.keys()) for (let d = posix.dirname(f); d !== "."; d = posix.dirname(d)) folders.add(d);
	const cache = new Map<string, Set<string>>();
	const anchorsOf = (f: string) => cache.get(f) ?? cache.set(f, anchors(repo.get(f) ?? "")).get(f)!;
	const failures: string[] = [];
	for (const [file, md] of repo) {
		if (!file.endsWith(".md")) continue;
		for (const { line, target } of links(md)) {
			if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
			checked++;
			const hash = target.indexOf("#");
			const pathPart = decodeURIComponent(hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/, "");
			const anchor = hash < 0 ? "" : decodeURIComponent(target.slice(hash + 1));
			const where = `${file}:${line}`;
			let dest = file;
			if (pathPart) {
				dest = posix.normalize(pathPart.startsWith("/") ? pathPart.slice(1) : posix.join(posix.dirname(file), pathPart)).replace(/\/$/, "");
				if (dest.startsWith("..")) {
					failures.push(`FAIL ${where}: ${target} leaves the repository`);
					continue;
				}
				if (!repo.has(dest) && !folders.has(dest) && dest !== ".") {
					failures.push(`FAIL ${where}: ${target} names no tracked file or folder`);
					continue;
				}
			}
			if (anchor && dest.endsWith(".md") && repo.has(dest) && !anchorsOf(dest).has(anchor))
				failures.push(`FAIL ${where}: ${target} names no heading or id in ${dest}`);
		}
	}
	return failures;
}

function selfTest(): string[] {
	const good = [
		"# Title",
		"## What `changed` & why",
		"## Gate G-01: plan",
		"## Gate G-01: plan",
		"## Ünïcode heading",
		'<a id="custom"></a>',
		"[a](other.md#second-heading) [b](#what-changed--why) [c](#gate-g-01-plan-1) [d](#ünïcode-heading)",
		"[e](#custom) [f](sub/) [g](sub/code.ts) [h](https://example.com/x#y) [i](mailto:a@example.com)",
		'[j]: other.md "title"',
		'<a href="other.md#second-heading">k</a> [l](/sub/code.ts) [m](<other.md>)',
		"```",
		"[not a link](missing.md)",
		"```",
		"Inline `[also not](missing.md)` code.",
	].join("\n");
	const base: Repo = new Map([["doc.md", good], ["other.md", "# Other\n## Second heading\n"], ["sub/code.ts", ""]]);
	const failures: string[] = [];
	const goodRun = check(base);
	if (goodRun.length) failures.push(`FAIL self-test: the good case failed: ${goodRun.join("; ")}`);
	const broken = {
		"missing file": "[x](nope.md)",
		"missing anchor": "[x](other.md#third-heading)",
		"missing same-file anchor": "[x](#nowhere)",
		"duplicate slug past its count": "[x](#gate-g-01-plan-2)",
		"reference link": "[x]: gone/file.md",
		"html href": '<a href="gone.md">x</a>',
		"leaves the repository": "[x](../outside.md)",
	};
	for (const [name, line] of Object.entries(broken)) {
		const repo = new Map(base);
		repo.set("doc.md", `${good}\n${line}\n`);
		if (check(repo).length !== 1) failures.push(`FAIL self-test: planted ${name} was not caught exactly once`);
	}
	return failures;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const failures = selfTest();
if (!process.argv.includes("--self-test")) {
	const files = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
	const repo: Repo = new Map(files.map((f) => [f, f.endsWith(".md") ? readFileSync(join(root, f), "utf8") : ""]));
	checked = 0;
	failures.push(...check(repo));
	if (!failures.length) console.log(`ok: all ${checked} relative links in ${files.filter((f) => f.endsWith(".md")).length} tracked Markdown files resolve`);
} else if (!failures.length) console.log("ok: self-test caught 7 planted broken links and passed the good case");
for (const f of failures) console.log(f);
process.exit(failures.length ? 1 : 0);
