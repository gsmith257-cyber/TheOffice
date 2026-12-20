import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { install, missing, type Pin, PINS, pinDir } from "./third-party.ts";

// A source repository with two commits, each holding the skill's folder.
function source(): { dir: string; first: string; second: string } {
	const dir = mkdtempSync(join(tmpdir(), "third-source-"));
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	mkdirSync(join(dir, "skill"));
	writeFileSync(join(dir, "skill", "SKILL.md"), "---\nname: x\n---\n# first\n");
	git("add", ".");
	git("commit", "-q", "-m", "first");
	const first = git("rev-parse", "HEAD");
	writeFileSync(join(dir, "skill", "SKILL.md"), "---\nname: x\n---\n# second\n");
	git("commit", "-q", "-am", "second");
	return { dir, first, second: git("rev-parse", "HEAD") };
}

test("the image's install fetches each pin at its commit, and the check refuses a copy at another commit or without its path (L29)", () => {
	const s = source();
	const root = mkdtempSync(join(tmpdir(), "third-root-"));
	const pin: Pin = { name: "x", source: s.dir, commit: s.first, path: "skill" };
	assert.deepEqual(missing(root, [pin]), [`x has no copy of skill at ${s.first}`]);
	assert.deepEqual(install(root, [pin]), []);
	assert.deepEqual(missing(root, [pin]), []);
	// The older commit, not the branch's head.
	assert.match(readFileSync(join(pinDir(root, pin), "skill", "SKILL.md"), "utf8"), /# first/);
	// A copy whose checkout is at another commit is not the pin's.
	writeFileSync(join(pinDir(root, pin), ".git", "HEAD"), `${s.second}\n`);
	assert.deepEqual(missing(root, [pin]), [`x's copy is at ${s.second}, not ${s.first}`]);
	// A pin that names a branch, not a commit, is refused and leaves no copy.
	const branch: Pin = { name: "y", source: s.dir, commit: "main", path: "skill" };
	assert.equal(install(root, [branch]).length, 1);
	assert.match(install(root, [branch])[0]!, new RegExp(`gave ${s.second} for main`));
	assert.deepEqual(missing(root, [branch]), ["y has no copy of skill at main"]);
	// A commit without the pin's path is refused.
	assert.match(install(root, [{ name: "z", source: s.dir, commit: s.first, path: "other" }])[0]!, /has no other/);
});

test("the pins are roles/third-party.json's, each a 40-digit commit", () => {
	assert.ok(PINS.length >= 2);
	for (const p of PINS) assert.match(p.commit, /^[0-9a-f]{40}$/, p.name);
});
