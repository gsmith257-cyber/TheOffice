set role office_owner;

-- A billing.resume whose run ended with subscriptions left gives way to a fresh one for the same pause, while its own
-- state may still read ready or succeeded (docs/spec/07-security.md#the-owner-stop). So one live resume per pause is
-- no longer a matter of state: control holds it by resolving the resume again in the
-- transaction that records it, and lock_chain_heads() runs those transactions one at a time.
drop index action_request_one_resume;

reset role;
