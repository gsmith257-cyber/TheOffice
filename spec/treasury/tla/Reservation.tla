---------------------------- MODULE Reservation ----------------------------
(* Concurrent workers reserve from one budget envelope, call a provider that
   can lose responses, and can crash. A reaper cleans up after crashed jobs.
   Settlement webhooks close reservations. Spec: docs/spec/05-treasury.md.
   Run: spec/treasury/tla/check.sh *)
EXTENDS Naturals, FiniteSets

CONSTANTS Workers, Amount, Initial,
          AtomicReserve,          \* TRUE: one conditional UPDATE. FALSE: read, then write.
          WaitForInflight         \* TRUE: never release or retry while a provider request may still land.

VARIABLES env, pc, seen, held, inflight, purchases, settled, runs
vars == <<env, pc, seen, held, inflight, purchases, settled, runs>>

RECURSIVE SumF(_, _)
SumF(f, S) == IF S = {} THEN 0 ELSE LET x == CHOOSE x \in S : TRUE IN f[x] + SumF(f, S \ {x})

Init ==
  /\ env = Initial
  /\ pc = [w \in Workers |-> "idle"]
  /\ seen = [w \in Workers |-> 0]
  /\ held = [w \in Workers |-> 0]
  /\ inflight = [w \in Workers |-> 0]
  /\ purchases = [w \in Workers |-> 0]
  /\ settled = {}
  /\ runs = [w \in Workers |-> 1]

\* UPDATE envelope SET remaining = remaining - :a WHERE id = :e AND remaining >= :a
ReserveAtomic(w) ==
  /\ AtomicReserve /\ pc[w] = "idle"
  /\ IF env >= Amount
       THEN /\ env' = env - Amount
            /\ held' = [held EXCEPT ![w] = Amount]
            /\ pc' = [pc EXCEPT ![w] = "reserved"]
       ELSE /\ pc' = [pc EXCEPT ![w] = "rejected"]
            /\ UNCHANGED <<env, held>>
  /\ UNCHANGED <<seen, inflight, purchases, settled, runs>>

\* SELECT remaining, then UPDATE in a second statement with no lock.
ReadEnvelope(w) ==
  /\ ~AtomicReserve /\ pc[w] = "idle"
  /\ seen' = [seen EXCEPT ![w] = env]
  /\ pc' = [pc EXCEPT ![w] = "read"]
  /\ UNCHANGED <<env, held, inflight, purchases, settled, runs>>

WriteEnvelope(w) ==
  /\ pc[w] = "read"
  /\ IF seen[w] >= Amount
       THEN /\ env' = seen[w] - Amount
            /\ held' = [held EXCEPT ![w] = Amount]
            /\ pc' = [pc EXCEPT ![w] = "reserved"]
       ELSE /\ pc' = [pc EXCEPT ![w] = "rejected"]
            /\ UNCHANGED <<env, held>>
  /\ UNCHANGED <<seen, inflight, purchases, settled, runs>>

\* The worker records its intent and sends the purchase with the reservation id as the idempotency key.
SendPurchase(w) ==
  /\ pc[w] = "reserved"
  /\ inflight' = [inflight EXCEPT ![w] = @ + 1]
  /\ pc' = [pc EXCEPT ![w] = "sent"]
  /\ UNCHANGED <<env, seen, held, purchases, settled, runs>>

ProviderCharges(w) ==
  /\ inflight[w] > 0
  /\ inflight' = [inflight EXCEPT ![w] = @ - 1]
  /\ purchases' = [purchases EXCEPT ![w] = @ + 1]
  /\ UNCHANGED <<env, pc, seen, held, settled, runs>>

ProviderExpires(w) ==
  /\ inflight[w] > 0
  /\ inflight' = [inflight EXCEPT ![w] = @ - 1]
  /\ UNCHANGED <<env, pc, seen, held, purchases, settled, runs>>

\* The worker learns the result. No charge means it releases its own reservation.
Finish(w) ==
  /\ pc[w] = "sent" /\ inflight[w] = 0
  /\ IF purchases[w] > 0
       THEN /\ pc' = [pc EXCEPT ![w] = "done"]
            /\ UNCHANGED <<env, held>>
       ELSE /\ env' = env + held[w]
            /\ held' = [held EXCEPT ![w] = 0]
            /\ pc' = [pc EXCEPT ![w] = "released"]
  /\ UNCHANGED <<seen, inflight, purchases, settled, runs>>

Crash(w) ==
  /\ pc[w] \in {"reserved", "sent"}
  /\ pc' = [pc EXCEPT ![w] = "crashed"]
  /\ UNCHANGED <<env, seen, held, inflight, purchases, settled, runs>>

\* The reaper looks the purchase up by reservation id. It releases only when the provider shows no charge.
Reap(w) ==
  /\ pc[w] = "crashed" /\ held[w] > 0 /\ purchases[w] = 0
  /\ WaitForInflight => inflight[w] = 0
  /\ env' = env + held[w]
  /\ held' = [held EXCEPT ![w] = 0]
  /\ pc' = [pc EXCEPT ![w] = "released"]
  /\ UNCHANGED <<seen, inflight, purchases, settled, runs>>

\* A new workflow run picks up a crashed job. It reuses the reservation and its idempotency key.
Retry(w) ==
  /\ pc[w] = "crashed" /\ held[w] > 0 /\ purchases[w] = 0 /\ runs[w] < 2
  /\ WaitForInflight => inflight[w] = 0
  /\ pc' = [pc EXCEPT ![w] = "reserved"]
  /\ runs' = [runs EXCEPT ![w] = @ + 1]
  /\ UNCHANGED <<env, seen, held, inflight, purchases, settled>>

\* The bank debit replaces the reservation. Deduplicated by bank transaction id, so a replay changes nothing.
Settle(w) ==
  /\ purchases[w] > 0 /\ w \notin settled
  /\ settled' = settled \cup {w}
  /\ held' = [held EXCEPT ![w] = 0]
  /\ UNCHANGED <<env, pc, seen, inflight, purchases, runs>>

Terminal == {"rejected", "done", "released", "crashed"}
\* Only a clean end state may stutter. A leaked reservation therefore shows up as a deadlock.
Done ==
  /\ \A w \in Workers : pc[w] \in Terminal /\ inflight[w] = 0 /\ held[w] = 0
  /\ \A w \in Workers : purchases[w] > 0 => w \in settled
  /\ UNCHANGED vars

Next ==
  \/ \E w \in Workers :
       \/ ReserveAtomic(w) \/ ReadEnvelope(w) \/ WriteEnvelope(w) \/ SendPurchase(w)
       \/ ProviderCharges(w) \/ ProviderExpires(w) \/ Finish(w) \/ Crash(w) \/ Reap(w) \/ Retry(w) \/ Settle(w)
  \/ Done

Spec == Init /\ [][Next]_vars

\* Rules the operator agreed to.
NeverOverspend == Amount * Cardinality(settled) <= Initial
EveryCentInOneBucket == env + SumF(held, Workers) + Amount * Cardinality(settled) = Initial
NoChargeWithoutReservation == \A w \in Workers : purchases[w] > 0 => (held[w] > 0 \/ w \in settled)
AtMostOneChargePerReservation == \A w \in Workers : purchases[w] <= 1
=============================================================================
