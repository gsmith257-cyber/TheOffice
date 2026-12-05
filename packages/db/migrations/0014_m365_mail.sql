set role office_owner;

-- Microsoft 365 mail (docs/spec/08-connectors.md#microsoft-365-mail, build plan PR-11).

-- An inbound message, recorded by the executor from Graph's delta answers. Untrusted evidence: a reply names it as
-- its lead, and control opens one task for it. It changes no registry. from_address is null when the sender is not one
-- mail address, such as an Exchange X.500 name; such a message opens a task and no reply can name it.
create table mail_message (
	connector text not null references connector,
	business text not null references business,
	mailbox text not null,
	folder text not null,
	graph_id text not null check (graph_id <> ''),
	internet_message_id text not null,
	from_address text check (from_address = lower(from_address) and from_address like '%@%'),
	reply_to text[] not null,
	subject text not null,
	body text not null,
	body_sha256 text not null check (body_sha256 ~ '^[0-9a-f]{64}$'),
	received_at timestamptz not null,
	task text references task,
	primary key (connector, graph_id)
);
create index mail_message_lead on mail_message (business, graph_id);

-- The $deltatoken that closed the last complete delta round of one mailbox folder, and the $skiptoken a round that
-- stopped at its page limit goes on from.
create table mail_cursor (
	connector text not null references connector,
	mailbox text not null,
	folder text not null,
	deltatoken text,
	skiptoken text,
	check (deltatoken is not null or skiptoken is not null),
	updated_at timestamptz not null,
	primary key (connector, mailbox, folder)
);

-- A Graph subscription. Only the SHA-256 of its clientState is stored. A removed subscription is replaced by a new row.
create table mail_subscription (
	id text primary key,
	connector text not null references connector,
	mailbox text not null,
	folder text not null,
	expires_at timestamptz not null,
	client_state_sha256 text not null check (client_state_sha256 ~ '^[0-9a-f]{64}$')
);

-- G-50: a recipient who used the unsubscribe link. The executor refuses a send to one before the provider call.
create table mail_suppression (
	business text not null references business,
	address text not null check (address = lower(address) and address like '%@%'),
	suppressed_at timestamptz not null,
	primary key (business, address)
);

-- G-23: a customer's contact on file. A new contact stays pending until the customer confirms it through a link sent
-- to the old one, and until then mail to it carries no customer data.
create table customer_contact (
	business text not null references business,
	customer text not null check (customer <> ''),
	address text not null check (address = lower(address) and address like '%@%'),
	state text not null check (state in ('pending', 'confirmed')),
	recorded_at timestamptz not null,
	confirmed_at timestamptz,
	check ((state = 'confirmed') = (confirmed_at is not null)),
	primary key (business, customer, address)
);

-- The body of each drafted reply, by its SHA-256. Control writes it when PR-12's mail.send tool submits the reply, and
-- the mail adapter reads the body whose hash the approval names. A body is never changed: another body is another row.
create table mail_body (
	sha256 text primary key check (sha256 ~ '^[0-9a-f]{64}$'),
	body text not null,
	recorded_at timestamptz not null
);

-- Every mail write needs its action request in provider.called (migration 0013): the reply's three calls and the
-- draft deletions run under a mail.send capability, and the adapter lists no write that runs without one, so the
-- executor's call() refuses the subscription writes until their wiring declares them.
insert into capability_operation values
	('m365-mail', 'message.createReply'), ('m365-mail', 'draft.update'), ('m365-mail', 'draft.send'), ('m365-mail', 'draft.delete'),
	('m365-mail', 'subscription.create'), ('m365-mail', 'subscription.renew');

reset role;
