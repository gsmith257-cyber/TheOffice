set role office_owner;

-- An inbound message refused, before Postgres or by it, such as one with a NUL in a field the connector does not clean,
-- a lone surrogate, or a Graph id too long for an index, set aside so its delta round and cursor are still stored and
-- the folder moves on. graph_id is Graph's id with control characters and lone surrogates escaped as JSON escapes them,
-- keyed by its SHA-256 so that no id is too long for the key; reason says why, with the SQLSTATE when Postgres refused.
create table mail_set_aside (
	connector text not null references connector,
	mailbox text not null,
	folder text not null,
	graph_id text not null check (graph_id <> ''),
	graph_id_sha256 text not null check (graph_id_sha256 ~ '^[0-9a-f]{64}$'),
	reason text not null check (reason <> ''),
	recorded_at timestamptz not null,
	primary key (connector, graph_id_sha256)
);

reset role;
