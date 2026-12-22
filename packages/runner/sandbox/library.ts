// A library item's files in a sandboxed session (docs/spec/19-company-library.md#design-and-code), a command the session
// runs in its shell:
//   node "$OFFICE_LIBRARY" <lib_ id> <version> [folder]
// It asks control for the version with the run's own key, as the `library` view does, so control decides what the run's
// role may read and records the call. It writes each file under the folder, library/<slug>@v<version> beside repo/
// unless one is named, and prints the folder and what it wrote. The session holds no token of the library's.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const { OFFICE_CONTROL_URL: url, OFFICE_RUN: run, OFFICE_RUN_KEY: key, HOME: home } = process.env;
const [item, version, folder] = process.argv.slice(2);
const fail = (why: string): never => {
	process.stderr.write(`library: ${why}\n`);
	process.exit(1);
};
if (!url || !run || !key || !home) fail("this command runs in a sandboxed session");
if (!item || !version) fail('usage: node "$OFFICE_LIBRARY" <lib_ id> <version> [folder]');

const res = await fetch(`${url}/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ run, key, tool: "query", input: { view: "library", item, version, file: "*" } }) });
if (res.status !== 200) fail(`control did not answer (${res.status})`);
const a = (await res.json()) as { ok: boolean; refused?: string; message?: string; result?: { name?: string; slug: string; files: Record<string, string | null> } };
if (!a.ok || !a.result) fail(`${a.refused}: ${a.message}`);
const { slug, files } = a.result!;
const to = resolve(folder ?? join(home!, "library", `${slug}@v${version}`));
for (const [path, text] of Object.entries(files)) {
	const at = resolve(to, path);
	if (!at.startsWith(to + sep)) fail(`${path} leaves the folder`);
	if (text === null) {
		process.stdout.write(`not written, no text: ${path}\n`);
		continue;
	}
	mkdirSync(dirname(at), { recursive: true });
	writeFileSync(at, text);
	process.stdout.write(`${at}\n`);
}
