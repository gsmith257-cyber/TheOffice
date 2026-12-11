// The daily version check against GitLab's releases (gate G-79, the self_hosted.version_check cycle). The fixture has
// the Releases API's fields (tag_name, released_at, upcoming_release); gitlab.com refused the builder's one live read
// with 403 on 11 December 2026, so the operator records a live read (docs/runbooks/gitlab.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Disallowed, requestFor } from "../connector.ts";
import { RELEASES } from "./send.ts";
import { parseVersion, type Release, verdict, versionCheck } from "./version.ts";

const POLICY = { max_minor_releases_behind: 2, security_patch_days: 7 };
const NOW = Date.parse("2026-12-11T00:00:00Z");
const rel = (tag: string, day: string, upcoming = false): Release => ({ tag_name: tag, released_at: `${day}T00:00:00.000Z`, upcoming_release: upcoming });
const RELEASES_FIXTURE = [rel("v18.6.0-ee", "2026-11-20"), rel("v18.5.2-ee", "2026-11-12"), rel("v18.5.1-ee", "2026-10-29"), rel("v18.5.0-ee", "2026-10-16"), rel("v18.4.3-ee", "2026-11-12"), rel("v18.4.0-ee", "2026-09-18"), rel("v18.7.0-rc42-ee", "2026-12-01"), rel("v18.7.0-ee", "2026-12-18", true)];

test("versions read as GitLab writes them, and nothing else", () => {
	assert.deepEqual(parseVersion("v18.5.2-ee"), [18, 5, 2]);
	assert.deepEqual(parseVersion("18.5.2"), [18, 5, 2]);
	assert.equal(parseVersion("v18.7.0-rc42-ee"), null);
});

test("the latest patch of the latest release needs no upgrade", () => {
	assert.equal(verdict("18.6.0", RELEASES_FIXTURE, POLICY, NOW), null);
});

test("one monthly release behind with no newer patch is within the policy", () => {
	assert.equal(verdict("18.5.2", RELEASES_FIXTURE, POLICY, NOW), null);
});

test("a newer patch release is a security release, due within the patch days", () => {
	const u = verdict("18.5.1", RELEASES_FIXTURE, POLICY, NOW);
	assert.deepEqual(u, { tool: "gitlab", current: "18.5.1", latest: "18.6.0", behind: 1, security: { tag: "v18.5.2-ee", released_at: "2026-11-12T00:00:00.000Z", due_by: "2026-11-19T00:00:00.000Z" }, due_by: "2026-11-19T00:00:00.000Z" });
});

test("two monthly releases behind opens an upgrade, release candidates and upcoming releases aside", () => {
	const u = verdict("18.4.3", RELEASES_FIXTURE, POLICY, NOW);
	assert.equal(u?.behind, 2);
	assert.equal(u?.latest, "18.6.0");
	assert.equal(u?.security?.tag, "v18.5.1-ee", "18.5.1 is the earliest newer patch");
	const crossMajor = verdict("17.11.4", [rel("v18.0.0-ee", "2026-05-21"), rel("v18.1.0-ee", "2026-06-18")], POLICY, NOW);
	assert.equal(crossMajor?.behind, 2);
	assert.equal(crossMajor?.security, null);
	assert.equal(crossMajor?.due_by, "2026-12-18T00:00:00.000Z", "with no security release out, the upgrade is due the patch days after the check");
});

test("an unreadable running version stops the check rather than passing it", () => {
	assert.throws(() => verdict("unknown", RELEASES_FIXTURE, POLICY, NOW), /cannot read/);
});

test("the cycle's port reads the releases through the public manifest, without a credential", async () => {
	const sent: unknown[] = [];
	const check = versionCheck({
		releases: async (c) => {
			const r = requestFor(RELEASES, c, "");
			sent.push([r.host, r.path, r.query, r.credential]);
			return RELEASES_FIXTURE;
		},
		current: async () => "18.4.3",
		policy: POLICY,
		now: () => NOW,
	});
	assert.equal((await check())[0]?.behind, 2);
	assert.deepEqual(sent, [["gitlab.com", "/api/v4/projects/gitlab-org%2Fgitlab/releases", { per_page: "100" }, ""]]);
	assert.throws(() => requestFor(RELEASES, { operation: "releases.list", params: { project: "gitlab-org/gitlab" }, query: { private_token: "x" }, body: null, key: null }, ""), Disallowed);
});
