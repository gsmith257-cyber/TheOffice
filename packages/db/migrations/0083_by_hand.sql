-- L163: the owner carries out by hand what no connector does. control looks for a request's open item each minute, and the
-- ledger and the requests view read the owner's answer, for each reservation and each request they show.
set role office_owner;

create index event_by_hand_asked on event ((payload ->> 'by_hand')) where type = 'owner.exception_opened' and payload ? 'by_hand';
create index event_by_hand_answered on event ((payload ->> 'action_request')) where type = 'action.transitioned' and payload ->> 'trigger' in ('owner_did', 'owner_did_not');
