set role office_owner;

-- A billing.resume whose run ended with subscriptions left gives way to a fresh one for the same pause, while its own
-- state may still read ready or succeeded (docs/spec/07-security.md#the-owner-stop). So one live resume per pause is
-- no longer a matter of state: control holds it by locking the pause in the transaction that records a resume.
drop index action_request_one_resume;

reset role;
