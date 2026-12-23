// Publishing a library item's tag in the internal GitLab (build plan PR-13a, gate G-82,
// docs/spec/19-company-library.md#design-and-code). A design or code version is the tag `v<version>` of its project in
// the `library` group, made from one commit and protected by its exact name so nobody can create it again, move it or
// delete it. The executor sends every call through `send`, built with the library group's own token
// (platform/gitlab-library-token) and the GitLab connector's check, which refuses any DELETE, a tag that is not
// v<semver>, a ref that is not a commit id and a project outside the library group, before anything leaves.
//
// `publish` is idempotent: a retry after a crash between the calls finds the tag at the same commit and protects it if
// it is not yet. A tag that exists at another commit is refused as `tag_exists`, which is what moving a published tag
// would be, and nothing is sent after the read. A tag another publisher creates between the read and the create gets a
// 400 or a 405 from GitLab (its tags API page says 405; the runbook's live step records which), and the tag is read
// again. A protection is read by the tag's own name, never from the paginated list, and an existing one stands only
// when nobody may create the tag: a weaker one is `weak_protection`, which the operator fixes, since the executor never
// changes a protection. GitLab refuses a move again, as the second wall: it refuses a push that moves or deletes a
// protected tag.
import { LIBRARY_SECRET, libraryCalls, libraryPath, tagOf } from "../../connectors/gitlab/gitlab.ts";
import type { Manifest } from "../../core/connector/manifest.ts";
import { tagFile } from "../../core/library/library.ts";
import type { LibraryFiles } from "../../control/library/library.ts";
import { type Adapter, errorStatus, type Transport } from "../connector.ts";
import { type Direct, direct, type Send } from "../infra/send.ts";

// The library group's Send: the GitLab connector's manifest and check, with the credential read from the vault as
// platform/gitlab-library-token, the reference check() holds every library call to (PROBE-T2).
export const librarySend = (gitlab: Adapter & { readonly parsed: Manifest }, transport: Transport, o: { vault: (ref: string) => Promise<{ ref: string; secret: string }>; stopped: () => boolean | Promise<boolean>; record?: Direct["record"] }): Send =>
	direct(gitlab.parsed, transport, { credential: () => o.vault(LIBRARY_SECRET), stopped: o.stopped, check: gitlab.check, record: o.record });

// What a version's card pins: `gitlab:library/<slug>@v<version>`, with the SHA-256 of the tag's commit id
// (migration 0039's library_files_pinned).
export type Published = { project: string; tag: string; commit: string; file: { path: string; sha256: string } };
export type PublishOutcome = { ok: true; value: Published } | { ok: false; reason: "tag_exists" | "weak_protection"; commit: string };

export { tagFile };

// GitLab's answer for a name it does not hold is 404.
const orAbsent = <T>(p: Promise<T>): Promise<T | null> => p.catch((e: unknown) => (errorStatus(e) === 404 ? null : Promise.reject(e)));
// Nobody may create the tag: one rule, at access level 0 (No access), naming no user, group or deploy key.
const noOne = (levels: unknown): boolean => Array.isArray(levels) && levels.length === 1 && levels[0]?.access_level === 0 && !levels[0].user_id && !levels[0].group_id && !levels[0].deploy_key_id;

export function libraryTags(send: Send) {
	async function publish(x: { slug: string; version: string; commit: string }): Promise<PublishOutcome> {
		const tag = tagOf(x.version);
		const at = async () => ((await orAbsent(send(libraryCalls.tag(x.slug, tag)))) as { commit?: { id?: unknown } } | null)?.commit?.id;
		let commit = await at();
		if (commit === undefined) {
			try {
				await send(libraryCalls.createTag(x.slug, tag, x.commit));
				commit = x.commit;
			} catch (e) {
				if (errorStatus(e) !== 400 && errorStatus(e) !== 405) throw e;
				commit = await at();
				if (commit === undefined) throw e;
			}
		}
		if (commit !== x.commit) return { ok: false, reason: "tag_exists", commit: String(commit) };
		const protection = (await orAbsent(send(libraryCalls.protectedTag(x.slug, tag)))) as { create_access_levels?: unknown } | null;
		if (protection === null) await send(libraryCalls.protectTag(x.slug, tag));
		else if (!noOne(protection.create_access_levels)) return { ok: false, reason: "weak_protection", commit: x.commit };
		return { ok: true, value: { project: libraryPath(x.slug), tag, commit: x.commit, file: tagFile(x.slug, x.version, x.commit) } };
	}

	// A design or code version's files, for a session that reviews or reuses it (docs/spec/19-company-library.md#design-and-code):
	// every read names the commit the version's card pins, never its tag, so a tag moved later cannot change what is read.
	// With no path it answers the tree's paths alone, with "*" every file, and with a path that file. A file that is not
	// text has null. The session gets the files, never the library's token.
	async function read(x: { slug: string; commit: string; path?: string }): Promise<LibraryFiles> {
		try {
			const paths = x.path === undefined || x.path === "*" ? [] : [x.path];
			for (let page = 1, full = !paths.length; full; page++) {
				const entries = (await send(libraryCalls.tree(x.slug, x.commit, page))) as { path: string; type: string }[];
				paths.push(...entries.filter((e) => e.type === "blob").map((e) => e.path));
				full = entries.length === TREE_PAGE;
			}
			const files: Record<string, string | null> = {};
			for (const path of paths) files[path] = x.path === undefined ? null : textOf(await send(libraryCalls.file(x.slug, x.commit, path)));
			return { ok: true, files };
		} catch (e) {
			if (errorStatus(e) === 404) return { ok: false, reason: "not_in_library" };
			throw e;
		}
	}
	return { publish, read };
}

// The tree's page size, the manifest's per_page; a shorter page is the last.
const TREE_PAGE = 100;
// GitLab's raw answer as text, or null when its bytes were not UTF-8.
const textOf = (body: unknown): string | null => (String(body).includes("\ufffd") ? null : String(body));
