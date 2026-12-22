// control's side of venture releases (build plan PR-12e, docs/spec/16-objectives-and-delivery.md#releases and
// #qa-and-tickets): QA's release check on the preview revision, which deploy.release's checks read, and the hourly
// synthetic checks. A failed check files a ticket through delivery's fileIn (PR-12d's tickets), once per open problem,
// under the venture's lock so overlapping runs file it once: an hour that finds the same check still failing records
// the run against the open ticket. A failed check within an hour after a release, or at the first run that checks it
// while it serves, makes the executor roll back to the release's named rollback, only the venture's latest release and
// once a run, and the ticket is an S1. An S1 names what it breaks: the check's own, or checkout when the check names
// none, since the site's journeys failed with it.
import type pg from "pg";
import type { SignedCapability } from "../../core/authority/capability.ts";
import { ACTION_KINDS, type ActionKind } from "../../core/authority/kinds.ts";
import { type ActionRequestId, newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Authority } from "../authority/authority.ts";
import { type Breaks, SEVERITIES, type Severity } from "../../core/tickets/tickets.ts";
import type { Delivery } from "./delivery.ts";

export type Refusal = { ok: false; reason: string; message: string };
const OPEN = ["new", "triaged", "in_progress", "in_review", "verifying"];

// A finding of QA's release check: the pinned impeccable detector's (`detect --json`: its antipattern, severity and
// file or page) or its `/impeccable audit`'s (P0 to P3). `where` is the file, page or component it names.
export type Finding = { rule: string; severity: string; where: string; summary: string };
// Findings become tickets by severity (docs/spec/16-objectives-and-delivery.md#design-work-uses-impeccable). An audit's
// P0 blocks a task and its P1 is fixed before release, so both are S2, which G-60 lets no release ship past; P2 is a
// minor function, S3; P3 and the detector's warnings and advisories are cosmetic, S4; a detector error is S3. An S1
// names what it breaks, which only triage decides, so no finding files one.
export const FINDING_SEVERITY: Readonly<Record<string, Severity>> = { P0: "S2", P1: "S2", P2: "S3", P3: "S4", error: "S3", warning: "S4", advisory: "S4" };
// The pinned detector's rules that test a WCAG A or AA criterion, whatever severity it reports them at: the audit rates
// a WCAG AA violation P1, "Fix before release", so each is S2. At 89dd7ea, `detect --list-rules --json` tags only
// low-contrast so ("Text does not meet WCAG AA contrast requirements"; undersized-ui-text says WCAG sets no floor).
export const WCAG_RULES: ReadonlySet<string> = new Set(["low-contrast"]);
export const severityOf = (f: Finding): Severity => (WCAG_RULES.has(f.rule) ? "S2" : FINDING_SEVERITY[f.severity]!);
const findingKey = (f: Finding) => `${f.rule} in ${f.where}`;
const badFinding = (f: Finding) =>
	![f.rule, f.where, f.summary].every((s) => typeof s === "string" && s.trim().length > 0 && s.length <= 200) || !Object.hasOwn(FINDING_SEVERITY, f.severity);

// A check as packages/control/checks/checks.json defines it, and one run's result (packages/control/checks/run.ts).
export type CheckDef = { name: string; breaks: readonly Breaks[]; severity: Severity };
export type CheckResult = { check: string; passed: boolean; evidence: Record<string, unknown> | null };
// The executor's rollback port: traffic back to the release's named rollback, recorded as release.rolled_back.
export type Rollback = (r: { business: string; release: string; check: string; at: string }) => Promise<{ revision: string }>;
// The checks' port: each operating venture's site, run now.
export type Sites = (at: string) => Promise<{ business: string; results: CheckResult[] }[]>;
// An hourly run's start, read from the database before its checks run: the general chain's last seq and the database's
// clock.
type Horizon = { seq: string; now: Date };

export function releases(cfg: { pool: pg.Pool; delivery: Pick<Delivery, "fileIn">; checks: readonly CheckDef[]; rollback: Rollback }) {
	const { pool } = cfg;
	const event = (c: pg.ClientBase, type: string, entity: string, business: string, payload: Record<string, unknown>, role: string | null) =>
		c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6)", [newId("event"), type, entity, business, payload, role]);
	// The venture's synthetic tickets are read and filed in one transaction under its lock, which overlapping hourly runs
	// take in turn (the loop's lock is per planned time), so the second reads the first's ticket and files none.
	async function filing<T>(business: string, body: (c: pg.PoolClient) => Promise<T>): Promise<T> {
		const c = await pool.connect();
		try {
			await c.query("begin");
			await c.query("select pg_advisory_xact_lock(hashtext('theoffice synthetic tickets'), hashtext($1))", [business]);
			const v = await body(c);
			await c.query("commit");
			return v;
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	}

	// QA's release check of a commit on its preview revision, recorded with its findings' tickets in one transaction. Only
	// a QA worker of the venture records one, and only of a preview the executor made: the commit's latest CI read is
	// green, and its release.previewed event names this revision, <app>--<the commit's first 12 digits>. The database
	// refuses the same rows. Each finding becomes a ticket by its severity, filed by QA, or keeps the open ticket a check
	// of an earlier commit filed for the same rule and place, or the won't-fix ticket the GM closed it with, until the
	// finding's severity rises. On a caller's open transaction, such as a tool call's (G-70: after its agent.tool_called
	// row), the check runs in a savepoint on its connection and commits with the caller's rows, or not at all.
	async function checkPreview(x: { entity: string; business: string; commit: string; revision: string; by: string; passed: boolean; findings: readonly Finding[]; at: string }, db?: pg.PoolClient): Promise<{ ok: true; preview_check: string; tickets: string[] } | Refusal> {
		if (x.findings.some(badFinding)) return { ok: false, reason: "bad_finding", message: `a finding names its rule, place and summary, and a severity of ${Object.keys(FINDING_SEVERITY).join(", ")}` };
		const c = db ?? (await pool.connect());
		const [open, keep, undo] = db ? ["savepoint preview_check", "release savepoint preview_check", "rollback to savepoint preview_check"] : ["begin", "commit", "rollback"];
		const refused = async (r: Refusal) => (await c.query(undo), r);
		try {
			await c.query(open);
			const role = (await c.query("select r.name, r.business, b.entity from role r left join business b on b.id = $2 where r.id = $1", [x.by, x.business])).rows[0];
			if (!role || role.name !== "qa" || role.business !== x.business || role.entity !== x.entity) return await refused({ ok: false, reason: "not_qa", message: "a QA worker of the venture records its release check" });
			const previewed = await c.query(
				`select from event e where e.type = 'release.previewed' and e.business = $1 and e.payload ->> 'commit' = $2 and e.payload ->> 'revision' = $3 and $3 = (e.payload ->> 'app') || '--' || left($2, 12)
				and (select g.green from ci_result g where g.business = $1 and g.commit_sha = $2 order by g.id desc limit 1)`,
				[x.business, x.commit, x.revision],
			);
			if (!previewed.rowCount) return await refused({ ok: false, reason: "not_previewed", message: `${x.revision} is no preview the executor made of ${x.commit} with green CI` });
			const id = String((await c.query("insert into preview_check (business, commit_sha, revision, qa_role, passed, findings, checked_at) values ($1, $2, $3, $4, $5, $6, $7) returning id", [x.business, x.commit, x.revision, x.by, x.passed, JSON.stringify(x.findings), x.at])).rows[0].id);
			await event(c, "release.checked", x.entity, x.business, { preview_check: id, commit: x.commit, revision: x.revision, passed: x.passed, findings: x.findings.length }, x.by);
			const tickets: string[] = [];
			for (const f of x.findings) {
				const open = (await c.query("select id from ticket where business = $1 and source = 'release_check' and state = any($2) and evidence ->> 'finding' = $3 order by id limit 1", [x.business, OPEN, findingKey(f)])).rows[0]?.id;
				if (open) {
					tickets.push(open);
					continue;
				}
				// The GM's won't-fix of the same finding holds until the finding's severity rises above the one it closed at.
				const closed = (await c.query("select id, evidence from ticket where business = $1 and source = 'release_check' and state = 'wont_fix' and evidence ->> 'finding' = $2 order by id desc limit 1", [x.business, findingKey(f)])).rows[0];
				if (closed && SEVERITIES.indexOf(severityOf(f)) >= SEVERITIES.indexOf(severityOf(closed.evidence as Finding))) {
					tickets.push(closed.id);
					continue;
				}
				const filed = await cfg.delivery.fileIn(c, {
					entity: x.entity, business: x.business, by: x.by, kind: "bug", severity: severityOf(f), breaks: [], summary: `${f.rule}: ${f.summary}`.slice(0, 200),
					source: "release_check", found_by: `release check of ${x.revision}`.slice(0, 200), evidence: { finding: findingKey(f), ...f, preview_check: id, commit: x.commit }, key_result: null, at: x.at,
				});
				if (!filed.ok) return await refused(filed);
				tickets.push(filed.ticket);
			}
			await c.query(keep);
			return { ok: true, preview_check: id, tickets };
		} catch (e) {
			await c.query(undo).catch(() => {});
			throw e;
		} finally {
			if (!db) (c as pg.PoolClient).release();
		}
	}

	// The venture's live release when the run began: its latest release.deployed by record order, up to the run's
	// horizon, the last event of the general chain, where release events are, recorded before its checks ran, that is
	// not rolled back by that horizon either, so a rollback an overlapping run records while this run's checks run leaves
	// this run judging the release it checked. event.seq counts each chain on its own, so the horizon is that chain's.
	// A failure rolls it back
	// when it was recorded within the hour before the run began, by the database's clock, which stamps both, or when it
	// is unchecked: no recorded run named it as its live release, so a missed hourly run, or a run that stopped before
	// recording its checks, leaves it for the next run. A release a later one hid, live again after that one's rollback,
	// is unchecked until a run names it.
	async function liveRelease(business: string, horizon: Horizon): Promise<{ release: string; judge: boolean } | null> {
		const r = await pool.query(
			`select d.payload ->> 'action_request' as release, d.at > $2::timestamptz - interval '1 hour'
				or not exists (select from synthetic_run s where s.business = $1 and s.release = d.payload ->> 'action_request') as judge
			from event d where d.business = $1 and d.chain = 'general' and d.type = 'release.deployed' and d.seq <= $3
				and not exists (select from event b where b.business = $1 and b.type = 'release.rolled_back' and b.payload ->> 'action_request' = d.payload ->> 'action_request' and b.chain = 'general' and b.seq <= $3)
			order by d.seq desc limit 1`,
			[business, horizon.now, horizon.seq],
		);
		return r.rows[0] ? { release: r.rows[0].release, judge: r.rows[0].judge === true } : null;
	}

	// A synthetic check's ticket, filed on filing's transaction: an S1, which names what the check breaks or checkout, for
	// a check at S1 or a failure that rolled a release back; otherwise the check's own severity.
	async function fileCheck(c: pg.PoolClient, x: { entity: string; business: string; check: string; at: string; rolled: string | null; evidence: Record<string, unknown> }): Promise<string> {
		const def = cfg.checks.find((d) => d.name === x.check);
		const s1 = x.rolled !== null || !def || def.severity === "S1";
		const filed = await cfg.delivery.fileIn(c, {
			entity: x.entity, business: x.business, by: null, kind: "bug", severity: s1 ? "S1" : def.severity,
			breaks: s1 ? (def?.breaks.length ? [...def.breaks] : ["checkout"]) : [],
			summary: `The ${x.check} check fails${x.rolled ? " after a release, rolled back" : ""}`.slice(0, 200),
			source: "synthetic_check", found_by: `synthetic check ${x.check}`, evidence: { ...x.evidence, ...(x.rolled ? { rolled_back: x.rolled } : {}) }, key_result: null, at: x.at,
		});
		if (!filed.ok) throw new Error(`synthetic check ${x.check}: ${filed.reason}`);
		return filed.ticket;
	}

	// The S1 of each of the venture's rolled-back releases, filed once from its release.rolled_back event, so a run after
	// a crash between a rollback and its filing still files it. Each rolled-back release's ticket, by release.
	const rollbackTickets = (entity: string, business: string, at: string): Promise<{ tickets: Map<string, string>; filed: string[] }> =>
		filing(business, async (c) => {
			const rows = (
				await c.query(
					`select b.payload ->> 'action_request' as release, b.payload ->> 'check' as check, b.payload ->> 'from' as "from", b.payload ->> 'to' as "to",
					(select t.id from ticket t where t.business = $1 and t.source = 'synthetic_check' and t.evidence ->> 'rolled_back' = b.payload ->> 'action_request' order by t.id limit 1) as ticket
					from event b where b.business = $1 and b.type = 'release.rolled_back' order by b.seq`,
					[business],
				)
			).rows;
			const tickets = new Map<string, string>();
			const filed: string[] = [];
			for (const r of rows) {
				const ticket = r.ticket ?? (await fileCheck(c, { entity, business, check: r.check, at, rolled: r.release, evidence: { check: r.check, from: r.from, to: r.to } }));
				if (!r.ticket) filed.push(ticket);
				tickets.set(r.release, ticket);
			}
			return { tickets, filed };
		});

	// A rollback whose switch went out and whose record was lost: its provider.called row, which names the failed check,
	// has no release.rolled_back. The executor's rollback records it when the rollback revision serves, and sends it again
	// when the release's still does, so a run calls it again before it files the rollbacks' S1s.
	async function settleRollbacks(business: string, at: string): Promise<void> {
		const rows = (
			await pool.query(
				`select distinct on (p.payload ->> 'action_request') p.payload ->> 'action_request' as release, p.payload ->> 'check' as check from event p
				where p.type = 'provider.called' and p.business = $1 and p.payload ? 'action_request' and not (p.payload ? 'capability')
					and exists (select from event d where d.type = 'release.deployed' and d.business = $1 and d.payload ->> 'action_request' = p.payload ->> 'action_request')
					and not exists (select from event b where b.type = 'release.rolled_back' and b.business = $1 and b.payload ->> 'action_request' = p.payload ->> 'action_request')
				order by p.payload ->> 'action_request', p.seq`,
				[business],
			)
		).rows;
		for (const r of rows) await cfg.rollback({ business, release: r.release, check: String(r.check), at });
	}

	// One hourly run: every venture's checks, each recorded; a failure files or keeps its ticket, and first rolls back the
	// venture's latest release of the last hour, or unchecked, whose S1 is filed from the recorded rollback. A
	// venture whose run fails stops no other venture's: the run fails once every venture has run, naming the ones that
	// failed.
	async function hourly(x: { entity: string; at: string; sites: Sites }): Promise<{ failed: string[]; rolled_back: string[]; tickets: string[] }> {
		const out = { failed: [] as string[], rolled_back: [] as string[], tickets: [] as string[] };
		const errors: string[] = [];
		const head = (await pool.query("select coalesce(max(seq), 0) as seq, now() as now from event where chain = 'general'")).rows[0];
		const horizon: Horizon = { seq: String(head.seq), now: head.now };
		// A venture listed twice is checked once, from its first listing, so a run rolls it back at most once.
		const seen = new Set<string>();
		const sites = (await x.sites(x.at)).filter((site) => !seen.has(site.business) && seen.add(site.business));
		for (const site of sites) {
			try {
				await checkSite({ ...x, horizon }, site, out);
			} catch (e) {
				errors.push(`${site.business}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		if (errors.length) throw new Error(`the hourly checks failed for ${errors.join("; ")}`);
		return out;
	}

	// One venture's checks in an hourly run. The run rolls back at most one release, the one it checked: the first failing
	// check rolls it back, and a later failing check files or keeps its own ticket. Tickets are filed as the checks are
	// judged, and the run's rows are recorded together at the end, so a run that stops first, its rollback refused or
	// control down, records no check: its release stays unchecked and the next run judges it again.
	async function checkSite(x: { entity: string; at: string; horizon: Horizon }, site: Awaited<ReturnType<Sites>>[number], out: { failed: string[]; rolled_back: string[]; tickets: string[] }): Promise<void> {
		await settleRollbacks(site.business, x.at);
		out.tickets.push(...(await rollbackTickets(x.entity, site.business, x.at)).filed);
		const live = await liveRelease(site.business, x.horizon);
		let release = live?.judge ? live.release : null;
		const rows: { r: CheckResult; ticket: string | null; rolled: string | null }[] = [];
		for (const r of site.results) {
			const def = cfg.checks.find((d) => d.name === r.check);
			let ticket: string | null = null;
			let rolled: string | null = null;
			if (!r.passed && def) {
				out.failed.push(`${site.business}/${r.check}`);
				if (release) {
					await cfg.rollback({ business: site.business, release, check: r.check, at: x.at });
					rolled = release;
					release = null;
					out.rolled_back.push(rolled);
					const after = await rollbackTickets(x.entity, site.business, x.at);
					out.tickets.push(...after.filed);
					ticket = after.tickets.get(rolled) ?? null;
				} else {
					// The check's open ticket, which an earlier run filed, even one that stopped before recording its rows.
					ticket = await filing(site.business, async (c) => {
						const open = (await c.query("select id from ticket where business = $1 and source = 'synthetic_check' and found_by = $2 and state = any($3) order by filed_at desc, id desc limit 1", [site.business, `synthetic check ${r.check}`, OPEN])).rows[0]?.id;
						if (open) return String(open);
						// A run that throws returns no `out`, so a filing that fails to commit is never reported.
						const filed = await fileCheck(c, { entity: x.entity, business: site.business, check: r.check, at: x.at, rolled: null, evidence: r.evidence ?? {} });
						out.tickets.push(filed);
						return filed;
					});
				}
			}
			rows.push({ r, ticket, rolled });
		}
		const c = await pool.connect();
		try {
			await c.query("begin");
			for (const { r, ticket, rolled } of rows) {
				await c.query("insert into synthetic_run (business, check_name, passed, evidence, ran_at, ticket, rolled_back, release) values ($1, $2, $3, $4, $5, $6, $7, $8)", [site.business, r.check, r.passed, r.passed ? null : JSON.stringify(r.evidence ?? {}), x.at, ticket, rolled, live?.release ?? null]);
				await event(c, "synthetic.checked", x.entity, site.business, { check: r.check, passed: r.passed, ticket, rolled_back: rolled }, null);
			}
			await c.query("commit");
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	}

	// The check that found a ticket passes on the released code: QA's verify names this run.
	const lastPass = async (business: string, check: string): Promise<string | null> =>
		(await pool.query("select id from synthetic_run where business = $1 and check_name = $2 and passed order by id desc limit 1", [business, check])).rows[0]?.id?.toString() ?? null;

	return { checkPreview, hourly, liveRelease, lastPass };
}
export type Releases = ReturnType<typeof releases>;

// An approved deploy.release goes to the executor (docs/spec/03-domain-model.md, the action request's `ready` row:
// "`control` issues a capability and the executor claims it"). Each run takes every deploy.release of the entity that
// is approved, or ready with no claimed capability: a release has no spend, so `reserve` makes it ready at once, then
// `issue` signs its capability, which authority refuses unless G-60 still holds, and `execute` hands it to the
// executor's /execute. A resend of an unclaimed capability is harmless, since the executor's claim takes it once, so a
// run that stopped anywhere is finished by the next. An expired capability moves its request to expired in `issue`.
// An approved gitlab.create_project, which has no spend either, goes the same way: the executor's /execute runs both
// kinds, and nothing else sends a venture's project request (A14, docs/spec/18-venture-infrastructure.md).
// L42: so does every external kind the executor runs through its core (executor.ts's execute: the claim, the digest
// check, the connector, provider.called first), such as an approved mail.send or refund. `reserve` reserves treasury
// money for a kind with spend that draws on it, and makes the rest ready at once. A library.publish, which the approval
// of its version files (packages/control/library), goes to the executor's own /library/publish as `publish` (B3). An
// infra.change runs under its plan's infra grant (packages/control/infra), so this run never sends one. Internal kinds
// get no capability.
export const OWN_PATH: readonly ActionKind[] = ["infra.change", "library.publish"];
export const CORE_KINDS: readonly ActionKind[] = (Object.keys(ACTION_KINDS) as ActionKind[]).filter((k) => ACTION_KINDS[k].effect === "external" && !OWN_PATH.includes(k) && k !== "deploy.release" && k !== "gitlab.create_project");
export type Dispatched = { request: string; kind: string; outcome: unknown };
export function releaseDispatch(cfg: { pool: pg.Pool; entity: string; authority: Pick<Authority, "reserve" | "issue">; execute: (capability: SignedCapability) => Promise<unknown>; publish: (capability: SignedCapability) => Promise<unknown> }) {
	return async (at: Instant): Promise<Dispatched[]> => {
		const due = (
			await cfg.pool.query(
				`select q.id, q.state, q.action ->> 'kind' as kind from action_request q where q.action ->> 'entity' = $1 and (q.action ->> 'kind' in ('deploy.release', 'gitlab.create_project', 'library.publish')
				or q.action ->> 'kind' = any($2))
				and (q.state = 'approved' or (q.state = 'ready' and not exists (select from capability k where k.action_request = q.id and k.claimed_at is not null)))
				order by q.id`,
				[cfg.entity, CORE_KINDS],
			)
		).rows as { id: string; state: string; kind: string }[];
		const out: Dispatched[] = [];
		for (const q of due) {
			const request = q.id as ActionRequestId;
			if (q.state === "approved") {
				const r = await cfg.authority.reserve({ request, at });
				if (!r.ok) {
					out.push({ request: q.id, kind: q.kind, outcome: { ok: false, reason: r.reason } });
					continue;
				}
			}
			const issued = await cfg.authority.issue({ request, at });
			out.push({ request: q.id, kind: q.kind, outcome: issued.ok ? await (q.kind === "library.publish" ? cfg.publish : cfg.execute)({ payload: issued.value.payload, signature: issued.value.signature }) : { ok: false, reason: issued.reason } });
		}
		return out;
	};
}
