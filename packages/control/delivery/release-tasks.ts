// The tasks that carry a venture's launch plan, its release acts (docs/spec/16-objectives-and-delivery.md#releases) and
// its tickets' stages (#qa-and-tickets), opened from the records each waits on, as office_control:
//   gm.launch_plan        for the GM of a venture in incubating that has no provisioning plan
//   developer.release     for the venture's developer, when a commit's latest pipeline is green and it has no preview
//   qa.release_check      for the venture's QA, once for each preview revision release.previewed records
//   developer.release     again, naming the check, when QA passes a preview and the commit has no deploy.release
//   gm.release_approval   for the GM, when a deploy.release request waits on the GM
//   gm.launch_tests       for the GM of a venture in incubating with a posted sale, when an area not on file has evidence
//                         newer than the last such task's and no such task is open (G-43)
//   qa.triage_ticket      for the venture's QA, or its GM while it has none, for each new ticket
//   developer.fix_ticket  for the ticket's owner, each time an S2 to S4 becomes triaged. An S1 has its P0 task (delivery.ts)
//   qa.review_fix         for a QA of the venture that is no fixer of the ticket, each time its merge request waits for a
//                         review and no session is still pushing to it
//   developer.fix_ticket  again, for the developer who claimed an S2 to S4, when a review or a refused merge sent it back
//   qa.verify_ticket      for a QA of the venture that is no fixer of the ticket, each time its fix ships
// Each opener is a query for what is due and has no task yet, so a second call opens nothing (idempotent), and one
// session lock makes concurrent calls take turns. A venture without the role a task needs opens nothing until it hires one.
import { readFileSync } from "node:fs";
import type pg from "pg";
import type { Priority } from "../../core/tasks/registry.ts";
import { dueAt, type TicketPolicy } from "../../core/tickets/tickets.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { taskControl } from "../tasks/tasks.ts";
import type { Delivery } from "./delivery.ts";
import { EVIDENCE, LAUNCH_AREAS } from "../tools/launch.ts";

const DEVELOPER = "(select w.role from worker w where w.business = b.id and w.skill = 'developer' and w.state = 'active' order by w.hired_at, w.role limit 1)";
const QA = "(select r.id from role r where r.business = b.id and r.name = 'qa' order by r.id limit 1)";
// A QA worker who wrote no part of ticket t's fix reviews it and verifies it (SOD-11).
const OTHER_QA = "(select r.id from role r where r.business = b.id and r.name = 'qa' and r.id <> all (t.fixers) order by r.id limit 1)";
const GM = "(select r.id from role r where r.business = b.id and r.name = 'gm' order by r.id limit 1)";
// The newest event of venture b that is evidence of a launch-test area not on file (packages/control/tools/launch.ts).
// A GM's task names it, so the next task opens only for evidence that came after.
const NEWEST_UNTESTED = `select x.id from (${LAUNCH_AREAS.map(
	(area) => `select id, at from (${EVIDENCE[area]("b.entity", "b.id")}) s where not exists (select from launch_test l where l.business = b.id and l.area = '${area}')`,
).join(" union all ")}) x order by x.at desc, x.id collate "C" desc limit 1`;

// The ticket's latest move into its present state, whose event tells one round of a reopened ticket from the next.
const ENTERED = "(select e.id from event e where e.type = 'ticket.transitioned' and e.business = t.business and e.payload ->> 'ticket' = t.id and e.payload ->> 'to' = t.state order by e.seq desc limit 1)";
// The ticket t's fix tasks, k.
const FIXES = "from task k join task_type y on y.id = k.task_type where y.name in ('developer.fix_ticket', 'developer.fix_s1_ticket') and k.business = t.business and k.input ->> 'ticket' = t.id";
// An S1's work is P0, and an S2 to S4's is P2 (docs/spec/14-operating-loop.md#scheduling-and-usage).
const TICKET = `${ENTERED} as entered, case t.severity when 'S1' then 'P0' else 'P2' end as priority, t.due_at`;
const TICKETS: TicketPolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).tickets;
const inADay = (at: Instant) => new Date(Date.parse(at) + 86_400_000).toISOString();
// QA takes a ticket within a day, or by the ticket's own due time when that is sooner, as an S1's is.
const qaDue = (due: string | null, at: Instant) => (due && due < inADay(at) ? due : inADay(at));
// A fix is due when its ticket is. An S4 is due at the next planned release, no date, so its task gets an S3's time.
const fixDue = (due: string | null, at: Instant) => due ?? dueAt("S3", at, TICKETS)!;

// Each opener's query answers rows of (business, owner, input) that are due, and a ticket stage's also the ticket's
// class and due time, from which `deadline` sets the task's. Every other task has its type's class and a day. A row is
// already open when a task of the type in that business has the same input field `key`, the one that tells its tasks
// apart.
const OPENERS: readonly { type: string; key: string; due: string; deadline?: (due: string | null, at: Instant) => string }[] = [
	{
		type: "gm.launch_plan",
		key: "business",
		due: `select b.id as business, ${GM} as owner, jsonb_build_object('business', b.id) as input from business b
			where b.state = 'incubating' and not exists (select from provisioning_plan p where p.business = b.id)`,
	},
	{
		type: "developer.release",
		key: "commit",
		due: `select distinct on (c.business, c.commit_sha) b.id as business, ${DEVELOPER} as owner, jsonb_build_object('business', b.id, 'commit', c.commit_sha) as input
			from ci_result c join business b on b.id = c.business
			where c.green and c.id = (select max(l.id) from ci_result l where l.business = c.business and l.commit_sha = c.commit_sha)
			and exists (select from image_build i where i.business = c.business and i.commit_sha = c.commit_sha and i.state = 'built')
			and not exists (select from event e where e.type = 'release.previewed' and e.business = c.business and e.payload ->> 'commit' = c.commit_sha)
			order by c.business, c.commit_sha`,
	},
	{
		type: "qa.release_check",
		key: "revision",
		due: `select distinct on (e.business, e.payload ->> 'revision') b.id as business, ${QA} as owner,
			jsonb_build_object('business', b.id, 'commit', e.payload ->> 'commit', 'revision', e.payload ->> 'revision') as input
			from event e join business b on b.id = e.business where e.type = 'release.previewed' order by e.business, e.payload ->> 'revision', e.seq`,
	},
	{
		type: "developer.release",
		key: "preview_check",
		due: `select b.id as business, ${DEVELOPER} as owner, jsonb_build_object('business', b.id, 'commit', p.commit_sha, 'preview_check', p.id::text) as input
			from preview_check p join business b on b.id = p.business
			where p.passed and not exists (select from action_request q where q.action ->> 'kind' = 'deploy.release' and q.action ->> 'business' = p.business and q.action ->> 'commit' = p.commit_sha)`,
	},
	{
		type: "gm.release_approval",
		key: "request",
		due: `select b.id as business, ${GM} as owner, jsonb_build_object('business', b.id, 'request', q.id) as input
			from action_request q join business b on b.id = q.action ->> 'business'
			where q.action ->> 'kind' = 'deploy.release' and q.state = 'pending_approval'
			and (select 'gm' = any(h.approvers) from approval_hop h where h.action_request = q.id order by h.hop desc limit 1)`,
	},
	{
		type: "gm.launch_tests",
		key: "evidence",
		due: `select b.id as business, ${GM} as owner, jsonb_build_object('business', b.id, 'evidence', n.id) as input
			from business b cross join lateral (${NEWEST_UNTESTED}) n
			where b.state = 'incubating' and exists (${EVIDENCE.checkout("b.entity", "b.id")})
			and not exists (select from task t join task_type y on y.id = t.task_type where y.name = 'gm.launch_tests' and t.business = b.id and t.state in ('open', 'claimed', 'waiting'))`,
	},
	{
		type: "qa.triage_ticket",
		key: "ticket",
		deadline: qaDue,
		due: `select b.id as business, coalesce(${QA}, ${GM}) as owner, jsonb_build_object('business', b.id, 'ticket', t.id) as input, ${TICKET}
			from ticket t join business b on b.id = t.business where t.state = 'new'`,
	},
	{
		type: "developer.fix_ticket",
		key: "triaged",
		deadline: fixDue,
		due: `select b.id as business, t.owner_role as owner, jsonb_build_object('business', b.id, 'ticket', t.id, 'triaged', ${ENTERED}) as input, ${TICKET}
			from ticket t join business b on b.id = t.business where t.state = 'triaged' and t.severity <> 'S1'`,
	},
	{
		type: "qa.review_fix",
		key: "round",
		deadline: qaDue,
		due: `select b.id as business, ${OTHER_QA} as owner, jsonb_build_object('business', b.id, 'ticket', t.id, 'round', fix_review_round(t.id)) as input, ${TICKET}
			from ticket t join business b on b.id = t.business where t.state = 'in_review' and t.pull_request ~ '^![1-9][0-9]{0,8}$'
			and not exists (select from fix_review r where r.round = fix_review_round(t.id))
			and not exists (select ${FIXES} and exists (select from agent_run a where a.task = k.id and a.finished_at is null))`,
	},
	{
		type: "developer.fix_ticket",
		key: "triaged",
		deadline: fixDue,
		due: `select b.id as business, t.claimed_by as owner, jsonb_build_object('business', b.id, 'ticket', t.id, 'triaged', ${ENTERED}) as input, ${TICKET}
			from ticket t join business b on b.id = t.business where t.state = 'in_progress' and t.severity <> 'S1'
			and exists (select from event e where e.id = ${ENTERED} and e.payload ->> 'from' = 'in_review')
			and not exists (select ${FIXES} and k.state in ('open', 'claimed', 'waiting'))`,
	},
	{
		type: "qa.verify_ticket",
		key: "shipped",
		deadline: qaDue,
		due: `select b.id as business, ${OTHER_QA} as owner,
			jsonb_build_object('business', b.id, 'ticket', t.id, 'shipped', ${ENTERED}) as input, ${TICKET}
			from ticket t join business b on b.id = t.business where t.state = 'verifying'`,
	},
];

export async function openReleaseTasks(pool: pg.Pool, tasks: Pick<ReturnType<typeof taskControl>, "open">, at: Instant): Promise<{ opened: number }> {
	const c = await pool.connect();
	let n = 0;
	try {
		await c.query("select pg_advisory_lock(hashtext('theoffice release tasks'))");
		try {
			for (const o of OPENERS) {
				const due = (
					await c.query(
						`select d.*, b.entity from (${o.due}) d join business b on b.id = d.business
						where d.owner is not null${o.deadline ? " and d.entered is not null" : ""} and not exists (select from task t join task_type y on y.id = t.task_type where y.name = $1 and t.business = d.business and t.input ->> $2 = d.input ->> $2)`,
						[o.type, o.key],
					)
				).rows;
				for (const d of due) {
					const r = await tasks.open({ type: o.type, entity: d.entity, business: d.business, owner: d.owner, creator: null, input: d.input, deadline: o.deadline?.(d.due_at?.toISOString() ?? null, at) ?? inADay(at), ...(o.deadline ? { priority: d.priority as Priority } : {}) });
					if (!r.ok) throw new Error(`${o.type} for ${d.business}: ${r.reason}: ${r.message}`);
					n++;
				}
			}
		} finally {
			await c.query("select pg_advisory_unlock(hashtext('theoffice release tasks'))");
		}
	} finally {
		c.release();
	}
	return { opened: n };
}

// An approved fix whose merge the executor refused goes back to its developer with the reason (16's Development, L140).
// A branch that moved on after its review waits for another review instead, which the round above opens. The move takes
// the ticket out of review, so a second call sends nothing back.
export async function returnFixes(pool: pg.Pool, tickets: Pick<Delivery, "requestChanges">, entity: string, at: Instant): Promise<{ returned: string[] }> {
	const due = (
		await pool.query(
			`select t.id as ticket, r.id::text as review, m.reason, m.detail from fix_review r join fix_review_merge m on m.review = r.id and m.reason <> 'head_moved'
			join ticket t on t.id = r.ticket and t.state = 'in_review' join business b on b.id = t.business and b.entity = $1
			where r.round = fix_review_round(t.id) order by t.id`,
			[entity],
		)
	).rows as { ticket: string; review: string; reason: string; detail: string | null }[];
	const returned: string[] = [];
	for (const { ticket, ...detail } of due) {
		const r = await tickets.requestChanges({ entity, ticket, by: null, detail, at });
		if (!r.ok && r.reason !== "wrong_state") throw new Error(`${ticket} did not go back to its developer: ${r.reason}: ${r.message}`);
		if (r.ok) returned.push(ticket);
	}
	return { returned };
}

// A failed build of a venture's image is a ticket for its developer, since no preview or release of that commit can run
// (L141). One is filed for the venture's latest build alone, once, and only while no ticket of an earlier build still
// waits for its fix: one whose fix already merged, so the new failure is not its own, keeps none from being filed.
export async function fileFailedBuilds(pool: pg.Pool, tickets: Pick<Delivery, "fileIn">, entity: string, at: Instant): Promise<{ filed: string[] }> {
	const filed: string[] = [];
	const c = await pool.connect();
	try {
		await c.query("begin");
		await c.query("select pg_advisory_xact_lock(hashtext('theoffice image build tickets'))");
		const due = (
			await c.query(
				`select i.* from (select distinct on (i.business) i.id::text, i.business, i.commit_sha, i.run, i.state, i.detail from image_build i order by i.business, i.id desc) i
				join business b on b.id = i.business and b.entity = $1 and b.state not in ('winding_down', 'commercially_closed', 'financially_closed')
				where i.state = 'failed' and exists (select from role g where g.business = i.business and g.name = 'gm')
				and not exists (select from ticket t where t.business = i.business and t.source = 'image_build' and (t.evidence ->> 'build' = i.id
					or t.state in ('new', 'triaged', 'in_progress')
					or t.state = 'in_review' and not exists (select from fix_review r join fix_review_merge m on m.review = r.id and m.merged where r.round = fix_review_round(t.id))))
				order by i.business`,
				[entity],
			)
		).rows as { id: string; business: string; commit_sha: string; run: string | null; detail: string }[];
		for (const b of due) {
			const r = await tickets.fileIn(c, {
				entity, business: b.business, by: null, kind: "bug", severity: "S2", breaks: [], summary: `The container image of commit ${b.commit_sha.slice(0, 12)} does not build`,
				source: "image_build", found_by: `image build ${b.id}`, evidence: { build: b.id, commit: b.commit_sha, run: b.run, log: b.detail }, key_result: null, at,
			});
			if (!r.ok) throw new Error(`the failed image build ${b.id} filed no ticket: ${r.reason}: ${r.message}`);
			filed.push(r.ticket);
		}
		await c.query("commit");
	} catch (e) {
		await c.query("rollback").catch(() => {});
		throw e;
	} finally {
		c.release();
	}
	return { filed };
}

// control ships each ticket whose fix a release carried (16's `in_review` row, G-54), which ends an S1's checkout hold: a
// ticket in review that a deployed release names in its `fixes`, whose merge request the executor read merged into the
// release's commit. The release was deployed after the ticket entered review, so a release of an earlier fix ships no
// reopened ticket, and it was not rolled back. The ticket's `released_in` is the release's action request, as a synthetic
// run names its release. delivery's ship moves a ticket once, so a second call ships nothing.
export async function shipFixes(pool: pg.Pool, tickets: Pick<Delivery, "ship">, entity: string, at: Instant): Promise<{ shipped: string[] }> {
	const due = (
		await pool.query(
			`select distinct on (t.id) t.id as ticket, q.id as release from event d
			join action_request q on q.id = d.payload ->> 'action_request' and q.action ->> 'entity' = $1
			join ticket t on t.business = d.business and t.state = 'in_review' and q.action -> 'fixes' ? t.id
			where d.type = 'release.deployed'
			and exists (select from fix_merge f where f.ticket = t.id and f.business = t.business and f.release_commit = q.action ->> 'commit' and f.fixed and t.pull_request = '!' || f.merge_request)
			and d.seq > (select max(e.seq) from event e where e.type = 'ticket.transitioned' and e.business = t.business and e.payload ->> 'ticket' = t.id and e.payload ->> 'to' = 'in_review')
			and not exists (select from event b where b.type = 'release.rolled_back' and b.payload ->> 'action_request' = q.id)
			order by t.id, d.seq desc`,
			[entity],
		)
	).rows as { ticket: string; release: string }[];
	const shipped: string[] = [];
	for (const { ticket, release } of due) {
		const r = await tickets.ship({ entity, ticket, release, at });
		// A move beside this one, such as a second control's ship, leaves the ticket out of review.
		if (!r.ok && r.reason !== "wrong_state") throw new Error(`the release ${release} did not ship ${ticket}: ${r.reason}: ${r.message}`);
		if (r.ok) shipped.push(ticket);
	}
	return { shipped };
}
