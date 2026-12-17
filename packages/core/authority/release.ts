// Gate G-60's release checks (build plan PR-12e, docs/spec/16-objectives-and-delivery.md#releases): a deploy.release
// goes ahead only when CI is green on its commit, QA passed that commit on a preview environment, no S1 or S2 ticket is
// open against its scope, and it names a rollback other than the revision it makes. Tickets carry their venture and no
// narrower component, so a release's scope is its venture. Pure: control reads the facts at submit and again before it
// issues the capability, and migration 0038's trigger refuses an approval that does not meet them.

export type ReleaseFacts = {
	// The commit's latest pipeline the executor read, with its green verdict (packages/executor/deploy/ci.ts).
	ci: { pipeline: number; green: boolean } | null;
	// QA's latest release check of the commit on the preview environment.
	preview: { id: string; passed: boolean } | null;
	// Tickets of the venture that are open (new to verifying) at S1 or S2, but for those the release fixes: named in its
	// `fixes`, in review, and their merge request read merged into the release commit (fix_merge), so a fix can ship
	// past the ticket it fixes.
	open_s1_s2: readonly string[];
	// Of those, the ones the release names in `fixes`, in review, whose merge request was read merged into the release
	// commit but merged before the ticket was filed, so it fixes nothing the ticket names.
	fix_predates: readonly string[];
	rollback: string | null;
	revision: string;
	// The revision of the app's latest release.deployed that is not rolled back, other than this release's own, or null
	// when the app has none: the revision serving, which a rollback must bring back.
	serving: string | null;
	// Another write to the app is in flight, a release's switch, a rollback or a preview whose provider.called row has no
	// outcome yet: the database serializes the writes to one app (migration 0038's app_in_flight).
	in_flight: boolean;
};

// bad_revision: the database's release_refusal() on a stored action whose revision is not revisionOf its app and commit;
// control derives the revision itself, so releaseGate never returns it.
export type ReleaseRefusal = "ci_not_green" | "no_preview_pass" | "fix_predates_ticket" | "open_ticket" | "no_rollback" | "bad_revision" | "bad_rollback_revision" | "release_in_flight";

export function releaseGate(f: ReleaseFacts): ReleaseRefusal | null {
	if (!f.ci?.green) return "ci_not_green";
	if (!f.preview?.passed) return "no_preview_pass";
	if (f.fix_predates.length) return "fix_predates_ticket";
	if (f.open_s1_s2.length) return "open_ticket";
	if (!f.rollback || f.rollback === f.revision) return "no_rollback";
	if (f.serving !== null && f.rollback !== f.serving) return "bad_rollback_revision";
	if (f.in_flight) return "release_in_flight";
	return null;
}

// The revision a release makes: its app and the commit's first 12 digits, the revision suffix Container Apps names it by.
export const revisionOf = (app: string, commit: string): string => `${app}--${commit.slice(0, 12)}`;
