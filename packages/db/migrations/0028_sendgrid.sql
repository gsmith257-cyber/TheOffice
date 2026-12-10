set role office_owner;

-- SendGrid, the sender of new messages (docs/spec/08-connectors.md#microsoft-365-mail, build plan PR-11a).

-- G-23: the SHA-256 of a pending contact's confirmation body, which control stores in mail_body when it records the
-- contact. A mail.send to the customer with that body goes to the old address, and the link in it confirms this contact
-- alone. Null for a contact recorded confirmed.
alter table customer_contact add column confirmation_sha256 text check (confirmation_sha256 ~ '^[0-9a-f]{64}$');

-- A new message runs under a mail.send capability, so its provider.called row needs its action request (migration 0013).
insert into capability_operation values ('sendgrid', 'mail.send');

reset role;
