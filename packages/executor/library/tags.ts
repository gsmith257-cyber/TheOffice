// Publishing a library item's tag in the internal GitLab (build plan PR-13a, gate G-82,
// docs/spec/19-company-library.md#design-and-code). A design or code version is the tag `v<version>` of its project in
// the `library` group, made from one commit and protected by its exact name so nobody can create it again, move it or
// delete it. The executor sends every call through `send`, built with the library group's own token
// (platform/gitlab-library-token) and the GitLab connector's check, which refuses any DELETE, a tag that is not
// v<semver>, a ref that is not a commit id and a project outside the library group, before anything leaves.
//
// `publish` is idempotent: a retry after a crash between the calls finds the tag at the same commit and protects it if
// it is not yet. A tag that exists at another commit is refused as `tag_exists`, which is what moving a published tag
// would be, and nothing is sent after the read. GitLab refuses the same move again, as the second wall: it answers a
// create of an existing tag with 400, and refuses a push that moves or deletes a protected tag.
import { createHash } from "node:crypto";
import { libraryCalls, libraryPath, tagOf } from "../../connectors/gitlab/gitlab.ts";
import { errorStatus } from "../connector.ts";
import type { Send } from "../infra/send.ts";

// What a version's card pins: `gitlab:library/<slug>@v<version>`, with the SHA-256 of the tag's commit id
// (migration 0039's library_files_pinned).
export type Published = { project: string; tag: string; commit: string; file: { path: string; sha256: string } };
export type PublishOutcome = { ok: true; value: Published } | { ok: false; reason: "tag_exists"; commit: string };

export const tagFile = (slug: string, version: string, commit: string) => ({ path: `gitlab:${libraryPath(slug)}@${tagOf(version)}`, sha256: createHash("sha256").update(commit).digest("hex") });

export function libraryTags(send: Send) {
	async function publish(x: { slug: string; version: string; commit: string }): Promise<PublishOutcome> {
		const tag = tagOf(x.version);
		const found = (await send(libraryCalls.tag(x.slug, tag)).catch((e: unknown) => (errorStatus(e) === 404 ? null : Promise.reject(e)))) as { commit?: { id?: unknown } } | null;
		const at = found ? String(found.commit?.id) : null;
		if (at !== null && at !== x.commit) return { ok: false, reason: "tag_exists", commit: at };
		if (at === null) await send(libraryCalls.createTag(x.slug, tag, x.commit));
		const protectedTags = (await send(libraryCalls.protectedTags(x.slug))) as { name?: unknown }[];
		if (!protectedTags.some((p) => p.name === tag)) await send(libraryCalls.protectTag(x.slug, tag));
		return { ok: true, value: { project: libraryPath(x.slug), tag, commit: x.commit, file: tagFile(x.slug, x.version, x.commit) } };
	}
	return { publish };
}
