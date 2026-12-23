set role office_owner;

-- Batch 10 (lead decision L150): the pipeline view reads when each archived idea was archived, its latest idea.moved event
-- (packages/control/tools/views.ts pipeline), so the weekly research review can list the ideas archived this week. Without
-- an index each read scans every event of the entity.
create index event_idea_moved on event (entity, (payload ->> 'idea'), seq desc) where type = 'idea.moved';
