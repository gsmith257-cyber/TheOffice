set role office_owner;

-- Build plan PR-12e: venture releases (docs/spec/16-objectives-and-delivery.md#releases, gate G-60). The release itself
-- lives in its deploy.release action request and the executor's release.deployed and release.rolled_back events; these
-- tables hold the evidence its checks read and the hourly synthetic checks' results. packages/core/authority/release.ts
-- holds the rule; release_refusal() below is the same rule for a decision written by any path.

-- A rollback reads its release's release.deployed event for the app and the named rollback: the executor reads those
-- rows and, as before, no other event rows.
create policy event_executor_releases on event for select to office_executor using (type = 'release.deployed');

-- G-19: the release kind, as packages/core/authority/kinds.ts holds it. The venture's GM approves it.
insert into action_kind (kind, money_rail, permission, effect, standing_cover, approval, approvers, stop_runbook, rail, runbook) values
	('deploy.release', false, 'infra', 'external', false, 'all', '{gm}', false, null, false);

-- A commit's pipeline as the executor read it from the internal GitLab: green only when the commit's .gitlab-ci.yml is
-- the installed template and every template job succeeded (packages/executor/deploy/ci.ts). Each read is a row, and the
-- latest read of a commit is its CI: a pipeline read while it ran and read again when it passed has both rows.
create table ci_result (
	id bigint generated always as identity primary key,
	business text not null references business,
	commit_sha text not null check (commit_sha ~ '^[0-9a-f]{40}$'),
	pipeline bigint not null,
	status text not null check (length(status) between 1 and 40),
	green boolean not null,
	jobs jsonb not null,
	read_at timestamptz not null
);
create index ci_result_commit on ci_result (business, commit_sha, id);

-- QA's release check of a commit on its preview revision: the journeys and the detector against the rendered page.
create table preview_check (
	id bigint generated always as identity primary key,
	business text not null references business,
	commit_sha text not null check (commit_sha ~ '^[0-9a-f]{40}$'),
	revision text not null check (length(revision) between 1 and 200),
	qa_role text not null references role,
	passed boolean not null,
	findings jsonb not null,
	checked_at timestamptz not null
);
create index preview_check_commit on preview_check (business, commit_sha, id);

-- Only a QA worker of the venture records its release check (docs/spec/16-objectives-and-delivery.md#qa-and-tickets).
create function preview_check_by_qa() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if not exists (select from role where id = new.qa_role and name = 'qa' and (business = new.business or business is null)) then
		raise exception 'preview check of %: only a QA worker of the venture records a release check', new.commit_sha using errcode = '23514';
	end if;
	return new;
end $$;
create trigger preview_check_by_qa before insert on preview_check for each row execute function preview_check_by_qa();

-- Each hourly synthetic check's result, the ticket a failure filed, and the release a failure rolled back.
create table synthetic_run (
	id bigint generated always as identity primary key,
	business text not null references business,
	check_name text not null check (length(check_name) between 1 and 100),
	passed boolean not null,
	evidence jsonb,
	ran_at timestamptz not null,
	ticket text references ticket,
	rolled_back text,
	check (passed = (evidence is null))
);
create index synthetic_run_business on synthetic_run (business, ran_at);

-- G-60 for a release named by its action: the first of ci_not_green, no_preview_pass, open_ticket and no_rollback that
-- holds, or null. Tickets carry their venture and no narrower component, so the release's scope is its venture. A
-- ticket the release fixes, named in its `fixes` and in review, does not block it.
create function release_refusal(a jsonb) returns text language sql stable set search_path = public, pg_temp as $$
	select case
		when coalesce((select c.green from ci_result c where c.business = a ->> 'business' and c.commit_sha = a ->> 'commit' order by c.id desc limit 1), false) is not true then 'ci_not_green'
		when coalesce((select p.passed from preview_check p where p.business = a ->> 'business' and p.commit_sha = a ->> 'commit' order by p.id desc limit 1), false) is not true then 'no_preview_pass'
		when exists (select from ticket t where t.business = a ->> 'business' and t.severity in ('S1', 'S2') and t.state in ('new', 'triaged', 'in_progress', 'in_review', 'verifying')
			and not (t.state = 'in_review' and a -> 'fixes' ? t.id)) then 'open_ticket'
		when coalesce(a ->> 'rollback', '') = '' or a ->> 'rollback' = a ->> 'revision' then 'no_rollback'
	end
$$;

-- An approval of a release that fails G-60 is refused, whatever path writes it.
create function decision_release_gate() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	a jsonb;
	why text;
begin
	if new.outcome <> 'approved' then
		return new;
	end if;
	select action into a from action_request where id = new.action_request and action ->> 'kind' = 'deploy.release';
	if a is null then
		return new;
	end if;
	why := release_refusal(a);
	if why is not null then
		raise exception 'decision on %: release refused, %', new.action_request, why using errcode = '23514';
	end if;
	return new;
end $$;
create trigger decision_release_gate before insert on decision for each row execute function decision_release_gate();

reset role;
