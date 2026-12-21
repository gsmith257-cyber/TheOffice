set role office_owner;

-- Batch 9 (B10, lead decision L119): control reads the newest watchdog.alert of each key on every sandbox token it asks
-- for (packages/control/loop/store.ts noProjects) and on every watchdog pass. Without an index each read scans every event
-- of the entity: 1.1 ms at a night's 7,313 events and 10.4 ms at 73,130 (lane H9), growing with the log. The index
-- holds only the alerts, by entity and key, the newest first.
create index event_watchdog_alert on event (entity, (payload ->> 'key'), seq desc) where type = 'watchdog.alert';
