set role office_owner;

-- One owner signature may cover several delegations (docs/spec/04-authority.md#what-the-owner-delegates). Each row keeps
-- the whole signed document, so its signature can be checked again. Null for a row from before this migration, whose
-- columns are the whole document.
alter table delegation add column document text;
