set role office_owner;

-- An inbound message Postgres refused to store, such as one with a NUL in a field the connector does not clean, set
-- aside so its delta round and cursor are still stored and the folder moves on. graph_id is Graph's id with control
-- characters escaped as JSON escapes them; reason is the SQLSTATE and Postgres's message.
create table mail_set_aside (
	connector text not null references connector,
	mailbox text not null,
	folder text not null,
	graph_id text not null check (graph_id <> ''),
	reason text not null check (reason <> ''),
	recorded_at timestamptz not null,
	primary key (connector, graph_id)
);

reset role;
