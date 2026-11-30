"""M1: the 20%-of-B reserve makes one purchase move free cash twice, and makes
settled spending mint new authority. Section 11 exit test: "Replay a
pending-to-settled debit and verify free cash changes only once."""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury import *

print("A. One $20 purchase at the plan's own $800 scenario (B=$800, O=$0)")
B, O = 80000, 0
seq = [("before", B, O), ("reserved $20 (pending)", B, O + 2000), ("settled (debit replaces reservation)", B - 2000, O)]
prev = None; changes = 0
for label, b, o in seq:
    f = free_cash(b, o)
    if prev is not None and f != prev: changes += 1
    print(f"  {label:<40} B={usd(b)} O={usd(o)} reserve={usd(reserve_target(b))} F={usd(f)}")
    prev = f
print(f"  free cash changed {changes} times for one debit (exit test requires 1)")

print("B. Same purchase at opening (B=$500): reserve is on the $100 floor")
prev = None; changes = 0
for label, b, o in [("before", 50000, 0), ("reserved", 50000, 2000), ("settled", 48000, 0)]:
    f = free_cash(b, o)
    if prev is not None and f != prev: changes += 1
    prev = f
print(f"  free cash changed {changes} time(s)  -> the test passes at $500 and fails above $500")

print("C. Paying an existing bill raises free cash (B=$800, O=$100 bill)")
print(f"  before paying: F={usd(free_cash(80000, 10000))}   after paying: F={usd(free_cash(70000, 0))}")

print("D. Total agents can commit from $800 with no new receipts")
t = Treasury(80000)
total = 0; n = 0
while t.F > 0:
    amt = t.F
    # commit everything free, settle, repeat; ignore role limits to isolate the reserve rule
    t.unused["pilot"] = sum(t.unused.values()); [t.unused.__setitem__(c, 0) for c in ("tools", "research", "unallocated")]
    t.reservations[f"r{n}"] = {"cat": "pilot", "amount": amt, "role": "ceo"}; t.unused["pilot"] -= amt
    t.settle(f"r{n}"); total += amt; n += 1
print(f"  table says free cash at $800 is {usd(free_cash(80000, 0))}; sequential commits total {usd(total)} in {n} rounds, ending B={usd(t.B)}")
print(f"  the 20% share protected {usd(reserve_target(80000))} at the start and {usd(reserve_target(t.B))} at the end")
