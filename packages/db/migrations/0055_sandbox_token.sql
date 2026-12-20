set role office_owner;

-- Batch 7, lane R3a (lead decision L30): a sandboxed task's project access token. The executor mints it with the
-- company GitLab's automation token on the task's venture's own project, once control has checked the task
-- (packages/executor/infra/project.ts sandboxTokenMinter, docs/spec/18-venture-infrastructure.md#the-internal-gitlab).
-- No action request is behind it: control's check of the task is its authority. So tokens.create leaves 0035's
-- capability operations, and, like the tool's own reads, its provider.called row names the tool and the operation,
-- with no connector and no business, and records the request's SHA-256, never the token. 0035's other GitLab writes
-- still need their action request.
delete from capability_operation where provider = 'gitlab' and operation = 'tokens.create';
insert into tool_operation (provider, operation) values ('gitlab', 'tokens.create');

-- Batch 7, lane R3a (lead decision L48): an `infra` library version holds its JSON template, which control hands the
-- executor with a change plan resource that names the version (docs/spec/19-company-library.md). control writes it
-- with the version, and office_control's update grant on library_version leaves it out, so it never changes.
alter table library_version add column template jsonb check (template is null or jsonb_typeof(template) = 'object');
