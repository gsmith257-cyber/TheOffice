set role office_owner;

-- The database cannot check a signature, so a row in owner_passkey that nobody signed must not stop the owner's signed
-- enrollment or removal from landing. control decides on the rows that verify (passkeysOf), never on these columns,
-- so a credential may have any number of rows of each act (docs/spec/07-security.md#the-owners-signature).
alter table owner_passkey drop constraint owner_passkey_entity_credential_id_act_key;

reset role;
