// The ventures' container images (docs/spec/18-venture-infrastructure.md#images, lead decision L141). On control's
// dispatch minute the executor builds each venture's newest CI-green commit in the company's Azure Container Registry,
// as a quick build: it reads the commit's archive from the internal GitLab, adds the company's Dockerfile beside the
// repository's folder, uploads both to the address Azure answers, and schedules the run. Each later minute reads the
// open runs. A run that built ends with the image by its digest, which a preview and a release of that commit then use.
//
// No agent, CI job or venture app holds a credential that writes to the registry: the run pushes as the executor's
// identity, the caller. The Dockerfile is never the repository's, so a repository can neither pick another base image
// nor copy from another venture's.
//
// The calls are Microsoft's own client's (@azure/arm-containerregistrytasks 1.0.0-alpha.20260216.1, read 22 December
// 2026), and the pack is what its CLI's `az acr build` does: the Dockerfile goes in at the tar's root, and the tar to a
// signed blob URL.
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { ArchiveTooLarge } from "../../connectors/gitlab/gitlab.ts";
import type { BusinessId } from "../../core/ids.ts";
import { BadTar, beside } from "../../core/tar.ts";
import { type Blobs, blobUrl } from "../blob.ts";
import { errorStatus } from "../connector.ts";
import { manifestOf, OwnerStopped, type Send } from "../infra/send.ts";
import { ciCalls } from "./ci.ts";

export const REGISTRY = manifestOf("../deploy/registry.json");
export const DOCKERFILE = "venture.Dockerfile";
// A build's two calls outside Resource Manager, to Azure's storage, as its provider.called rows name them (blob.ts).
export const BLOB_CALLS = ["source.upload", "log.read"] as const;
const DOCKERFILE_TEXT = readFileSync(new URL("./venture.Dockerfile", import.meta.url), "utf8");

// The ventures' registry, `<subscription id>/<resource group>/<registry>` in the executor's VENTURE_REGISTRY.
export type RegistryRef = { subscription: string; group: string; registry: string };
export function registryOf(setting: string): RegistryRef {
	const m = /^([0-9a-f-]{36})\/([\w().-]{1,90})\/([a-z0-9]{5,50})$/i.exec(setting);
	if (!m) throw new Error(`VENTURE_REGISTRY is <subscription id>/<resource group>/<registry>, not ${JSON.stringify(setting)}`);
	return { subscription: m[1]!, group: m[2]!, registry: m[3]!.toLowerCase() };
}
// Each venture's repository in it, which its pull identity and the executor's role are limited to by the prefix.
export const REPOSITORIES = "ventures/";
export const repositoryOf = (business: BusinessId): string => `${REPOSITORIES}${business.toLowerCase()}`;

// One build as image_build holds it (0077): `tries` counts this one and the commit's earlier interrupted ones.
export type OpenBuild = { id: string; business: BusinessId; commit: string; run: string | null; queued_at: string; tries: number };
export type Ended = { state: "built"; image: string } | { state: "failed" | "interrupted" | "refused"; detail: string };
export type Builds = {
	// Each venture's newest CI-green commit that has no build now, none with a verdict, and none Azure refused lately.
	due(): Promise<{ business: BusinessId; commit: string }[]>;
	open(): Promise<OpenBuild[]>;
	queue(business: BusinessId, commit: string): Promise<string>;
	running(id: string, run: string): Promise<void>;
	end(id: string, ended: Ended): Promise<void>;
};

// A build that Azure ended without a verdict is tried again, three times in all.
export const TRIES = 3;
// A build whose start got no answer is given up after ten minutes, and one Azure refused is asked for again after ten.
export const LOST_MS = 10 * 60_000;
const TIMEOUT_SECONDS = 1_800;
const LOG_BYTES = 3_500;
const zip = promisify(gzip);
// What a log or an error may keep: no terminal codes, and nothing Postgres refuses.
const plain = (s: string): string => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/[^\t\n\x20-\x7e\u00a0-\uffff]|[\ud800-\udfff]/g, "").trim();

type Run = { name?: unknown; properties?: { runId?: unknown; status?: unknown; runErrorMessage?: unknown; outputImages?: { registry?: unknown; repository?: unknown; digest?: unknown }[] } };

export function imageBuilder(cfg: { at: RegistryRef; registry: Send; gitlab: Send; blobs: Blobs; recordBlob: (operation: (typeof BLOB_CALLS)[number], host: string) => Promise<void>; builds: Builds; now: () => number }) {
	const call = (operation: string, more: Readonly<Record<string, string>> = {}, body: Readonly<Record<string, unknown>> | null = null, key: string | null = null) => cfg.registry({ operation, params: { ...cfg.at, ...more }, query: {}, body, key });
	const host = new RegExp(`^${cfg.at.registry}(-[a-z0-9]+)?\\.azurecr\\.io$`);

	// The image a run pushed, held to this registry, the venture's own repository and a digest, or null.
	function imageOf(b: OpenBuild, run: Run): string | null {
		const image = run.properties?.outputImages?.[0];
		const registry = String(image?.registry ?? "").toLowerCase();
		return host.test(registry) && image?.repository === repositoryOf(b.business) && /^sha256:[0-9a-f]{64}$/.test(String(image.digest)) ? `${registry}/${image.repository}@${String(image.digest)}` : null;
	}

	async function start(business: BusinessId, commit: string): Promise<void> {
		let source: { folder: string; tar: Buffer };
		try {
			const archive = await cfg.gitlab(ciCalls.archive(business, commit));
			if (!Buffer.isBuffer(archive)) throw new Error("GitLab's archive is no file");
			source = beside(archive, DOCKERFILE, DOCKERFILE_TEXT);
		} catch (e) {
			// The commit itself cannot be built, however often it is asked for.
			if (!(e instanceof ArchiveTooLarge || e instanceof BadTar)) throw e;
			return cfg.builds.end(await cfg.builds.queue(business, commit), { state: "failed", detail: `The source could not be packed: ${plain(e.message)}` });
		}
		const upload = (await call("source.upload_url")) as { uploadUrl?: unknown; relativePath?: unknown } | null;
		const { host: storage, href } = blobUrl(upload?.uploadUrl);
		if (typeof upload?.relativePath !== "string" || !upload.relativePath) throw new Error("Azure named no place for the source it signed an upload for");
		await cfg.recordBlob("source.upload", storage);
		await cfg.blobs.put(href, await zip(source.tar));
		// The row is committed before the call that starts the build, so a build whose answer is lost is still counted.
		const id = await cfg.builds.queue(business, commit);
		const body = {
			type: "DockerBuildRequest",
			imageNames: [`${repositoryOf(business)}:${commit}`],
			isPushEnabled: true,
			noCache: false,
			dockerFilePath: DOCKERFILE,
			arguments: Object.entries({ SOURCE: source.folder, REVISION: commit }).map(([name, value]) => ({ name, value, isSecret: false })),
			timeout: TIMEOUT_SECONDS,
			platform: { os: "Linux", architecture: "amd64" },
			sourceLocation: upload.relativePath,
			// The run signs in to the registry as the identity that asked for it, which alone may write under ventures/.
			credentials: { sourceRegistry: { identity: "[caller]" } },
		};
		let run: Run;
		try {
			run = ((await call("runs.schedule", {}, body, `${repositoryOf(business)}:${commit}:${id}`)) ?? {}) as Run;
		} catch (e) {
			const status = errorStatus(e);
			if (e instanceof OwnerStopped || (status !== null && status >= 400 && status < 500)) await cfg.builds.end(id, { state: "refused", detail: plain(`Azure took no build: ${(e as Error).message}`) });
			throw e;
		}
		const name = run.properties?.runId ?? run.name;
		if (typeof name !== "string" || !/^[A-Za-z0-9]{1,64}$/.test(name)) throw new Error(`Azure named no run for ${business}'s build of ${commit}`);
		await cfg.builds.running(id, name);
	}

	// The end of a failed run's log, or why it could not be read.
	async function logOf(run: string): Promise<string> {
		try {
			const { logLink } = ((await call("runs.log_url", { run })) ?? {}) as { logLink?: unknown };
			const u = blobUrl(logLink);
			await cfg.recordBlob("log.read", u.host);
			return plain(await cfg.blobs.tail(u.href, LOG_BYTES)) || "The log is empty.";
		} catch (e) {
			if (e instanceof OwnerStopped) throw e;
			return `The log could not be read: ${plain((e as Error).message)}`;
		}
	}

	async function read(b: OpenBuild): Promise<void> {
		const interrupted = (why: string) => cfg.builds.end(b.id, b.tries >= TRIES ? { state: "failed", detail: `Azure finished none of ${b.tries} builds of this commit. The last one: ${why}` } : { state: "interrupted", detail: why });
		if (b.run === null) {
			if (cfg.now() - Date.parse(b.queued_at) >= LOST_MS) await interrupted("Azure's answer to its start was lost.");
			return;
		}
		let run: Run;
		try {
			run = ((await call("runs.get", { run: b.run })) ?? {}) as Run;
		} catch (e) {
			if (errorStatus(e) !== 404) throw e;
			return interrupted(`Azure knows no run ${b.run}.`);
		}
		const status = String(run.properties?.status);
		const message = plain(String(run.properties?.runErrorMessage ?? "")).slice(0, 300);
		const said = `Run ${b.run} ended ${status}${message ? `: ${message}` : ""}.`;
		if (status === "Succeeded") {
			const image = imageOf(b, run);
			return image ? cfg.builds.end(b.id, { state: "built", image }) : interrupted(`${said} It names no image in ${repositoryOf(b.business)}.`);
		}
		if (status === "Failed" || status === "Timeout") return cfg.builds.end(b.id, { state: "failed", detail: `${said} The end of its log:\n${await logOf(b.run)}`.slice(0, 4_000) });
		if (status === "Canceled" || status === "Error") return interrupted(said);
	}

	// One minute: new builds while GitLab, which holds the source, runs, then each open run's state. A build that fails to
	// start or to be read is named with its venture, and the others go on. An owner stop ends the minute.
	return async (running: boolean): Promise<{ business: BusinessId; reason: string }[]> => {
		const unread: { business: BusinessId; reason: string }[] = [];
		const each = async <T extends { business: BusinessId }>(items: readonly T[], act: (x: T) => Promise<void>): Promise<boolean> => {
			for (const x of items)
				try {
					await act(x);
				} catch (e) {
					if (e instanceof OwnerStopped) return false;
					unread.push({ business: x.business, reason: e instanceof Error ? e.message : String(e) });
				}
			return true;
		};
		if (running && !(await each(await cfg.builds.due(), (x) => start(x.business, x.commit)))) return unread;
		await each(await cfg.builds.open(), read);
		return unread;
	};
}
