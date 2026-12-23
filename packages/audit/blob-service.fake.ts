// A Blob service for azureStore's tests that answers as Microsoft Learn documents it (read 11 December 2026). `runs` keeps
// versions, as the transcripts account does ("Blob versioning"): Put Blob makes the current version, Delete Blob without
// `versionid` turns the current version into a previous one, and Delete Blob with `versionid` removes that version.
// List Blobs returns previous versions only when `include` names versions, and <LegalHold> only when it names legalhold
// ("List Blobs", Remarks). Deleting a held version is 409 BlobImmutableDueToLegalHold.
// `deleteAs` answers every other delete with that status and error code. `stallVersionDelete` makes the first delete of a
// previous version time out, as a stalled request does.
import { azureStore, type Fetch } from "./store.ts";

type Version = { id: string; current: boolean; hold: boolean };

export function fakeBlobService(opts: { deleteAs?: [number, string]; stallVersionDelete?: boolean } = {}) {
	const blobs = new Map<string, Version[]>();
	const lists: string[] = [];
	let stall = opts.stallVersionDelete ?? false;
	let made = 0;
	const answer = (status: number, body = "") => ({ status, headers: { get: () => null }, arrayBuffer: async () => new Uint8Array(Buffer.from(body)).buffer });
	const f: Fetch = async (url, init) => {
		const u = new URL(url);
		const key = u.pathname.slice(1);
		const versioned = key.startsWith("runs/");
		const vs = blobs.get(key) ?? [];
		const vid = u.searchParams.get("versionid");
		const target = vid ? vs.find((v) => v.id === vid) : vs.find((v) => v.current);
		if (init.method === "PUT" && u.searchParams.get("comp") === "legalhold") {
			if (!target) return answer(404, "<Error><Code>BlobNotFound</Code></Error>");
			target.hold = init.headers["x-ms-legal-hold"] === "true";
			return answer(200);
		}
		if (init.method === "PUT") {
			if (vs.some((v) => v.current)) return answer(412);
			blobs.set(key, [...vs, { id: `2026-11-02T00:00:00.${String(++made).padStart(7, "0")}Z`, current: true, hold: false }]);
			return answer(201);
		}
		if (init.method === "GET" && u.searchParams.get("comp") === "list") {
			lists.push(u.search);
			const include = (u.searchParams.get("include") ?? "").split(",");
			const at = `${key}/${u.searchParams.get("prefix") ?? ""}`;
			const xml = [...blobs]
				.filter(([k]) => k.startsWith(at))
				.flatMap(([k, list]) =>
					list
						.filter((v) => v.current || include.includes("versions"))
						.map(
							(v) =>
								`<Blob><Name>${k.slice(key.length + 1)}</Name>${include.includes("versions") ? `<VersionId>${v.id}</VersionId>${v.current ? "<IsCurrentVersion>true</IsCurrentVersion>" : ""}` : ""}<Properties><Creation-Time>Mon, 02 Nov 2026 00:00:00 GMT</Creation-Time>${include.includes("legalhold") ? `<LegalHold>${v.hold}</LegalHold>` : ""}</Properties></Blob>`,
						),
				)
				.join("");
			return answer(200, `<EnumerationResults><Blobs>${xml}</Blobs><NextMarker /></EnumerationResults>`);
		}
		if (init.method === "DELETE") {
			if (!target) return answer(404, "<Error><Code>BlobNotFound</Code></Error>");
			if (target.hold) return answer(409, "<Error><Code>BlobImmutableDueToLegalHold</Code></Error>");
			if (opts.deleteAs) return answer(opts.deleteAs[0], `<Error><Code>${opts.deleteAs[1]}</Code></Error>`);
			if (vid && stall) {
				stall = false;
				throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
			}
			if (versioned && !vid) target.current = false;
			else blobs.set(key, vs.filter((v) => v !== target));
			if (!blobs.get(key)?.length) blobs.delete(key);
			return answer(202);
		}
		return answer(400);
	};
	return {
		store: azureStore(f, { audit: "https://audit.example", transcripts: "https://transcripts.example" }, async () => "token"),
		lists,
		fetch: f,
		// The versions the service still stores under `container/name`.
		versions: (container: string, name: string) => (blobs.get(`${container}/${name}`) ?? []).map((v) => ({ ...v })),
	};
}
