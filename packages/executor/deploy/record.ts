// The executor's record of venture delivery (build plan PR-12e), as office_executor under the chain heads and the
// entity's latest policy: each CI read as a ci_result row with its ci.read event, each read of a ticket's fix merge
// request as a fix_merge row with its fix.read event, what came of an approved fix's merge as a fix_review_merge row with
// its fix.merged or fix.merge_refused event, and each preview, release and rollback
// as its event. control's release checks read ci_result; its synthetic checks read release.deployed and
// release.rolled_back.
import type pg from "pg";
import { blockedBy, type OwnerStop, type StopScope, type Subject } from "../../core/authority/hold.ts";
import type { ActionKind } from "../../core/authority/kinds.ts";
import type { ReleaseRefusal } from "../../core/authority/release.ts";
import { newId } from "../../core/ids.ts";
import type { BusinessId, ConnectorId, HoldId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Called, ClaimRefusal, DeployedRelease, Recorded, Reviewed } from "./deploy.ts";
import { type Builds, type Ended, LOST_MS, type OpenBuild } from "./image.ts";

// An owner stop's hold row, as executor.ts reads one.
export const stopOf = (h: Record<string, unknown>): OwnerStop => {
	const ref = h.scope_ref as never;
	const s: StopScope =
		h.scope === "action_class"
			? { scope: "action_class", business: ref, kind: h.kind as ActionKind }
			: h.scope === "business"
				? { scope: "business", business: ref, except: h.except_kinds as ActionKind[] }
				: h.scope === "entity"
					? { scope: "entity", entity: ref }
					: { scope: "portfolio" };
	return { ...s, id: h.id as HoldId, class: "stop", placed_at: new Date(String(h.placed_at)).toISOString() as Instant };
};

const has = async (c: pg.ClientBase, type: "release.deployed" | "release.rolled_back", release: string): Promise<boolean> =>
	Boolean((await c.query("select from event where type = $1 and payload ->> 'action_request' = $2", [type, release])).rowCount);

export function deliveryRecord(cfg: { pool: pg.Pool; entity: LegalEntityId }): (r: Recorded) => Promise<void> {
	return async (r) => {
		const c = await cfg.pool.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
			const p = r.payload;
			// Two rollbacks that passed their call rows before either recorded switch to the same revision, and two resends
			// of a release whose record was lost both find it serving; the second of each records nothing.
			if ((r.type === "release.rolled_back" || r.type === "release.deployed") && (await has(c, r.type, String(p.action_request)))) {
				await c.query("commit");
				return;
			}
			if (r.type === "ci.read" && p.pipeline !== null)
				await c.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, $3, $4, $5, $6, $7)", [r.business, p.commit, p.pipeline, p.status, p.green, JSON.stringify(p.jobs), p.at]);
			if (r.type === "fix.read")
				await c.query("insert into fix_merge (business, ticket, merge_request, release_commit, merge_commit, merged_at, fixed, read_at) values ($1, $2, $3, $4, $5, $6, $7, $8)", [r.business, p.ticket, p.merge_request, p.commit, p.merge_commit, p.merged_at, p.fixed, p.at]);
			// One outcome for each review, so a second merge of one, such as a restarted executor's, records nothing.
			if (r.type === "fix.merged" || r.type === "fix.merge_refused") {
				const row = [p.review, r.type === "fix.merged", p.merge_commit ?? null, p.reason ?? null, p.detail ?? null, p.at];
				if (!(await c.query("insert into fix_review_merge (review, merged, merge_commit, reason, detail, at) values ($1, $2, $3, $4, $5, $6) on conflict (review) do nothing", row)).rowCount) {
					await c.query("commit");
					return;
				}
			}
			const append = (type: string, payload: Record<string, unknown>) =>
				c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5)", [newId("event"), type, cfg.entity, r.business, payload]);
			await append(r.type, p);
			// A traffic switch's outcome, as executor.ts records a call's: its receipt and action.executed, which authority's
			// finish reads to move the release from executing to succeeded, or to failed for a switch the provider refused.
			if (r.type === "release.deployed" || r.type === "release.rolled_back" || (r.type === "release.write_failed" && p.action_request)) {
				const receipt = newId("receipt");
				const trigger = r.type === "release.write_failed" ? "no_effect_confirmed" : "effect_confirmed";
				const result =
					r.type === "release.write_failed"
						? { operation: p.operation, answer: "refused", status: p.status, effect: null, trigger }
						: { operation: "app.update", answer: "effect", effect: null, trigger, revision: r.type === "release.deployed" ? p.revision : p.to };
				await c.query("insert into receipt (id, action_request, capability, result, recorded_at) values ($1, $2, $3, $4, $5)", [receipt, p.action_request, p.capability, result, p.at]);
				await append("action.executed", { action_request: p.action_request, capability: p.capability, receipt, trigger });
			}
			await c.query("commit");
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	};
}

// A write's provider.called row, committed before the write is sent (G-70). A release's switch claims its
// capability's nonce in the same transaction, with executor.ts's claim statement, so a capability switches traffic
// once, and checks G-60 there again with release_refusal() under the chain heads, so a ticket filed or a check failed
// after control's recheck stops it; on a refusal nothing is committed and the reason comes back. A rollback claims
// nothing. Under the same lock, every write is refused as release_in_flight while another write to the app is in flight
// (0038's app_in_flight), so the database serializes the writes to one app.
export function deliveryCalled(cfg: { pool: pg.Pool; entity: LegalEntityId }): (x: Called) => Promise<ClaimRefusal | null> {
	return async (x) => {
		const c = await cfg.pool.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
			const refused = async (r: ClaimRefusal) => (await c.query("rollback"), r);
			const release = "request" in x ? x : null;
			// A write an owner stop covers is never sent (send.ts's direct), so it commits no row that would hold the app:
			// the stop refuses the row here, as executor.ts's recordCall refuses a call's row (G-20). A release's switch and
			// its rollback are deploy.release calls; a preview's write is a write no request covers.
			const stops = (await c.query("select * from hold where class = 'stop' and released_at is null")).rows.map(stopOf);
			const subject: Subject = { entity: cfg.entity, business: x.business, kind: release ? "deploy.release" : "write", connector: "connector" in x ? (x.connector as ConnectorId) : null, expires_at: null, approvals: [] };
			if (blockedBy(subject, { holds: [], stops, revoked: new Set() }, new Date().toISOString() as Instant).length) return await refused("owner_stop");
			if (release && !release.claim && (await has(c, "release.rolled_back", release.request))) return await refused("already_rolled_back");
			// A release's claim checks its app below, with G-60; a rollback or a preview checks it here.
			if (!release?.claim && (await c.query("select app_in_flight($1, $2, $3, $4, $5) as busy", [x.business, x.app, release?.request ?? null, "preview" in x ? x.preview : null, "preview" in x ? x.run : null])).rows[0].busy)
				return await refused("release_in_flight");
			const payload =
				"preview" in x
					? { connector: x.connector, app: x.app, preview: x.preview, run: x.run, operation: x.operation, call_sha256: x.call_sha256 }
					: { action_request: x.request, ...(x.claim ? { capability: x.claim.capability, nonce: x.claim.nonce } : {}), ...(x.check ? { check: x.check } : {}), operation: x.operation, call_sha256: x.call_sha256 };
			await c.query("select append_event($1, 'provider.called', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), cfg.entity, x.business, payload]);
			if (release?.claim) {
				const { claim } = release;
				const k = await c.query(
					`update capability k set claimed_at = clock_timestamp() from action_request q
					where k.id = $1 and k.nonce = $2 and k.claimed_at is null and q.id = k.action_request and q.state = 'ready' and k.expires_at > clock_timestamp()`,
					[claim.capability, claim.nonce],
				);
				if (k.rowCount !== 1) {
					const why = (await c.query("select k.claimed_at is not null as claimed, q.state, k.expires_at <= clock_timestamp() as expired from capability k join action_request q on q.id = k.action_request where k.id = $1", [claim.capability])).rows[0];
					return await refused(why?.claimed ? "already_claimed" : why && why.state !== "ready" ? "not_ready" : why?.expired ? "expired" : "unknown_capability");
				}
				const gate = (await c.query("select release_refusal(action, id) as why from action_request where id = $1", [release.request])).rows[0]?.why as ReleaseRefusal | null | undefined;
				if (gate !== null) return await refused(gate ?? "unknown_capability");
			}
			await c.query("commit");
			return null;
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	};
}

// An approved review with no outcome yet, as a QA worker signed it: control names only its id.
export async function reviewedOf(pool: pg.Pool, entity: LegalEntityId, review: string): Promise<Reviewed | null> {
	const r = (
		await pool.query(
			`select r.business, r.ticket, r.merge_request, r.commit_sha as commit from fix_review r join business b on b.id = r.business and b.entity = $1
			where r.id = $2 and r.approved and not exists (select from fix_review_merge m where m.review = r.id)`,
			[entity, review],
		)
	).rows[0];
	return r ? { business: r.business, ticket: r.ticket, merge_request: Number(r.merge_request), commit: r.commit } : null;
}

// A release's release.deployed payload, which a rollback reads for its app and named rollback, where its
// release.rolled_back, if any, went, and whether its rollback has a provider.called row and no outcome: the release's
// switch has its outcome, so its request's only write in flight is its rollback's.
export async function deployedOf(pool: pg.Pool, release: string): Promise<DeployedRelease | null> {
	const r = (
		await pool.query(
			`select d.payload, (select b.payload ->> 'to' from event b where b.type = 'release.rolled_back' and b.payload ->> 'action_request' = $1 order by b.seq desc limit 1) as rolled_back_to,
				app_in_flight(d.payload ->> 'business', d.payload ->> 'app', null, null) and not app_in_flight(d.payload ->> 'business', d.payload ->> 'app', $1, null) as rollback_called
			from event d where d.type = 'release.deployed' and d.payload ->> 'action_request' = $1 order by d.seq desc limit 1`,
			[release],
		)
	).rows[0];
	return r
		? { business: r.payload.business, capability: r.payload.capability, app: r.payload.app, revision: r.payload.revision, rollback: r.payload.rollback, rolled_back_to: r.rolled_back_to, rollback_called: r.rollback_called === true }
		: null;
}

// The image a preview of the commit runs: the one its build ended with, or null while it has none (0077's image_build).
export const imageOf = async (pool: pg.Pool, business: BusinessId, commit: string): Promise<string | null> =>
	(await pool.query("select image from image_build where business = $1 and commit_sha = $2 and state = 'built'", [business, commit])).rows[0]?.image ?? null;

// The ventures' image builds as rows and events (L141). A venture's newest commit is the one whose first green read is
// its latest, since a preview or a release reads an older commit's CI again. A commit whose latest read is red, one with
// a build under way or a verdict, one Azure interrupted too often and one it refused in the last ten minutes wait.
export function buildRecord(cfg: { pool: pg.Pool; entity: LegalEntityId; now: () => number }): Builds {
	const iso = (ms = cfg.now()) => new Date(ms).toISOString();
	// A row's change and its event, in one transaction.
	async function write<T>(body: (c: pg.PoolClient) => Promise<{ value: T; business: BusinessId; type: string; payload: Record<string, unknown> }>): Promise<T> {
		const c = await cfg.pool.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
			const x = await body(c);
			await c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5)", [newId("event"), x.type, cfg.entity, x.business, x.payload]);
			await c.query("commit");
			return x.value;
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	}
	const moved = (id: string, r: pg.QueryResult) => {
		if (!r.rowCount) throw new Error(`no image build ${id}`);
		return r.rows[0] as { business: BusinessId; commit_sha: string; run: string | null };
	};
	return {
		due: async () =>
			(
				await cfg.pool.query(
					`select g.business, g.commit_sha as commit from (
						select distinct on (r.business) r.business, r.commit_sha from ci_result r join business b on b.id = r.business
						where b.entity = $1 and b.state not in ('winding_down', 'commercially_closed', 'financially_closed') and r.green
						group by r.business, r.commit_sha order by r.business, min(r.id) desc
					) g
					where (select l.green from ci_result l where l.business = g.business and l.commit_sha = g.commit_sha order by l.id desc limit 1)
					and not exists (select from image_build i where i.business = g.business and i.commit_sha = g.commit_sha
						and (i.state in ('queued', 'running', 'built', 'failed') or i.state = 'refused' and i.ended_at > $2))
					order by g.business`,
					[cfg.entity, iso(cfg.now() - LOST_MS)],
				)
			).rows as { business: BusinessId; commit: string }[],
		open: async () =>
			(
				await cfg.pool.query(
					`select i.id::text, i.business, i.commit_sha as commit, i.run, i.queued_at,
						(select count(*)::int from image_build e where e.business = i.business and e.commit_sha = i.commit_sha and e.state = 'interrupted') + 1 as tries
					from image_build i join business b on b.id = i.business where b.entity = $1 and i.state in ('queued', 'running') order by i.id`,
					[cfg.entity],
				)
			).rows.map((r) => ({ ...r, queued_at: new Date(r.queued_at).toISOString() })) as OpenBuild[],
		queue: (business, commit) =>
			write(async (c) => {
				const { id } = (await c.query("insert into image_build (business, commit_sha, queued_at) values ($1, $2, $3) returning id::text", [business, commit, iso()])).rows[0] as { id: string };
				return { value: id, business, type: "image_build.queued", payload: { build: id, commit, at: iso() } };
			}),
		running: async (id, run) => void moved(id, await cfg.pool.query("update image_build set state = 'running', run = $2 where id = $1 returning business, commit_sha, run", [id, run])),
		end: (id, ended: Ended) =>
			write(async (c) => {
				const [image, detail] = ended.state === "built" ? [ended.image, null] : [null, ended.detail.slice(0, 4_000)];
				const b = moved(id, await c.query("update image_build set state = $2, image = $3, detail = $4, ended_at = $5 where id = $1 returning business, commit_sha, run", [id, ended.state, image, detail, iso()]));
				// The log's end stays in the row: a venture's own code wrote it.
				return { value: undefined, business: b.business, type: "image_build.ended", payload: { build: id, commit: b.commit_sha, run: b.run, state: ended.state, image, at: iso() } };
			}),
	};
}
