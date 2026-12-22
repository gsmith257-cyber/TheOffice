// The executor's releases (build plan PR-12e, gate G-60, docs/spec/16-objectives-and-delivery.md#releases): each venture's
// product runs as a Container Apps app in multiple revision mode, and a release is a traffic switch to a revision named
// for its commit (learn.microsoft.com/azure/container-apps/revisions, traffic-splitting and blue-green-deployment, read
// 11 December 2026: a revisionSuffix gives the revision a deterministic name, ingress.traffic weights revisions by name,
// and a label gives one revision its own URL).
//
//   preview   a CI-green commit becomes the revision <app>--<12 digits>, with no traffic and the label `preview`, whose
//             URL QA checks. A preview is no release: nothing reaches customers, so it needs no capability. It runs the
//             image the executor built from that commit (image.ts, L141), and keeps the app's other settings.
//   release   a signed deploy.release capability for this action, rechecked through control (holds, the owner stop and
//             G-60's facts) and CI checked again against GitLab, then all traffic to the release's revision.
//   rollback  all traffic to the revision the release named, when control's hourly checks fail on it (release.ts).
//
// Every call goes through the executor's Send; each release, preview and rollback is recorded as the executor's event.
// A release's traffic switch, a rollback's and a preview's two writes are each recorded as provider.called before they
// are sent, as executor.ts records every call, and the release's call claims its capability's nonce in that transaction,
// so a replayed release sends nothing. The database serializes the writes to one app: a row is refused as
// release_in_flight while another write to the app has a row and no outcome yet. Each run of a preview names itself in
// its rows and its outcome, which settles its own rows, and another run's of that preview only once those are older
// than the manifest's landing bound, when their writes can no longer land. A preview's or a release's write that
// the provider refused with a 4xx answer, as executor.ts reads one, and that a read-back shows did nothing, has its
// outcome, release.write_failed; a lost answer, or a read-back that shows the effect or cannot be read, stays in flight
// for the watchdog. A rollback is a later call of the claimed release and claims nothing: a release already rolled back
// answers with the revision it went to and sends nothing, and one whose switch did not land is sent again by the next
// run. A preview keeps the serving revision's traffic and replays as the same revision.
import { createHash, type KeyObject, randomUUID } from "node:crypto";
import { verifyCapability, type SignedCapability } from "../../core/authority/capability.ts";
import type { ActionOf } from "../../core/authority/action.ts";
import { digestOf } from "../../core/authority/digest.ts";
import { type ReleaseRefusal, revisionOf } from "../../core/authority/release.ts";
import type { BusinessId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Call, errorStatus } from "../connector.ts";
import { manifestOf, type Send } from "../infra/send.ts";
import { CI_FILE } from "../../connectors/gitlab/gitlab.ts";
import { FINISHED } from "../infra/runners.ts";
import { type CiStatus, ciCalls, ciStatus } from "./ci.ts";

export const CONTAINER_APPS = manifestOf("../deploy/containerapps.json");
export const PREVIEW_LABEL = "preview";
// The Azure tag that names the business a venture's app serves (A10). Every venture's app lives in one resource group,
// so the deployer previews and releases only an app whose tag names the business the call is for. The library's item
// check refuses an infra app template without it (PR-13a), from the same constant.
import { VENTURE_TAG } from "../../core/library/library.ts";
export { VENTURE_TAG };

type Release = ActionOf<"deploy.release">;
// A venture's app: the Resource Manager path of its Container Apps app.
export type AppRef = { subscription: string; group: string; app: string };
export type Recorded = { type: "release.previewed" | "release.deployed" | "release.rolled_back" | "release.write_failed" | "ci.read" | "fix.read" | "fix.merged" | "fix.merge_refused" | "repository.archived" | "ci.exceptions_set"; business: BusinessId; payload: Record<string, unknown> };
// The claim's refusals, as executor.ts's claim names them, and G-60's, checked again in the claim's transaction.
export type ClaimRefusal = "already_claimed" | "not_ready" | "expired" | "unknown_capability" | "already_rolled_back" | "owner_stop" | ReleaseRefusal;
// The app as Resource Manager answers it, as far as a preview or a release reads it.
type Container = { name?: string; image?: string; resources?: Record<string, unknown> } & Record<string, unknown>;
type App = {
	tags?: Record<string, string>;
	identity?: { type?: string; userAssignedIdentities?: Record<string, unknown> | null } | null;
	properties?: {
		template?: { containers?: Container[] | null };
		configuration?: {
			ingress?: { traffic?: { revisionName?: string; weight: number; label?: string }[] };
			registries?: { server?: string; identity?: string }[] | null;
			identitySettings?: { identity?: string; lifecycle?: string }[] | null;
		};
	};
};
// One write's provider.called row, for the app it writes: a release's switch, whose `claim` is its capability, a
// rollback's, which claims nothing, or one of a preview's two writes, which names the preview's revision and the venture's
// Container Apps connector, since it has no action request, and the run of the preview it is part of.
export type Called = { business: BusinessId; app: string; operation: string; call_sha256: string } & (
	// A rollback's row names the check that failed, so a run that settles a rollback whose record was lost names it too.
	| { request: string; claim: { capability: string; nonce: string } | null; check?: string }
	| { preview: string; connector: string; run: string }
);
// `no_connector`: the venture has no Container Apps connector approved, tested or live for a preview's rows to name, so
// nothing is sent.
// `not_venture_app`: the app's VENTURE_TAG is missing or names another business, so nothing is sent.
// `no_image`: no build of the commit ended with an image, so there is nothing to preview.
export type DeployRefusal = "bad_capability" | "not_this_action" | "ci_not_green" | "refused_by_control" | "no_release" | "no_preview" | "no_rollback_revision" | "revision_image_conflict" | "no_connector" | "not_venture_app" | "no_image" | ClaimRefusal;
export type Deployed = { ok: true; revision: string } | { ok: false; reason: DeployRefusal; detail?: string };
// A release.deployed payload, with the revision its rollback went to once it was rolled back.
export type DeployedRelease = { business: BusinessId; capability: string; app: string; revision: string; rollback: string; rolled_back_to: string | null; rollback_called: boolean };

// An approved review of a ticket's merge request with no outcome yet (0076's fix_review), and what the executor made of
// it: merged, refused for a reason control acts on, or `waiting` while GitLab still works, for the next minute to ask.
export type Reviewed = { business: BusinessId; ticket: string; merge_request: number; commit: string };
export type MergeRefusal = "head_moved" | "closed" | "ci_not_green" | "cannot_merge";
export type Merged = { state: "merged"; merge_commit: string } | { state: "refused"; reason: MergeRefusal; detail: string } | { state: "waiting" } | { state: "no_review" };
// GitLab's merge request, as far as a merge reads it (doc/api/merge_requests.md, read 22 December 2026).
type MergeRequest = { state?: string; sha?: string | null; merge_commit_sha?: string | null; squash_commit_sha?: string | null; merged_at?: string | null; detailed_merge_status?: string };
// The commit a merge put on the target branch: the merge commit, else the squashed commit, else, for a fast-forward
// merge, the source branch's head. GitLab documents merge_commit_sha as null and squash_commit_sha as empty when there is
// none (doc/api/merge_requests.md, read 12 December 2026), so an empty string counts as none.
const landed = (mr: MergeRequest): string | null => (mr.state === "merged" ? mr.merge_commit_sha || mr.squash_commit_sha || mr.sha || null : null);
// A refused merge that GitLab may take in a moment, by its detailed_merge_status: it is still checking the branch, or
// one of its own checks still runs.
const SETTLING = ["approvals_syncing", "checking", "ci_still_running", "preparing", "unchecked"];

const callDigest = (c: Call): string => createHash("sha256").update(JSON.stringify(c)).digest("hex");

export function deployer(cfg: {
	arm: Send;
	gitlab: Send;
	// Where each venture's app lives, and the venture's Container Apps connector, approved, tested or live, which a
	// preview's rows name, or null when it has none (docs/spec/03-domain-model.md#connector-lifecycle).
	app: (business: BusinessId) => AppRef;
	connector: (business: BusinessId) => string | null | Promise<string | null>;
	controlKey: KeyObject;
	now: () => number;
	// control's recheck right before the switch: authority's blockers and G-60's facts for the release's request, or null
	// when the release may go.
	recheck: (a: Release, request: string) => Promise<string | null>;
	// The release.deployed payload of a release, by its action request, for a rollback.
	deployedOf: (release: string) => Promise<DeployedRelease | null>;
	// Commits a write's provider.called row, and claims the release's capability with it; refused while another write to
	// the app is in flight.
	called: (c: Called) => Promise<ClaimRefusal | null>;
	record: (r: Recorded) => Promise<void>;
	// The image the executor built from the commit, or null while there is none.
	image: (business: BusinessId, commit: string) => Promise<string | null>;
	// The ventures' pull identity, a managed identity's resource id, which each app holds to pull that image.
	pullIdentity: string;
	// The approved review by its id, or null when there is none or its outcome is recorded.
	reviewed: (review: string) => Promise<Reviewed | null>;
}) {
	const iso = () => new Date(cfg.now()).toISOString();
	const update = (ref: AppRef, body: Record<string, unknown>, key: string | null): Call => ({ operation: "app.update", params: { ...ref }, query: {}, body, key });
	// All of the app's traffic to one revision: a release's switch, or a rollback's.
	const switchTo = (ref: AppRef, revision: string, key: string): Call => update(ref, { properties: { configuration: { ingress: { traffic: [{ revisionName: revision, weight: 100 }] } } } }, key);
	const ref = (business: BusinessId, app: string): AppRef => ({ ...cfg.app(business), app });
	// The app as Resource Manager answers it: its tags, and its ingress.traffic, each weighted revision and each label on
	// its revision's entry.
	const appOf = async (r: AppRef) => (await cfg.arm({ operation: "app.get", params: { ...r }, query: {}, body: null, key: null })) as App;
	const trafficOf = async (r: AppRef) => (await appOf(r)).properties?.configuration?.ingress?.traffic ?? [];
	// A10: the app when its VENTURE_TAG names the business, and otherwise the refusal.
	const ventureApp = async (business: BusinessId, r: AppRef): Promise<{ ok: true; app: App } | { ok: false; reason: "not_venture_app"; detail: string }> => {
		const app = await appOf(r);
		const tag = app.tags?.[VENTURE_TAG];
		return tag === business ? { ok: true, app } : { ok: false, reason: "not_venture_app", detail: tag === undefined ? `${r.app} has no ${VENTURE_TAG} tag` : `${r.app} is tagged for ${tag}` };
	};
	const live = async (r: AppRef): Promise<string> => (await trafficOf(r)).find((t) => t.weight === 100)?.revisionName ?? "";
	// The app's revisions with each one's image, and the one that takes all of its traffic, or null while traffic is split,
	// from each revision's template and trafficWeight (Revision in @azure/arm-appcontainers: "Traffic weight assigned to
	// this revision", read 12 December 2026).
	const revisionsOf = async (r: AppRef): Promise<{ names: string[]; images: Map<string, string | null>; serving: string | null }> => {
		const got = (await cfg.arm({ operation: "revisions.list", params: { ...r }, query: {}, body: null, key: null })) as { value?: { name: string; properties?: { trafficWeight?: number; template?: { containers?: { image?: string }[] } } }[] };
		const value = got.value ?? [];
		return { names: value.map((x) => x.name), images: new Map(value.map((x) => [x.name, x.properties?.template?.containers?.[0]?.image ?? null])), serving: value.find((x) => x.properties?.trafficWeight === 100)?.name ?? null };
	};
	// A write the provider refused, settled: a 4xx answer, which did nothing, as executor.ts reads one (G-16), and a
	// read-back that shows no effect, so its row has its outcome and the app takes its next write. Any other error, or a
	// read-back that shows the effect or cannot be read, leaves the row in flight.
	const settleRefused = async (e: unknown, business: BusinessId, noEffect: () => Promise<boolean>, payload: Record<string, unknown>): Promise<void> => {
		const status = errorStatus(e);
		if (status === null || status < 400 || status >= 500 || !(await noEffect().catch(() => false))) return;
		await cfg.record({ type: "release.write_failed", business, payload: { ...payload, status, at: iso() } });
	};

	// The commit's CI as GitLab reports it now, recorded for control's checks.
	async function readCi(business: BusinessId, commit: string): Promise<CiStatus> {
		const s = await ciStatus(cfg.gitlab, business, commit);
		await cfg.record({ type: "ci.read", business, payload: { ...s, at: iso() } });
		return s;
	}

	// Whether a ticket's fix merge request, !<iid> in the venture's project, is merged and its merge commit is the release
	// commit or an ancestor of it, recorded for control's checks: only then does a release that names the ticket in
	// `fixes` ship past it.
	async function readFix(x: { business: BusinessId; ticket: string; merge_request: number; commit: string }): Promise<{ fixed: boolean; merge_commit: string | null }> {
		const mr = (await cfg.gitlab(ciCalls.mergeRequest(x.business, x.merge_request))) as MergeRequest;
		const merged = landed(mr);
		// When the merge happened, which control holds against the ticket's filing: a merge request merged before the ticket
		// was filed fixes nothing it names. A merged read without it fixes nothing either.
		const merged_at = merged !== null && typeof mr.merged_at === "string" && !Number.isNaN(Date.parse(mr.merged_at)) ? mr.merged_at : null;
		// A compare that timed out may list only some commits (compare_timeout, doc/api/repositories.md at 17.5), so it
		// proves nothing.
		const compared = merged === null || merged_at === null ? null : ((await cfg.gitlab(ciCalls.compare(x.business, x.commit, merged))) as { commits?: unknown[]; compare_timeout?: boolean });
		const fixed = compared !== null && compared.compare_timeout === false && compared.commits?.length === 0;
		await cfg.record({ type: "fix.read", business: x.business, payload: { ticket: x.ticket, merge_request: x.merge_request, commit: x.commit, merge_commit: merged, merged_at, fixed, at: iso() } });
		return { fixed, merge_commit: merged };
	}

	// The merge of a fix a QA worker approved (16's Development, L140): the commit it reviewed, with green CI, and nothing
	// else. GitLab compares the commit with the branch's head again as it merges, so a push after the review is never
	// merged unread. A merge whose answer was lost, or whose record was, is found merged by the next minute's read. A
	// branch's CI is no ci_result: only a commit on the default branch may be released.
	async function mergeFix(review: string): Promise<Merged> {
		const r = await cfg.reviewed(review);
		if (!r) return { state: "no_review" };
		const read = async () => (await cfg.gitlab(ciCalls.mergeRequest(r.business, r.merge_request))) as MergeRequest;
		const named = { review, ticket: r.ticket, merge_request: r.merge_request, commit: r.commit };
		const refuse = async (reason: MergeRefusal, detail: string): Promise<Merged> => {
			await cfg.record({ type: "fix.merge_refused", business: r.business, payload: { ...named, reason, detail, at: iso() } });
			return { state: "refused", reason, detail };
		};
		// What the merge request itself decides, or null while it is open on the reviewed commit. It is `locked` while GitLab
		// merges it.
		const settled = async (mr: MergeRequest): Promise<Merged | null> => {
			if (mr.sha !== r.commit) return refuse("head_moved", `the branch is at ${String(mr.sha)}`);
			const merge_commit = landed(mr);
			if (merge_commit !== null) {
				await cfg.record({ type: "fix.merged", business: r.business, payload: { ...named, merge_commit, at: iso() } });
				return { state: "merged", merge_commit };
			}
			if (mr.state === "locked") return { state: "waiting" };
			return mr.state === "closed" ? refuse("closed", "the merge request is closed") : null;
		};
		const before = await settled(await read());
		if (before) return before;
		const ci = await ciStatus(cfg.gitlab, r.business, r.commit);
		if (!ci.green) {
			if (ci.template && ci.pipeline !== null && !(FINISHED as readonly string[]).includes(ci.status)) return { state: "waiting" };
			const failed = ci.jobs.filter((j) => j.status !== "success").map((j) => `${j.name} ${j.status}`);
			return refuse("ci_not_green", !ci.template && ci.pipeline !== null ? `${CI_FILE} is not the company's template` : `the pipeline is ${ci.status}${failed.length ? `: ${failed.join(", ")}` : ""}`.slice(0, 500));
		}
		try {
			await cfg.gitlab(ciCalls.merge(r.business, r.merge_request, r.commit));
		} catch (e) {
			// GitLab's own refusals (405, 409 and 422). Any other error leaves the merge in doubt, for the next minute's read.
			if (![405, 409, 422].includes(errorStatus(e) ?? 0)) throw e;
			const now = await read();
			const after = await settled(now);
			if (after) return after;
			return SETTLING.includes(now.detailed_merge_status ?? "") ? { state: "waiting" } : refuse("cannot_merge", `GitLab: ${now.detailed_merge_status ?? "the branch cannot be merged"}`);
		}
		return (await settled(await read())) ?? { state: "waiting" };
	}

	// The first write of a preview: the app's own containers with the new image in its first, so its environment, secret
	// references, probes and size stay. Its start command goes, since the image starts itself (venture.Dockerfile): the
	// app's first image, before any commit, is a public one told what to run. Resource Manager merges the body's objects into the app and replaces its lists
	// whole (JSON Merge Patch), so each list is sent whole. An app that cannot pull from the ventures' registry yet, such as
	// a new one on its launch plan's first image, is given the pull identity with the lifecycle `None`, which keeps it
	// from every container (learn.microsoft.com/azure/container-apps/managed-identity, read 22 December 2026).
	function revisionOn(a: App, commit: string, image: string): Record<string, unknown> {
		const [first, ...others] = a.properties?.template?.containers ?? [];
		if (!first) throw new Error("the app's template names no container");
		// A container's ephemeral storage is Azure's answer and no setting.
		const sent = (c: Container): Container => (c.resources ? { ...c, resources: Object.fromEntries(Object.entries(c.resources).filter(([k]) => k !== "ephemeralStorage")) } : c);
		const { command: _command, args: _args, ...kept } = sent(first);
		const template = { revisionSuffix: commit.slice(0, 12), containers: [{ ...kept, image }, ...others.map(sent)] };
		const server = image.slice(0, image.indexOf("/"));
		const { registries, identitySettings } = a.properties?.configuration ?? {};
		const mine = (id: unknown) => typeof id === "string" && id.toLowerCase() === cfg.pullIdentity.toLowerCase();
		const pulls = (registries ?? []).some((r) => r.server === server && mine(r.identity)) && (identitySettings ?? []).some((i) => mine(i.identity) && i.lifecycle === "None") && Object.keys(a.identity?.userAssignedIdentities ?? {}).some(mine);
		if (pulls) return { properties: { template } };
		return {
			identity: { type: /SystemAssigned/.test(a.identity?.type ?? "") ? "SystemAssigned,UserAssigned" : "UserAssigned", userAssignedIdentities: { [cfg.pullIdentity]: {} } },
			properties: {
				configuration: {
					registries: [...(registries ?? []).filter((r) => r.server !== server), { server, identity: cfg.pullIdentity }],
					identitySettings: [...(identitySettings ?? []).filter((i) => !mine(i.identity)), { identity: cfg.pullIdentity, lifecycle: "None" }],
				},
				template,
			},
		};
	}

	async function preview(x: { business: BusinessId; app: string; commit: string }): Promise<Deployed> {
		const connector = await cfg.connector(x.business);
		if (connector === null) return { ok: false, reason: "no_connector", detail: `${x.business} has no live Container Apps connector` };
		const r = ref(x.business, x.app);
		const mine = await ventureApp(x.business, r);
		if (!mine.ok) return mine;
		if (!(await readCi(x.business, x.commit)).green) return { ok: false, reason: "ci_not_green" };
		const image = await cfg.image(x.business, x.commit);
		if (image === null) return { ok: false, reason: "no_image", detail: `no image of ${x.commit} is built` };
		const revision = revisionOf(x.app, x.commit);
		const run = randomUUID();
		// A revision of that name with another image, which nothing here makes, would make the revision write a suffix
		// conflict that changes nothing, so it is refused by name before any row or write.
		const had = (await revisionsOf(r)).images.get(revision);
		if (had !== undefined && had !== image) return { ok: false, reason: "revision_image_conflict", detail: `${revision} exists with another image` };
		// Each write commits its provider.called row first and is refused while another write to the app is in flight. The
		// preview is in flight from its first row, so the revision serving, read after it, is still serving when the
		// traffic write keeps it at 100. A refused write whose effect, the revision with this image or its label, is absent
		// is settled.
		const write = async (call: Call, noEffect: () => Promise<boolean>): Promise<ClaimRefusal | null> => {
			const call_sha256 = callDigest(call);
			const refused = await cfg.called({ business: x.business, app: x.app, preview: revision, connector, run, operation: call.operation, call_sha256 });
			if (refused) return refused;
			try {
				await cfg.arm(call);
			} catch (e) {
				await settleRefused(e, x.business, noEffect, { app: x.app, preview: revision, run, operation: call.operation, call_sha256 });
				throw e;
			}
			return null;
		};
		const made = await write(update(r, revisionOn(mine.app, x.commit, image), `${revision}:revision`), async () => (await revisionsOf(r)).images.get(revision) !== image);
		if (made) return { ok: false, reason: made };
		const current = await live(r);
		const labelled = await write(
			update(r, { properties: { configuration: { ingress: { traffic: [{ revisionName: current, weight: 100 }, { revisionName: revision, weight: 0, label: PREVIEW_LABEL }] } } } }, `${revision}:preview`),
			async () => !(await trafficOf(r)).some((t) => t.label === PREVIEW_LABEL && t.revisionName === revision),
		);
		if (labelled) return { ok: false, reason: labelled };
		await cfg.record({ type: "release.previewed", business: x.business, payload: { app: x.app, commit: x.commit, image, revision, run, at: iso() } });
		return { ok: true, revision };
	}

	async function release(signed: SignedCapability, a: Release): Promise<Deployed> {
		const v = verifyCapability(signed, cfg.controlKey, iso() as Instant);
		if (!v.ok) return { ok: false, reason: "bad_capability", detail: v.reason ?? v.errors.join("; ") };
		if (v.value.kind !== "deploy.release" || v.value.digest !== digestOf(a) || v.value.business !== a.business) return { ok: false, reason: "not_this_action" };
		const r = ref(a.business, a.app);
		const mine = await ventureApp(a.business, r);
		if (!mine.ok) return mine;
		const refused = await cfg.recheck(a, v.value.request);
		if (refused) return { ok: false, reason: "refused_by_control", detail: refused };
		if (!(await readCi(a.business, a.commit)).green) return { ok: false, reason: "ci_not_green" };
		const { names, images, serving } = await revisionsOf(r);
		if (!names.includes(a.revision)) return { ok: false, reason: "no_preview", detail: `${a.revision} was never previewed` };
		if (images.get(a.revision) !== a.image) return { ok: false, reason: "revision_image_conflict", detail: `${a.revision} runs another image than the one QA passed` };
		if (!names.includes(a.rollback ?? "")) return { ok: false, reason: "no_rollback_revision", detail: `${a.rollback} is no revision of ${a.app}` };
		// The rollback brings back what serves now, not an older revision a later release replaced. A release whose own
		// revision serves is a replay, which its claim refuses.
		if (serving !== a.revision && a.rollback !== serving) return { ok: false, reason: "bad_rollback_revision", detail: `${a.rollback} is not the revision serving ${a.app}, ${serving ?? "none (traffic is split)"}` };
		const call = switchTo(r, a.revision, v.value.idempotency_key);
		const call_sha256 = callDigest(call);
		const claim = { capability: v.value.capability, nonce: v.value.nonce };
		const unclaimed = await cfg.called({ business: a.business, app: a.app, request: v.value.request, operation: call.operation, call_sha256, claim });
		const recorded = async (): Promise<Deployed> => {
			await cfg.record({ type: "release.deployed", business: a.business, payload: { action_request: v.value.request, capability: v.value.capability, business: a.business, app: a.app, commit: a.commit, revision: a.revision, rollback: a.rollback, at: iso() } });
			return { ok: true, revision: a.revision };
		};
		// A release whose switch landed and whose record was lost: claimed, its revision serving, and nothing records it.
		if (unclaimed === "already_claimed" && serving === a.revision && !(await cfg.deployedOf(v.value.request))) return recorded();
		if (unclaimed) return { ok: false, reason: unclaimed };
		// The claim keeps the switch at most once, so a call whose answer is lost is not sent again: when the release's
		// revision serves after all, it is recorded; otherwise the error stands and the claim stays spent. A refused switch
		// that a read-back shows did not land is settled as failed; any other stays in flight for the watchdog.
		try {
			await cfg.arm(call);
		} catch (e) {
			const after = await revisionsOf(r).catch(() => null);
			if (after?.serving === a.revision) return recorded();
			await settleRefused(e, a.business, async () => after !== null, { action_request: v.value.request, capability: v.value.capability, app: a.app, revision: a.revision, operation: call.operation, call_sha256 });
			throw e;
		}
		return recorded();
	}

	async function rollback(x: { business: string; release: string; check: string; at: string }): Promise<{ revision: string }> {
		const d = await cfg.deployedOf(x.release);
		if (!d || d.business !== x.business) throw new Error(`no release ${x.release} of ${x.business} to roll back`);
		if (d.rolled_back_to !== null) return { revision: d.rolled_back_to };
		// Only the release that serves is rolled back: traffic on any other revision means a later release or an earlier
		// rollback moved it, and switching it back to this release's rollback would undo that.
		const r = ref(d.business, d.app);
		const { serving } = await revisionsOf(r);
		const recorded = async (): Promise<{ revision: string }> => {
			await cfg.record({ type: "release.rolled_back", business: d.business, payload: { action_request: x.release, capability: d.capability, app: d.app, from: d.revision, to: d.rollback, check: x.check, at: x.at } });
			return { revision: d.rollback };
		};
		// A rollback whose switch landed and whose record was lost: its row has no outcome, and the rollback revision
		// serves. Only its record is missing.
		if (d.rollback_called && serving === d.rollback) return recorded();
		if (serving !== d.revision) throw new Error(`not_live: ${x.release}'s revision ${d.revision} is not the one serving ${d.app}, ${serving ?? "none (traffic is split)"}`);
		const call = switchTo(r, d.rollback, `${x.release}:rollback`);
		// A rollback claims no capability: its call row is refused when another write to the app is in flight, or when the
		// release's rollback is already recorded, a rollback that ran since this one read the release. That is done, not
		// refused: answer with its revision.
		const refused = await cfg.called({ business: d.business, app: d.app, request: x.release, operation: call.operation, call_sha256: callDigest(call), claim: null, check: x.check });
		if (refused === "already_rolled_back") return { revision: d.rollback };
		if (refused) throw new Error(`${refused}: the rollback of ${x.release} was refused`);
		await cfg.arm(call);
		return recorded();
	}

	return { preview, release, rollback, readCi, readFix, mergeFix };
}
export type Deployer = ReturnType<typeof deployer>;
