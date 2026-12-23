// The HTTPS transport to the internal GitLab (build plan PR-12h) against a local fake server: node:http on a port the
// OS assigns, reached through an agent that opens a plain socket to it, so nothing leaves the machine and no
// certificate is needed. The request still goes through https.request with the URL urlOf builds, so the server sees the
// internal GitLab's host header. TLS itself, and the live instance, are the operator's (docs/runbooks/gitlab.md).
import assert from "node:assert/strict";
import { Agent, createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { after, before, test } from "node:test";
import { parseManifest } from "../../core/connector/manifest.ts";
import { type BusinessId, newId } from "../../core/ids.ts";
import { type Credential, credentialProblem } from "../../executor/credential.ts";
import { errorStatus, NoResponse, requestFor, urlOf } from "../../executor/connector.ts";
import { ciCalls } from "../../executor/deploy/ci.ts";
import { direct } from "../../executor/infra/send.ts";
import { ArchiveTooLarge, calls, GitLabError, gitlab, HOST, LIBRARY_SECRET, libraryCalls, MANIFEST, projectPath } from "./gitlab.ts";
import { gitlabTransport } from "./transport.ts";

const NOW = Date.parse("2026-12-11T09:00:00Z");
const BIZ = newId("business") as BusinessId;
const CA = "-----BEGIN CERTIFICATE-----\nfake company CA\n-----END CERTIFICATE-----\n";
// The vault's automation secret for the platform scope: a fake, never a real token.
const VAULT: Credential = { ref: "kv-office-tools/gitlab-automation", environment: "production", secret: "fake-automation-a" };

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };
const seen: Seen[] = [];
// What the server does with the next request to a path: answer with a status and a body, or drop the connection.
const answers = new Map<string, (res: ServerResponse) => void>();
const server = createServer((req, res) => {
	let body = "";
	req.setEncoding("utf8");
	req.on("data", (c: string) => (body += c));
	req.on("end", () => {
		seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
		const answer = answers.get(new URL(req.url ?? "/", "http://x").pathname);
		if (answer) answer(res);
		else res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "404 Not Found" }));
	});
});
const json = (status: number, body: unknown) => (res: ServerResponse) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

let transport: ReturnType<typeof gitlabTransport>;
let agent: Agent;
before(async () => {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	// https.request accepts only an agent for https:, so this plain one says it is, and connects to the fake server.
	agent = Object.assign(new Agent(), { protocol: "https:", createConnection: () => connect(port, "127.0.0.1") });
	transport = gitlabTransport({ ca: CA, agent, timeoutMs: 1_000 });
});
after(() => new Promise<void>((r) => server.close(() => r())));

const parsed = parseManifest(MANIFEST);
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const manifest = parsed.value;
let vaultReads = 0;
// The executor's vault seam: the secret its scope holds, refused when it is tagged for another environment (G-26).
const fromVault = async () => {
	vaultReads++;
	const problem = credentialProblem(VAULT, "production");
	if (problem) throw new Error(problem);
	return VAULT.secret;
};
const send = () => direct(manifest, transport, { credential: fromVault, stopped: () => false, check: gitlab({ now: () => NOW }).check });

test("a token mint goes to the URL urlOf builds, with the vault's secret as GitLab's token header and the body as JSON, once", async () => {
	seen.length = 0;
	const minted = { id: 41, name: "sandbox-a", scopes: ["read_repository", "write_repository"], access_level: 30, expires_at: "2026-12-14", token: "fake-sandbox-a" };
	const path = `/api/v4/projects/${encodeURIComponent(projectPath(BIZ))}/access_tokens`;
	answers.set(path, json(201, minted));
	const call = calls.sandboxToken(BIZ, "sandbox-a", "2026-12-14");
	assert.deepEqual(await send()(call), minted);
	const built = requestFor(manifest, call, VAULT.secret);
	const url = new URL(urlOf(built));
	assert.equal(seen.length, 1, "sent once");
	assert.deepEqual(
		[seen[0]!.method, seen[0]!.url, seen[0]!.headers.host, seen[0]!.headers["private-token"], seen[0]!.headers["content-type"]],
		["POST", url.pathname + url.search, HOST, "fake-automation-a", "application/json"],
	);
	assert.deepEqual(JSON.parse(seen[0]!.body), built.body);
	assert.ok(vaultReads > 0, "the token came from the vault seam");
	assert.equal(seen[0]!.headers.authorization, undefined, "GitLab's token header only");
});

test("a read carries the manifest's fixed query key and its own, as urlOf orders them, and no body or content type", async () => {
	seen.length = 0;
	answers.set(`/api/v4/projects/${encodeURIComponent(projectPath(BIZ))}/jobs`, json(200, [{ id: 7, status: "pending", pipeline: { id: 3, project_id: 12 } }]));
	const call = calls.jobs(BIZ, "pending");
	assert.deepEqual(await send()(call), [{ id: 7, status: "pending", pipeline: { id: 3, project_id: 12 } }]);
	const url = new URL(urlOf(requestFor(manifest, call, VAULT.secret)));
	assert.equal(url.search, "?per_page=100&scope=pending");
	assert.deepEqual([seen[0]!.method, seen[0]!.url, seen[0]!.headers["content-type"], seen[0]!.body], ["GET", url.pathname + url.search, undefined, ""]);
});

test("an answer outside 2xx throws GitLabError with its HTTP status and GitLab's error code, which the executor reads as refused", async () => {
	const path = "/api/v4/version";
	for (const [status, body, code] of [
		// A redirect is no answer from the API: the transport follows none, and a write it sent did not happen there.
		[302, "", null],
		[403, JSON.stringify({ error: "insufficient_scope", error_description: "The request requires higher privileges than provided by the access token.", scope: "read_api" }), "insufficient_scope"],
		[404, JSON.stringify({ message: "404 Project Not Found" }), null],
		[502, "<html><body>Bad Gateway</body></html>", null],
	] as const) {
		answers.set(path, (res) => res.writeHead(status).end(body));
		const e = await send()(calls.version()).then(
			() => assert.fail(`a ${status} resolved`),
			(x: unknown) => x,
		);
		assert.ok(e instanceof GitLabError, `${status}`);
		assert.deepEqual({ status: e.status, code: e.code }, { status, code });
		assert.equal(errorStatus(e), status);
	}
});

test("L139: a library file is its own text, a JSON file's included, and never GitLab's answer parsed", async () => {
	const library = direct(manifest, transport, { credential: async () => ({ ref: LIBRARY_SECRET, secret: "fake-library-a" }), stopped: () => false, check: gitlab({ now: () => NOW }).check });
	const files = { "package.json": '{\n\t"name": "kit"\n}\n', "src/app.css": "p {}\n", "empty.txt": "", "null.txt": "null" };
	for (const [path, text] of Object.entries(files)) {
		answers.set(`/api/v4/projects/${encodeURIComponent("library/kit")}/repository/files/${encodeURIComponent(path)}/raw`, (res) => res.writeHead(200, { "content-type": "text/plain" }).end(text));
		assert.equal(await library(libraryCalls.file("kit", "a".repeat(40), path)), text, path);
	}
});

test("L141: a commit's archive is its own bytes, one over the limit is refused by name, and an error is GitLab's", async () => {
	const path = `/api/v4/projects/${encodeURIComponent(projectPath(BIZ))}/repository/archive.tar`;
	const get = (archiveLimit?: number) =>
		direct(manifest, gitlabTransport({ ca: CA, agent, timeoutMs: 1_000, ...(archiveLimit === undefined ? {} : { archiveLimit }) }), { credential: fromVault, stopped: () => false, check: gitlab({ now: () => NOW }).check })(ciCalls.archive(BIZ, "a".repeat(40)));
	const bytes = Buffer.from([0, 255, 254, 10, 123, 125, 0xc3, 0x28]);
	answers.set(path, (res) => res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes));
	assert.deepEqual(await get(), bytes);
	assert.equal(seen.at(-1)!.url, `${path}?sha=${"a".repeat(40)}`);
	assert.deepEqual(await get(bytes.length), bytes);
	await assert.rejects(get(bytes.length - 1), ArchiveTooLarge);
	answers.set(path, (res) => res.writeHead(404).end(JSON.stringify({ message: "404 Tree Not Found" })));
	await assert.rejects(get(), (e: unknown) => e instanceof GitLabError && e.status === 404);
});

test("a dropped connection or an answer that never comes is NoResponse, after one request", async () => {
	const path = "/api/v4/version";
	for (const fault of [(res: ServerResponse) => res.socket?.destroy(), () => undefined]) {
		seen.length = 0;
		answers.set(path, fault);
		await assert.rejects(send()(calls.version()), NoResponse);
		assert.equal(seen.length, 1, "never sent again");
	}
});
