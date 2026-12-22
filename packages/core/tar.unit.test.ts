// The tar helper against the system's own tar and git's own archive, which is what GitLab answers for a commit.
//   node --test packages/core/tar.unit.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { BadTar, beside, pack, read } from "./tar.ts";

const dirs: string[] = [];
const folder = () => (dirs.push(mkdtempSync(join(tmpdir(), "office-tar-"))), dirs.at(-1)!);
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const run = (cwd: string, cmd: string, args: string[], input?: Buffer): Buffer => execFileSync(cmd, args, { cwd, input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1 << 26 });
const write = (dir: string, files: Record<string, string>) => {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
};
// GitLab makes an archive with git: every file under <project>-<ref>-<commit>/.
const PREFIX = `biz_01jaaaaaaaaaaaaaaaaaaaaaaa-${"a".repeat(40)}-${"a".repeat(40)}`;
function gitArchive(files: Record<string, string>, more: (dir: string) => void = () => {}): Buffer {
	const dir = folder();
	write(dir, files);
	more(dir);
	run(dir, "git", ["init", "-q"]);
	run(dir, "git", ["add", "-A"]);
	run(dir, "git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "t"]);
	return run(dir, "git", ["archive", "--format=tar", `--prefix=${PREFIX}/`, "HEAD"]);
}
const DEEP = `${"d".repeat(90)}/${"e".repeat(90)}/${"f".repeat(120)}.txt`;

test("a file is added beside the one folder of git's own archive, and the system's tar reads every file back unchanged", () => {
	const files = { "package.json": '{"main":"server.js"}', "src/größe.txt": "ü\n", [DEEP]: "deep\n", empty: "", "block.bin": "x".repeat(1024) };
	const made = beside(gitArchive(files, (d) => symlinkSync("package.json", join(d, "link"))), "venture.Dockerfile", "FROM scratch\n");
	assert.equal(made.folder, PREFIX);
	const out = folder();
	run(out, "tar", ["-x"], made.tar);
	assert.deepEqual(run(out, "ls", ["-A"]).toString().trim().split("\n").sort(), [PREFIX, "venture.Dockerfile"].sort());
	assert.equal(readFileSync(join(out, "venture.Dockerfile"), "utf8"), "FROM scratch\n");
	for (const [path, text] of Object.entries(files)) assert.equal(readFileSync(join(out, PREFIX, path), "utf8"), text, path);
	assert.equal(readFileSync(join(out, PREFIX, "link"), "utf8"), files["package.json"]);
});

test("the entries read are the files git archived, long names whole, and an archive the helper packs reads the same", () => {
	const files = { "a.txt": "one", "b/c.txt": "two\n", [DEEP]: "deep" };
	const named = Object.fromEntries(Object.entries(files).map(([p, t]) => [`${PREFIX}/${p}`, t]));
	const texts = (tar: Buffer) => Object.fromEntries(read(tar).entries.filter((e) => e.type === "0").map((e) => [e.path, e.body.toString("utf8")]));
	assert.deepEqual(texts(gitArchive(files)), named);
	const short = { [`${PREFIX}/a.txt`]: "one", [`${PREFIX}/${"g".repeat(90)}`]: "two" };
	assert.deepEqual(texts(pack(short)), short);
	const out = folder();
	run(out, "tar", ["-x"], pack(short));
	for (const [path, text] of Object.entries(short)) assert.equal(readFileSync(join(out, path), "utf8"), text);
});

test("an archive with a file outside its folder, a damaged header, a cut-off file or no file at all is refused", () => {
	const bad = (tar: Buffer, why: RegExp) => assert.throws(() => beside(tar, "venture.Dockerfile", "FROM scratch\n"), (e) => e instanceof BadTar && why.test(e.message));
	bad(pack({ "app/a": "1", "venture.Dockerfile": "FROM theirs\n" }), /venture\.Dockerfile is in no folder/);
	bad(pack({ "app/a": "1", "other/b": "2" }), /other\/b is not in app/);
	bad(pack({ "app/../../a": "1" }), /is not in app/);
	bad(pack({ app: "1" }), /app is in no folder/);
	bad(pack({ "venture.Dockerfile/a": "1" }), /holds no folder/);
	bad(pack({}), /holds no folder/);
	const flipped = pack({ "app/a": "1" });
	flipped[0] = 98;
	bad(flipped, /checksum/);
	bad(pack({ "app/a": "x".repeat(2000) }).subarray(0, 1024), /ends inside a file/);
});
