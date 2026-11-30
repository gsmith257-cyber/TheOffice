set role office_owner;

-- The launch chart of accounts, from the ledger section of docs/spec/05-treasury.md.
-- packages/control/ledger/chart.ts holds the same rows, and its test compares the three.
create table account (
	code text primary key check (code ~ '^[0-9]{4}$'),
	name text not null unique
);
insert into account values
	('1000', 'Operating cash'),
	('1100', 'Processor clearing'),
	('1900', 'Suspense'),
	('2000', 'Accounts payable'),
	('2100', 'Refunds payable'),
	('2200', 'Sales tax payable'),
	('2300', 'Deferred revenue'),
	('3000', 'Owner financing'),
	('4000', 'Revenue'),
	('4900', 'Refunds and discounts'),
	('5000', 'Fulfillment'),
	('5100', 'Payment fees'),
	('5200', 'Acquisition'),
	('5300', 'Inference'),
	('5400', 'Tools and infrastructure'),
	('6000', 'Shared overhead');

alter table posting add foreign key (account) references account;

-- A correction is a reversing entry plus a new entry. An entry is reversed at most once.
alter table journal_entry add column reverses text unique references journal_entry;
alter table journal_entry add constraint period_of_effective_on check (period = to_char(effective_on, 'YYYY-MM'));

-- A row closes its entity's period. Nothing reopens it.
create table closed_period (
	entity text not null references entity,
	period text not null check (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	event text not null unique references event,
	primary key (entity, period)
);

-- One row per imported bank statement line, keyed by the line key that the parser derives, so a
-- second import of the same line is a no-op. Every line posts one journal entry. A matched line
-- names what it matched. An unmatched line is the suspense item whose key is the line key.
create table statement_line (
	entity text not null references entity,
	key text not null check (key ~ '^[0-9a-f]{64}$'),
	posted_on date not null,
	amount_cents bigint not null check (amount_cents <> 0),
	description text not null,
	entry text not null unique references journal_entry,
	reservation text unique references reservation,
	financing text unique references event,
	primary key (entity, key),
	check (reservation is null or financing is null)
);

-- Entries are immutable, and a closed period takes no entry. A posting may join only an entry that
-- its own transaction created, savepoints included, and only while the entry's period is open.
--
-- The entry's xmin is the 32-bit id of the transaction or subtransaction that inserted it. On
-- Postgres 16 VACUUM FREEZE only flags the row frozen, and xmin still shows that id; ids below 3
-- appear only on rows frozen before 9.4. This transaction's subtransactions have ids at or after its
-- top-level id, so the trigger widens xmin to the xid8 at or after that id and asks whether it is
-- still in progress. An older entry's id falls behind that id and is refused; one over 2^31 ids old
-- reads as ahead, and pg_xact_status refuses an id in the future. Another transaction's uncommitted
-- entry is invisible here, so a visible entry still in progress is this transaction's own. Nothing
-- a session sets changes the answer.
create function posting_is_allowed() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	j record;
	top bigint := pg_current_xact_id()::text::bigint;
	ahead bigint;
	fresh boolean := false;
begin
	select e.entity, e.period, e.xmin::text::bigint as inserter into j from public.journal_entry e where e.id = new.entry;
	if found then
		ahead := ((j.inserter - top % 4294967296) % 4294967296 + 4294967296) % 4294967296;
		if j.inserter >= 3 and ahead < 2147483648 then
			fresh := pg_xact_status((top + ahead)::text::xid8) = 'in progress';
		end if;
		if not fresh then
			raise exception 'journal entry % is posted and immutable: a correction is a reversal and a new entry', new.entry using errcode = '55000';
		end if;
	end if;
	if exists (select from public.closed_period c where c.entity = j.entity and c.period = j.period) then
		raise exception 'journal entry %: period % is closed', new.entry, j.period using errcode = '55000', table = 'closed_period';
	end if;
	return new;
end $$;

create trigger posting_allowed before insert on posting
for each row execute function posting_is_allowed();

reset role;
