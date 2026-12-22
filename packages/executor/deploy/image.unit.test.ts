// The ventures' image builds (docs/spec/18-venture-infrastructure.md#images, L141) over fakes of GitLab, Azure's
// registry and its storage, with the rows kept in memory. The rows' own rules are image.db.test.ts's.
//   node --test packages/executor/deploy/image.unit.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { lint } from "../../../images/images.ts";
import { ArchiveTooLarge } from "../../connectors/gitlab/gitlab.ts";
import type { BusinessId } from "../../core/ids.ts";
import { pack, read } from "../../core/tar.ts";
import { type Call, NoResponse } from "../connector.ts";
import { ArmError } from "../infra/fake.ts";
import { direct, OwnerStopped } from "../infra/send.ts";
import { FakeRegistry } from "./fake.ts";
import { BLOB_CALLS, type Builds, DOCKERFILE, type Ended, imageBuilder, LOST_MS, REGISTRY, registryOf, repositoryOf, TRIES } from "./image.ts";

const [A, B] = ["biz_01JAAAAAAAAAAAAAAAAAAAAAAA", "biz_01JBBBBBBBBBBBBBBBBBBBBBBB"] as BusinessId[] as [BusinessId, BusinessId];
const COMMIT = "c".repeat(40);
const AT = registryOf("00000000-0000-4000-8000-000000000001/rg-ventures/OfficeVentures");
const GOOD = { "package.json": JSON.stringify({ main: "./server.js" }), "server.js": "listen()", "page.html": "<p>é</p>" };

type Row = { id: string; business: BusinessId; commit: string; run: string | null; queued_at: string; state: string; ended?: Ended };
// A builder over `files` in GitLab, by business, with the fake registry, its rows, and what it called in order.
function world(o: { files?: Readonly<Record<string, Record<string, string>>>; archive?: (c: Call) => unknown; stopped?: () => boolean } = {}) {
	let now = Date.parse("2026-12-22T09:00:00Z");
	const rows: Row[] = [];
	const did: string[] = [];
	const due: { business: BusinessId; commit: string }[] = [];
	const sites = new Map<string, Record<string, string>>();
	const registry = new FakeRegistry({ token: "arm-token-a", now: () => now, sites, name: "officeventures" });
	const files = o.files ?? { [A]: GOOD, [B]: GOOD };
	const over = (business: BusinessId, commit: string, states: string[]) => rows.filter((r) => r.business === business && r.commit === commit && states.includes(r.state));
	const builds: Builds = {
		due: async () => due.filter((x) => !over(x.business, x.commit, ["queued", "running", "built", "failed"]).length),
		open: async () => rows.filter((r) => ["queued", "running"].includes(r.state)).map((r) => ({ ...r, tries: over(r.business, r.commit, ["interrupted"]).length + 1 })),
		queue: async (business, commit) => {
			did.push("queue");
			rows.push({ id: String(rows.length + 1), business, commit, run: null, queued_at: new Date(now).toISOString(), state: "queued" });
			return String(rows.length);
		},
		running: async (id, run) => void Object.assign(rows[Number(id) - 1]!, { state: "running", run }),
		end: async (id, ended) => void Object.assign(rows[Number(id) - 1]!, { state: ended.state, ended }),
	};
	const recorded: string[] = [];
	const send = direct(REGISTRY, registry, { credential: () => "arm-token-a", stopped: o.stopped ?? (() => false), record: async (_, c) => void recorded.push(c.operation) });
	let fault: ((c: Call) => unknown) | null = null;
	const minute = imageBuilder({
		at: AT,
		registry: async (c) => {
			did.push(c.operation);
			const got = fault?.(c);
			return got === undefined ? send(c) : got;
		},
		gitlab: async (c) => {
			assert.equal(c.operation, "repository.archive");
			assert.equal(c.query.sha, COMMIT);
			if (o.archive) return o.archive(c);
			const business = [A, B].find((b) => String(c.params.project).endsWith(b.toLowerCase()))!;
			return pack(Object.fromEntries(Object.entries(files[business]!).map(([path, body]) => [`venture-${COMMIT}-${COMMIT}/${path}`, body])));
		},
		blobs: { put: async (url, body) => (did.push("put"), registry.blobs.put(url, body)), tail: registry.blobs.tail },
		recordBlob: async (operation, host) => void recorded.push(`${operation} ${host}`),
		builds,
		now: () => now,
	});
	return { rows, did, due, sites, registry, recorded, minute, advance: (ms: number) => (now += ms), fail: (f: typeof fault) => (fault = f) };
}
const ended = (r: Row | undefined) => [r?.state, r?.ended];

test("a green commit is packed with the company's Dockerfile beside its folder, uploaded, scheduled and read until it is an image by digest", async () => {
	const w = world();
	w.due.push({ business: A, commit: COMMIT });
	assert.deepEqual(await w.minute(true), []);
	assert.deepEqual(w.did, ["source.upload_url", "put", "queue", "runs.schedule", "runs.get"], "the row is committed before the build is asked for");
	assert.deepEqual(w.recorded, ["source.upload_url", `${BLOB_CALLS[0]} acrstorage.blob.core.windows.net`, "runs.schedule", "runs.get"], "each call is recorded before it is sent, and none with the signed query");
	// The upload: the repository's files in one folder, and the company's Dockerfile, not the repository's, at the root.
	const { entries } = read(gunzipSync([...w.registry.sources.values()][0]!));
	const root = `venture-${COMMIT}-${COMMIT}`;
	assert.deepEqual(entries.map((e) => e.path), [...Object.keys(GOOD).map((f) => `${root}/${f}`), DOCKERFILE]);
	assert.equal(entries.at(-1)!.body.toString(), readFileSync(new URL("./venture.Dockerfile", import.meta.url), "utf8"));
	const body = w.registry.received.find((r) => r.path.endsWith("/scheduleRun"))!.body;
	assert.deepEqual(body, {
		type: "DockerBuildRequest", imageNames: [`ventures/${A.toLowerCase()}:${COMMIT}`], isPushEnabled: true, noCache: false, dockerFilePath: DOCKERFILE,
		arguments: [{ name: "SOURCE", value: root, isSecret: false }, { name: "REVISION", value: COMMIT, isSecret: false }], timeout: 1_800, platform: { os: "Linux", architecture: "amd64" }, sourceLocation: "source/1.tar.gz",
		credentials: { sourceRegistry: { identity: "[caller]" } },
	});
	assert.deepEqual([w.rows[0]!.state, w.rows[0]!.run], ["running", "ca1"]);
	// Azure still builds: nothing changes and nothing new starts. A stopped GitLab does not keep a build from being read.
	assert.deepEqual(await w.minute(true), []);
	w.advance(w.registry.buildMs);
	assert.deepEqual(await w.minute(false), []);
	const image = [...w.sites.keys()][0]!;
	assert.match(image, new RegExp(`^officeventures\\.azurecr\\.io/ventures/${A.toLowerCase()}@sha256:[0-9a-f]{64}$`));
	assert.deepEqual(ended(w.rows[0]), ["built", { state: "built", image }]);
	assert.deepEqual(await w.minute(true), []);
	assert.equal(w.registry.runs.size, 1, "a built commit is not built again");
});

test("while GitLab is stopped no build starts", async () => {
	const w = world();
	w.due.push({ business: A, commit: COMMIT });
	assert.deepEqual(await w.minute(false), []);
	assert.deepEqual([w.did, w.rows], [[], []]);
});

test("a build that fails keeps the end of its log, with no terminal codes, and one whose log cannot be read says so", async () => {
	const w = world({ files: { [A]: { "package.json": JSON.stringify({ main: "gone.js" }) }, [B]: { "page.html": "x" } } });
	w.due.push({ business: A, commit: COMMIT }, { business: B, commit: COMMIT });
	await w.minute(true);
	w.advance(w.registry.buildMs);
	w.registry.runs.get("ca2")!.log = `${"x".repeat(9_000)}\u0000\u001b[0;31mthe end\u001b[0m\n`;
	assert.deepEqual(await w.minute(true), []);
	assert.deepEqual(ended(w.rows[0]), ["failed", { state: "failed", detail: "Run ca1 ended Failed: failed to run step ID: build: exit status 1. The end of its log:\nStep 1/20 : FROM base\nerror package.json's main names no file: gone.js" }]);
	const detail = (w.rows[1]!.ended as { detail: string }).detail;
	assert.ok(detail.endsWith("xthe end") && detail.length <= 4_000 && detail.length > 3_000, `${detail.length}`);
	assert.ok(w.recorded.includes(`${BLOB_CALLS[1]} acrstorage.blob.core.windows.net`));
	// A commit whose build failed is built no more.
	await w.minute(true);
	assert.equal(w.registry.runs.size, 2);

	const x = world({ files: { [A]: {} , [B]: GOOD } });
	x.due.push({ business: B, commit: COMMIT });
	await x.minute(true);
	x.registry.runs.get("ca1")!.status = "Timeout";
	x.fail((c) => (c.operation === "runs.log_url" ? { logLink: "https://example.com/log?sig=s" } : undefined));
	assert.deepEqual(await x.minute(true), []);
	assert.deepEqual(ended(x.rows[0]), ["failed", { state: "failed", detail: "Run ca1 ended Timeout. The end of its log:\nThe log could not be read: Azure named no *.blob.core.windows.net address for the file, but https://example.com" }]);
});

test("a build that Azure ends without a verdict, or loses, is tried again, and the third ends the commit as failed", async () => {
	for (const lose of ["Canceled", "Error", "gone", "no image"]) {
		const w = world();
		w.due.push({ business: A, commit: COMMIT });
		for (let i = 1; i <= TRIES; i++) {
			assert.deepEqual(await w.minute(true), []);
			const run = w.registry.runs.get(`ca${i}`)!;
			if (lose === "gone") w.fail((c) => (c.operation === "runs.get" ? Promise.reject(new ArmError(404, "RunNotFound")) : undefined));
			else if (lose === "no image") run.repository = "ventures/another";
			else run.status = lose;
			w.advance(w.registry.buildMs);
			assert.deepEqual(await w.minute(false), []);
			w.fail(null);
			assert.equal(w.rows[i - 1]!.state, i < TRIES ? "interrupted" : "failed", `${lose} ${i}`);
		}
		assert.match((w.rows[TRIES - 1]!.ended as { detail: string }).detail, /^Azure finished none of 3 builds of this commit\. The last one: /);
		await w.minute(true);
		assert.equal(w.rows.length, TRIES, `${lose}: no fourth build`);
	}
});

test("a schedule whose answer is lost is one build, given up after ten minutes, and one Azure refuses is not held against the commit", async () => {
	const w = world();
	w.due.push({ business: A, commit: COMMIT });
	w.fail((c) => (c.operation === "runs.schedule" ? Promise.reject(new NoResponse("arm: no answer")) : undefined));
	assert.deepEqual(await w.minute(true), [{ business: A, reason: "arm: no answer" }]);
	w.fail(null);
	assert.deepEqual(await w.minute(true), []);
	assert.deepEqual([w.rows.length, w.rows[0]!.state], [1, "queued"], "no second build beside one that may run");
	w.advance(LOST_MS);
	await w.minute(false);
	assert.deepEqual(ended(w.rows[0]), ["interrupted", { state: "interrupted", detail: "Azure's answer to its start was lost." }]);

	const x = world();
	x.due.push({ business: A, commit: COMMIT });
	x.registry.refuse = 403;
	assert.match((await x.minute(true))[0]!.reason, /403/);
	assert.equal(x.rows[0]!.state, "refused");
	assert.match((x.rows[0]!.ended as { detail: string }).detail, /^Azure took no build: .*AuthorizationFailed/);
	// A failure of Azure's own says nothing about whether the build started.
	const y = world();
	y.due.push({ business: A, commit: COMMIT });
	y.registry.refuse = 503;
	await y.minute(true);
	assert.equal(y.rows[0]!.state, "queued");
});

test("a source that is too large or no archive fails its commit, and a GitLab that does not answer fails nothing", async () => {
	for (const [archive, detail] of [
		[() => Promise.reject(new ArchiveTooLarge("the commit's files are over 64 bytes")), /^The source could not be packed: the commit's files are over 64 bytes$/],
		[() => pack({ "loose.txt": "x" }), /^The source could not be packed: loose\.txt is in no folder$/],
	] as const) {
		const w = world({ archive });
		w.due.push({ business: A, commit: COMMIT });
		assert.deepEqual(await w.minute(true), []);
		assert.equal(w.rows[0]!.state, "failed");
		assert.match((w.rows[0]!.ended as { detail: string }).detail, detail);
		assert.equal(w.registry.received.length, 0, "nothing is uploaded");
	}
	const w = world({ archive: (c) => (String(c.params.project).endsWith(A.toLowerCase()) ? Promise.reject(new NoResponse("gitlab: no answer")) : pack({ "v/package.json": GOOD["package.json"], "v/server.js": "x" })) });
	w.due.push({ business: A, commit: COMMIT }, { business: B, commit: COMMIT });
	assert.deepEqual(await w.minute(true), [{ business: A, reason: "gitlab: no answer" }]);
	assert.deepEqual(w.rows.map((r) => [r.business, r.state]), [[B, "running"]], "the other venture's build goes on");
});

test("an owner stop starts no build, reads none, and is no failure", async () => {
	let stopped = true;
	const w = world({ stopped: () => stopped });
	w.due.push({ business: A, commit: COMMIT }, { business: B, commit: COMMIT });
	assert.deepEqual(await w.minute(true), []);
	assert.deepEqual([w.rows, w.did], [[], ["source.upload_url"]], "the first call is refused, and the minute ends there");
	stopped = false;
	await w.minute(true);
	assert.equal(w.rows.length, 2);
	w.did.length = 0;
	w.fail(() => Promise.reject(new OwnerStopped("stopped")));
	assert.deepEqual(await w.minute(true), []);
	assert.deepEqual([w.did, w.rows.map((r) => r.state)], [["runs.get"], ["running", "running"]]);
});

test("the setting names a subscription, a group and a registry, and each venture has its own repository under ventures/", () => {
	assert.deepEqual(AT, { subscription: "00000000-0000-4000-8000-000000000001", group: "rg-ventures", registry: "officeventures" });
	for (const bad of ["", "rg/reg", "00000000-0000-4000-8000-000000000001/rg", "00000000-0000-4000-8000-000000000001/rg/reg.azurecr.io", "00000000-0000-4000-8000-000000000001/rg/a-b-c-d", "x/../y/registry"]) assert.throws(() => registryOf(bad), /VENTURE_REGISTRY is/, bad);
	assert.equal(repositoryOf(A), `ventures/${A.toLowerCase()}`);
});

test("the ventures' Dockerfile passes the company's own image lint, uses nothing the registry's builder lacks, and runs the app as no root", () => {
	const text = readFileSync(new URL("./venture.Dockerfile", import.meta.url), "utf8");
	assert.deepEqual(lint(text), []);
	assert.doesNotMatch(text.replace(/^#(?! *syntax=).*$/gm, ""), /--mount|--chmod|<<|syntax=/);
	assert.match(text, /^ARG SOURCE\nCOPY \$\{SOURCE\}\/ \.\/$/m);
	assert.match(text, /^USER 65532:65532$/m);
	assert.match(text, /^CMD \["node", "\."\]$/m);
	assert.equal(/NODE_VERSION=(\S+)/.exec(text)?.[1], /NODE_VERSION=(\S+)/.exec(readFileSync(new URL("../../../images/office.Dockerfile", import.meta.url), "utf8"))?.[1], "the office image's Node");
});
