// What control asks the executor to do on the internal GitLab with the dispatch minute, while the VM runs (L138):
//   fixes       read whether a ticket's merge request reached a commit the venture may release, which a release that names
//               the ticket in `fixes` needs before anything ships past it (16, Releases)
//   merges      merge the reviewed commit of each approved fix whose ticket still waits for it (16, Development, L140)
//   exceptions  set the license exceptions a venture's CI passes to what its decided cases allow now (G-78), when a case
//               was decided or reopened since they were last set
//   archives    remove the runner of a closing venture's project and archive it, once its teardown reached it (18, Teardown,
//               L147). Nothing else is asked for an archived project
//   sandboxed   whether a developer's, designer's or QA's session runs, which keeps the VM from its idle stop.
// The executor reads no ticket, case or run, so control names each. Read as office_control.
import type pg from "pg";
import type { BusinessId, TicketId } from "../../core/ids.ts";
import { exceptionsOf } from "../../core/provisioning/license.ts";
import type { Instant } from "../../core/treasury/keys.ts";

export type FixRead = { business: BusinessId; ticket: TicketId; merge_request: number; commit: string };
// The executor reads the approved review itself, so what it merges is what a QA worker signed.
export type FixMerge = { business: BusinessId; review: string };
export type GitLabWork = { fixes: readonly FixRead[]; merges: readonly FixMerge[]; exceptions: readonly { business: BusinessId; exceptions: readonly string[] }[]; archives: readonly BusinessId[]; sandboxed: boolean };

type Db = pg.Pool | pg.ClientBase;

// Whether the executor archived the repository of the business `b` names.
export const ARCHIVED = (b: string) => `exists (select from event a where a.type = 'repository.archived' and a.business = ${b})`;
// Whether a gitlab.create_project run of the business made a project, one cut off after it did included.
export const projectMade = async (db: Db, business: string): Promise<boolean> =>
	(await db.query("select from action_request q join receipt r on r.action_request = q.id where q.action ->> 'kind' = 'gitlab.create_project' and q.action ->> 'business' = $1 and coalesce(r.result ->> 'project', r.result -> 'left' ->> 'project') is not null", [business])).rowCount! > 0;

// The dependencies a venture's decided license_exception cases allow now, from the case events in their chain's order.
export async function licenseExceptions(db: Db, entity: string, business: string): Promise<string[]> {
	const events = (
		await db.query(
			`select e.type, e.business, e.payload from event e where e.entity = $1 and e.type in ('case.opened', 'case.decided', 'case.reopened')
			and e.payload ->> 'case' in (select o.payload ->> 'case' from event o where o.entity = $1 and o.type = 'case.opened' and o.business = $2 and o.payload ->> 'reason' = 'license_exception')
			order by e.seq`,
			[entity, business],
		)
	).rows;
	return exceptionsOf(events, business);
}

// A venture may release a commit whose latest CI read is green, unless it was read before a commit it already released.
const RELEASABLE = `select c.business, c.commit_sha, row_number() over (partition by c.business order by c.id desc) as n from ci_result c join business b on b.id = c.business
	where b.entity = $1 and c.green and c.id = (select max(l.id) from ci_result l where l.business = c.business and l.commit_sha = c.commit_sha)
	and c.id > coalesce((select max(l.id) from ci_result l join event d on d.type = 'release.deployed' and d.business = l.business and d.payload ->> 'commit' = l.commit_sha where l.business = c.business), 0)`;
// The newest such commits asked about once the ticket's merge request is merged: a preview QA is checking stays among
// them while a few more merge. Until then one is enough, asked about every ten minutes. A read that found the fix is
// final, since a commit's ancestors never change; one that did not is asked for again an hour after a merge, since
// GitLab's compare can time out.
const COMMITS = 5;

export async function gitlabWork(db: Db, entity: string, at: Instant): Promise<GitLabWork> {
	const fixes = (
		await db.query(
			`select t.business, t.id as ticket, substr(t.pull_request, 2)::int as merge_request, c.commit_sha as commit from ticket t join (${RELEASABLE}) c on c.business = t.business and c.n <= ${COMMITS}
			where t.state = 'in_review' and t.pull_request ~ '^![1-9][0-9]{0,8}$' and not ${ARCHIVED("t.business")}
			and (c.n = 1 or exists (select from fix_merge m where m.ticket = t.id and '!' || m.merge_request = t.pull_request and m.merge_commit is not null))
			and not exists (select from fix_merge f where f.ticket = t.id and f.release_commit = c.commit_sha and '!' || f.merge_request = t.pull_request
				and (f.fixed or f.read_at > $2::timestamptz - case when f.merge_commit is null then interval '10 minutes' else interval '1 hour' end))
			order by t.id, c.n`,
			[entity, at],
		)
	).rows as FixRead[];
	const merges = (
		await db.query(
			`select r.business, r.id::text as review from fix_review r join ticket t on t.id = r.ticket and t.state = 'in_review' join business b on b.id = r.business and b.entity = $1
			where r.approved and r.round = fix_review_round(t.id) and not exists (select from fix_review_merge m where m.review = r.id) and not ${ARCHIVED("b.id")} order by r.id`,
			[entity],
		)
	).rows as FixMerge[];
	// A venture whose project exists, with what its CI was last given: the create's own list, or a later setting's.
	const projects = (
		await db.query(
			`select distinct on (b.id) b.id as business, coalesce((select e.payload -> 'exceptions' from event e where e.type = 'ci.exceptions_set' and e.business = b.id order by e.seq desc limit 1), q.action -> 'exceptions') as given
			from business b join action_request q on q.action ->> 'kind' = 'gitlab.create_project' and q.action ->> 'business' = b.id join receipt r on r.action_request = q.id and r.result ->> 'trigger' = 'effect_confirmed'
			where b.entity = $1 and exists (select from event o where o.type = 'case.opened' and o.business = b.id and o.payload ->> 'reason' = 'license_exception') and not ${ARCHIVED("b.id")} order by b.id, r.recorded_at desc`,
			[entity],
		)
	).rows as { business: BusinessId; given: string[] | null }[];
	const exceptions: { business: BusinessId; exceptions: string[] }[] = [];
	for (const { business, given } of projects) {
		const now = await licenseExceptions(db, entity, business);
		if (JSON.stringify(now) !== JSON.stringify([...(given ?? [])].sort())) exceptions.push({ business, exceptions: now });
	}
	const archives = (await db.query("select id from business where entity = $1 and repository_due(id) order by id", [entity])).rows.map((r) => r.id as BusinessId);
	const { sandboxed } = (await db.query("select exists (select from agent_run where entity = $1 and sandbox and finished_at is null) as sandboxed", [entity])).rows[0];
	return { fixes, merges, exceptions, archives, sandboxed };
}
