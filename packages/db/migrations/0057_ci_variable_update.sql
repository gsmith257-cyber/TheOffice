set role office_owner;

-- Batch 7, lane R4b (lead decisions L49 and L56): the executor updates a venture's CI license inputs in place
-- (packages/executor/deploy/ci.ts setVariable), so no pipeline between a delete and a create finds one missing. The
-- update needs its action request, as every GitLab write of an action does. No code deletes a CI variable any more,
-- and the GitLab manifest no longer lists that operation, so its capability operation goes.
delete from capability_operation where provider = 'gitlab' and operation = 'variables.delete';
insert into capability_operation values ('gitlab', 'variables.update');
