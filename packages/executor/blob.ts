// The two files the executor exchanges with Azure's own storage for a container build (docs/spec/18-venture-
// infrastructure.md#images): the source it uploads and the log it reads. Resource Manager answers each with a URL signed
// for that one file, so a request carries no credential of ours. The account's name varies by region, so the URL is held
// to Azure's blob hosts here instead of in a manifest, and it is never logged: its query is the signature.
import { NoResponse } from "./connector.ts";

export const BLOB_HOSTS = "*.blob.core.windows.net";
const BLOB_HOST = /^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/;

export type Blobs = {
	put(url: string, body: Buffer): Promise<void>;
	// The end of a text file, `keep` bytes at most.
	tail(url: string, keep: number): Promise<string>;
};

export function blobUrl(url: unknown): URL {
	const u = typeof url === "string" && URL.canParse(url) ? new URL(url) : null;
	if (!u || u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "" || !BLOB_HOST.test(u.hostname)) throw new Error(`Azure named no ${BLOB_HOSTS} address for the file${u ? `, but ${u.protocol}//${u.host}` : ""}`);
	return u;
}

export function azureBlobs(o: { fetchFn?: typeof fetch; timeoutMs?: number } = {}): Blobs {
	const fetchFn = o.fetchFn ?? fetch;
	const send = async (url: string, init: RequestInit): Promise<Response> => {
		const u = blobUrl(url);
		let res: Response;
		try {
			res = await fetchFn(u.href, { ...init, redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 120_000) });
		} catch (e) {
			throw new NoResponse(`blob: no answer to ${init.method} on ${u.host}: ${(e as Error).name}`);
		}
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			throw new Error(`blob: ${res.status} to ${init.method} on ${u.host}`);
		}
		return res;
	};
	return {
		async put(url, body) {
			await (await send(url, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob", "content-type": "application/octet-stream" }, body: new Uint8Array(body) })).body?.cancel();
		},
		async tail(url, keep) {
			const res = await send(url, { method: "GET" });
			let end = Buffer.alloc(0);
			for await (const chunk of res.body ?? []) end = Buffer.from(Buffer.concat([end, chunk as Uint8Array]).subarray(-keep));
			return end.toString("utf8");
		},
	};
}
