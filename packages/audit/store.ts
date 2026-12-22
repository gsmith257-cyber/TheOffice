// The audit store port: the trail's containers and the transcript container (docs/spec/17-audit-and-transcripts.md#where-
// the-records-live). A blob is created once and never overwritten. It cannot be deleted before its container's retention
// ends, nor while a legal hold is on it, and the account cannot be deleted while any blob is under retention. Azure's
// locked immutability policies enforce that in production; `fileStore` enforces the same rules for tests and the nightly
// rehearsal, and `azureStore` is the production adapter, which only the operator's Live step proves (infra/audit/).
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// The Activity Log export names its own container, insights-activity-logs (infra/audit/README.md).
export const CONTAINERS = ["accounting", "general", "insights-activity-logs", "runs"] as const;
export type Container = (typeof CONTAINERS)[number];
export type Retention = Record<Container, number>;

// The policy keys each container's retention comes from.
export function retentionOf(audit: { accounting_retention_days: number; general_retention_days: number; transcript_retention_days: number }): Retention {
	return { accounting: audit.accounting_retention_days, general: audit.general_retention_days, "insights-activity-logs": audit.general_retention_days, runs: audit.transcript_retention_days };
}

export type BlobInfo = { name: string; created_at: string; legal_hold: boolean };

// What the store refused, as Azure refuses it: the blob exists, its retention has not ended, a legal hold is on it, or
// there is no such blob.
export class Refused extends Error {
	readonly code: "exists" | "retained" | "held" | "missing";
	constructor(code: Refused["code"], message: string) {
		super(message);
		this.code = code;
	}
}

export interface BlobStore {
	create(container: Container, name: string, body: Buffer): Promise<void>;
	get(container: Container, name: string): Promise<Buffer | null>;
	// Every blob whose name starts with `prefix`, by name. A blob whose container keeps versions is listed while any version
	// of it is stored, and is held if any of them is.
	list(container: Container, prefix: string): Promise<BlobInfo[]>;
	remove(container: Container, name: string): Promise<void>;
	legalHold(container: Container, name: string, on: boolean): Promise<void>;
}

const NAME = /^[a-z0-9_-]+(\/[A-Za-z0-9_.-]+)+$/;
const DAY = 86_400_000;

// A directory per container, each blob beside a `.meta` file with its creation time and legal hold. `now` is the clock
// the store's retention runs on, so tests can age a blob. `deleteAccount` stands for deleting the storage account.
export function fileStore(dir: string, retention: Retention, now: () => Date = () => new Date()) {
	const path = (c: Container, name: string) => {
		if (!NAME.test(name)) throw new Error(`${name} is not a blob name`);
		return join(dir, c, name);
	};
	const meta = async (c: Container, name: string): Promise<{ created_at: string; legal_hold: boolean } | null> => {
		try {
			return JSON.parse(await readFile(`${path(c, name)}.meta`, "utf8"));
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw e;
		}
	};
	const retained = (c: Container, created: string) => Date.parse(created) + retention[c] * DAY > now().getTime();
	const store = {
		async create(c: Container, name: string, body: Buffer) {
			const p = path(c, name);
			await mkdir(join(p, ".."), { recursive: true });
			try {
				await writeFile(p, body, { flag: "wx" });
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Refused("exists", `${c}/${name} exists, and a blob is never overwritten`);
				throw e;
			}
			await writeFile(`${p}.meta`, JSON.stringify({ created_at: now().toISOString(), legal_hold: false }));
		},
		async get(c: Container, name: string) {
			try {
				return await readFile(path(c, name));
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw e;
			}
		},
		async list(c: Container, prefix: string) {
			const out: BlobInfo[] = [];
			const walk = async (rel: string): Promise<void> => {
				let names: string[];
				try {
					names = await readdir(join(dir, c, rel));
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
					throw e;
				}
				for (const n of names) {
					const r = rel ? `${rel}/${n}` : n;
					if (n.endsWith(".meta")) {
						const name = r.slice(0, -5);
						if (name.startsWith(prefix)) out.push({ name, ...(await meta(c, name))! });
					} else if (!n.includes(".")) await walk(r);
				}
			};
			await walk("");
			return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		},
		async remove(c: Container, name: string) {
			const m = await meta(c, name);
			if (!m) throw new Refused("missing", `${c}/${name} does not exist`);
			if (m.legal_hold) throw new Refused("held", `${c}/${name} is under a legal hold`);
			if (retained(c, m.created_at)) throw new Refused("retained", `${c}/${name} is under its ${retention[c]}-day retention`);
			await rm(path(c, name));
			await rm(`${path(c, name)}.meta`);
		},
		async legalHold(c: Container, name: string, on: boolean) {
			const m = await meta(c, name);
			if (!m) throw new Refused("missing", `${c}/${name} does not exist`);
			await writeFile(`${path(c, name)}.meta`, JSON.stringify({ ...m, legal_hold: on }));
		},
		// Deleting the storage account fails while any blob is under retention or a legal hold.
		async deleteAccount() {
			for (const c of CONTAINERS)
				for (const b of await store.list(c, ""))
					if (b.legal_hold || retained(c, b.created_at)) throw new Refused(b.legal_hold ? "held" : "retained", `the account holds ${c}/${b.name}, which is still protected`);
			await rm(dir, { recursive: true, force: true });
		},
	};
	return store;
}

export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

// Azure Blob storage through its REST API, with a Microsoft Entra token for https://storage.azure.com/ from the job's
// managed identity. From Microsoft Learn, read 11 December 2026: Put Blob with `If-None-Match: *` fails with 412 when
// the blob exists ("Specifying conditional headers for Blob service operations"); a blob version under an active
// retention policy or a legal hold cannot be deleted, and on an account with versioning an overwrite makes a new version
// ("Version-level WORM policies"); Set Blob Legal Hold is `PUT ?comp=legalhold` with `x-ms-legal-hold` ("Set Blob Legal
// Hold"). `runs` lives in the transcripts account, which keeps versions: Delete Blob without `versionid` only turns the
// current version into a previous one, and each previous version is deleted, or held, by its `versionid` ("Blob
// versioning"; "Set Blob Legal Hold", URI parameters). So on `runs` a blob is listed while any version of it is stored,
// a remove that stopped partway is finished by the next, and a hold goes on every stored version. Only the Live step in
// infra/audit/README.md proves this adapter.
// Also from Learn, read 11 December 2026: List Blobs returns `LegalHold` only when `include` names `legalhold` ("List
// Blobs", Remarks), so every list asks for it. A delete refused by a legal hold or a retention policy is 409
// BlobImmutableDueToLegalHold or BlobImmutableDueToPolicy ("Azure Blob Storage error codes"); a 403 is a missing role or
// network rule ("Troubleshoot 403 errors in Azure Blob Storage"), which no retention explains, so it is an error.
export type Fetch = (
	url: string,
	init: { method: string; headers: Record<string, string>; body?: Buffer; signal: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; arrayBuffer(): Promise<ArrayBuffer> }>;
export const STORAGE_VERSION = "2025-01-05";

// Each call, its body included, ends after `timeoutMs`, so a stalled request fails the run instead of holding it.
// `accounts` names the two audit accounts, or is one container's own URL, which then holds every name, as control's store
// of brain bundles does.
export function azureStore(f: Fetch, accounts: { audit: string; transcripts: string } | string, token: () => Promise<string>, timeoutMs = 30_000): BlobStore {
	const base = (c: Container) => (typeof accounts === "string" ? accounts : `${c === "runs" ? accounts.transcripts : accounts.audit}/${c}`);
	const call = async (method: string, url: string, extra: Record<string, string> = {}, body?: Buffer) => {
		const r = await f(url, { method, headers: { authorization: `Bearer ${await token()}`, "x-ms-version": STORAGE_VERSION, ...extra }, ...(body ? { body } : {}), signal: AbortSignal.timeout(timeoutMs) });
		return { status: r.status, text: async () => Buffer.from(await r.arrayBuffer()).toString("utf8"), bytes: async () => Buffer.from(await r.arrayBuffer()) };
	};
	const refusal = (status: number, what: string): Error =>
		status === 409 && /BlobImmutableDueToLegalHold/.test(what)
			? new Refused("held", what)
			: status === 409 && /BlobImmutableDueToPolicy/.test(what)
				? new Refused("retained", what)
				: status === 404
					? new Refused("missing", what)
					: new Error(what);
	const listRaw = async (c: Container, prefix: string, versions: boolean): Promise<{ name: string; created_at: string; legal_hold: boolean; version: string | null }[]> => {
		const out = [];
		let marker = "";
		do {
			const q = new URLSearchParams({ restype: "container", comp: "list", prefix, include: versions ? "versions,legalhold" : "legalhold", ...(marker ? { marker } : {}) });
			const r = await call("GET", `${base(c)}?${q}`);
			if (r.status !== 200) throw new Error(`List Blobs ${c}: ${r.status}`);
			const xml = await r.text();
			for (const [, blob = ""] of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g))
				out.push({
					name: /<Name>([^<]*)<\/Name>/.exec(blob)?.[1] ?? "",
					created_at: new Date(/<Creation-Time>([^<]*)<\/Creation-Time>/.exec(blob)?.[1] ?? "").toISOString(),
					legal_hold: /<LegalHold>true<\/LegalHold>/.test(blob),
					version: /<VersionId>([^<]*)<\/VersionId>/.exec(blob)?.[1] ?? null,
				});
			marker = /<NextMarker>([^<]*)<\/NextMarker>/.exec(xml)?.[1] ?? "";
		} while (marker);
		return out;
	};
	const versionsOf = async (c: Container, name: string) => (await listRaw(c, name, true)).flatMap((b) => (b.name === name && b.version ? [b.version] : []));
	return {
		async create(c, name, body) {
			const r = await call("PUT", `${base(c)}/${name}`, { "x-ms-blob-type": "BlockBlob", "if-none-match": "*", "content-type": "application/octet-stream" }, body);
			if (r.status === 412 || r.status === 409) throw new Refused("exists", `${c}/${name} exists`);
			if (r.status !== 201) throw new Error(`Put Blob ${c}/${name}: ${r.status} ${await r.text()}`);
		},
		async get(c, name) {
			const r = await call("GET", `${base(c)}/${name}`);
			if (r.status === 404) return null;
			if (r.status !== 200) throw new Error(`Get Blob ${c}/${name}: ${r.status}`);
			return r.bytes();
		},
		async list(c, prefix) {
			const out = new Map<string, BlobInfo>();
			for (const { name, created_at, legal_hold } of await listRaw(c, prefix, c === "runs")) {
				const seen = out.get(name);
				out.set(name, { name, created_at: seen && seen.created_at < created_at ? seen.created_at : created_at, legal_hold: legal_hold || (seen?.legal_hold ?? false) });
			}
			return [...out.values()];
		},
		async remove(c, name) {
			const first = await call("DELETE", `${base(c)}/${name}`);
			// On `runs`, a 404 is a remove that stopped after the current version; its previous versions are deleted below.
			if (first.status !== 202 && !(c === "runs" && first.status === 404)) throw refusal(first.status, `Delete Blob ${c}/${name}: ${first.status} ${await first.text()}`);
			if (c !== "runs") return;
			const versions = await versionsOf(c, name);
			if (first.status === 404 && !versions.length) throw new Refused("missing", `${c}/${name} has no stored version`);
			for (const v of versions) {
				const r = await call("DELETE", `${base(c)}/${name}?versionid=${encodeURIComponent(v)}`);
				if (r.status !== 202) throw refusal(r.status, `Delete Blob ${c}/${name} version ${v}: ${r.status} ${await r.text()}`);
			}
		},
		async legalHold(c, name, on) {
			const targets = c === "runs" ? (await versionsOf(c, name)).map((v) => `&versionid=${encodeURIComponent(v)}`) : [""];
			if (!targets.length) throw new Refused("missing", `${c}/${name} has no stored version`);
			for (const t of targets) {
				const r = await call("PUT", `${base(c)}/${name}?comp=legalhold${t}`, { "x-ms-legal-hold": String(on) });
				if (r.status !== 200) throw refusal(r.status, `Set Blob Legal Hold ${c}/${name}${t}: ${r.status} ${await r.text()}`);
			}
		},
	};
}
