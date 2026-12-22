set role office_owner;

-- G-47 (docs/spec/15-gates.md): each scope's p95 search latency since the last rebuild, which the watchdog's brain check
-- reads beside its chunk count and build seconds. Null when nothing searched the scope since.
alter table brain_rebuild add column p95_ms double precision check (p95_ms >= 0);
