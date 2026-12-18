// The daily version check (build plan PR-12h, gate G-79; the `self_hosted.version_check` cycle): the running GitLab's
// version against GitLab's public releases. GitLab ships a monthly minor release and patch releases between them, and
// backports security fixes to the current and previous two monthly releases only
// (docs/spec/18-venture-infrastructure.md#the-internal-gitlab). An upgrade is due when the instance is
// `provisioning.self_hosted_max_minor_releases_behind` monthly releases behind, or a patch release newer than it is out:
// GitLab's patch releases carry its security fixes, so each counts as a security release, due within
// `provisioning.self_hosted_security_patch_days` of its release.
import type { Instant } from "../../core/treasury/keys.ts";
import type { Send } from "./send.ts";

export type Release = { tag_name: string; released_at: string; upcoming_release?: boolean };
export type Policy = { max_minor_releases_behind: number; security_patch_days: number };
export type Upgrade = {
	tool: "gitlab";
	current: string;
	latest: string;
	// Monthly releases newer than the running one.
	behind: number;
	// The earliest patch release newer than the running version, and the day it must be applied by.
	security: { tag: string; released_at: Instant; due_by: Instant } | null;
	// When the upgrade is due: the security release's day, or with none out, the patch days from the check.
	due_by: Instant;
};

type Version = readonly [number, number, number];
export function parseVersion(s: string): Version | null {
	const m = /^v?(\d+)\.(\d+)\.(\d+)(-ee)?$/.exec(s.trim());
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
const cmp = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const show = (v: Version) => v.join(".");

// The upgrade the running version needs, or null when none is due. Releases not yet out at `now` are left out.
export function verdict(current: string, releases: readonly Release[], policy: Policy, now: number): Upgrade | null {
	const cur = parseVersion(current);
	if (!cur) throw new Error(`gitlab reports the version ${JSON.stringify(current)}, which the check cannot read`);
	const out = releases
		.filter((r) => !r.upcoming_release && Date.parse(r.released_at) <= now)
		.flatMap((r) => {
			const v = parseVersion(r.tag_name);
			return v ? [{ v, tag: r.tag_name, at: Date.parse(r.released_at) }] : [];
		})
		.filter((r) => cmp(r.v, cur) > 0);
	if (!out.length) return null;
	const latest = out.reduce((a, b) => (cmp(b.v, a.v) > 0 ? b : a));
	const behind = new Set(out.filter((r) => r.v[0] > cur[0] || r.v[1] > cur[1]).map((r) => `${r.v[0]}.${r.v[1]}`)).size;
	const patches = out.filter((r) => r.v[2] > 0).sort((a, b) => a.at - b.at);
	const first = patches[0];
	const dueFrom = (t: number) => new Date(t + policy.security_patch_days * 86_400_000).toISOString() as Instant;
	const security = first ? { tag: first.tag, released_at: new Date(first.at).toISOString() as Instant, due_by: dueFrom(first.at) } : null;
	return behind >= policy.max_minor_releases_behind || security ? { tool: "gitlab", current: show(cur), latest: show(latest.v), behind, security, due_by: security?.due_by ?? dueFrom(now) } : null;
}

// The cycle's port: the upgrades the `self_hosted.version_check` run records as its output. `current` is the version
// the last start read (power.ts), starting the tool first when the executor has not seen it since it started.
export function versionCheck(cfg: { releases: Send; current: () => Promise<string>; policy: Policy; now: () => number }): () => Promise<Upgrade[]> {
	return async () => {
		const releases = (await cfg.releases({ operation: "releases.list", params: { project: "gitlab-org/gitlab" }, query: {}, body: null, key: null })) as Release[];
		const u = verdict(await cfg.current(), releases, cfg.policy, cfg.now());
		return u ? [u] : [];
	};
}
