// The transport of a container build's two files (docs/spec/18-venture-infrastructure.md#images, L141), over a fetch the
// tests answer: only Azure's blob hosts, no credential, no redirect, and no signed query in an error.
//   node --test packages/executor/blob.unit.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { azureBlobs, blobUrl } from "./blob.ts";
import { NoResponse } from "./connector.ts";

const URL_A = "https://acrtaskprodeus2.blob.core.windows.net/source/a.tar.gz?sv=2026-01-01&sig=signed-secret";
type Sent = { url: string; init: RequestInit };
function over(answer: () => Response | Promise<Response>) {
	const sent: Sent[] = [];
	return { sent, blobs: azureBlobs({ fetchFn: (async (url, init) => (sent.push({ url: String(url), init: init! }), answer())) as typeof fetch }) };
}

test("only an https address of Azure's blob hosts is a build's file, with no login or port in it", async () => {
	assert.equal(blobUrl(URL_A).href, URL_A);
	const { sent, blobs } = over(() => new Response("x"));
	for (const url of [
		"http://a1234.blob.core.windows.net/x", "https://a1234.blob.core.windows.net:444/x", "https://a1234.blob.core.windows.net.example.com/x", "https://example.com/a1234.blob.core.windows.net", "https://blob.core.windows.net/x",
		"https://a.b.blob.core.windows.net/x", Object.assign(new URL(URL_A), { username: "user" }).href, "https://169.254.169.254/x", "", null, 7,
	]) {
		assert.throws(() => blobUrl(url), /Azure named no \*\.blob\.core\.windows\.net address/, String(url));
		await assert.rejects(blobs.put(url as string, Buffer.from("x")), /Azure named no/);
	}
	assert.equal(sent.length, 0);
});

test("a source is put as one block blob with no credential, and follows no redirect", async () => {
	const { sent, blobs } = over(() => new Response(null, { status: 201 }));
	await blobs.put(URL_A, Buffer.from([1, 2, 255]));
	assert.equal(sent[0]!.url, URL_A);
	assert.deepEqual([sent[0]!.init.method, sent[0]!.init.redirect, [...(sent[0]!.init.body as Uint8Array)]], ["PUT", "error", [1, 2, 255]]);
	const headers = new Headers(sent[0]!.init.headers);
	assert.deepEqual([headers.get("x-ms-blob-type"), headers.get("authorization")], ["BlockBlob", null]);
});

test("a log's end is read, never all of a long one", async () => {
	const chunk = "0123456789".repeat(100);
	const { blobs } = over(() => new Response(new ReadableStream({ start: (c) => (Array.from({ length: 50 }, () => c.enqueue(new TextEncoder().encode(chunk))), c.enqueue(new TextEncoder().encode("the end")), c.close()) })));
	assert.equal(await blobs.tail(URL_A, 10), "789the end");
	assert.equal(await over(() => new Response("short")).blobs.tail(URL_A, 10), "short");
});

test("a refused or a lost request says so without the signed query", async () => {
	const e = await over(() => new Response("denied", { status: 403 })).blobs.put(URL_A, Buffer.from("x")).then(() => assert.fail("resolved"), (x: Error) => x);
	assert.match(e.message, /^blob: 403 to PUT on acrtaskprodeus2\.blob\.core\.windows\.net$/);
	const lost = await over(() => Promise.reject(new TypeError(`fetch failed for ${URL_A}`))).blobs.tail(URL_A, 10).then(() => assert.fail("resolved"), (x: Error) => x);
	assert.ok(lost instanceof NoResponse);
	assert.doesNotMatch(`${e.message}${lost.message}`, /signed-secret/);
});
