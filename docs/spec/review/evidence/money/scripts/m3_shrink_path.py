"""M3: under the stateful reading, "Treasury shrinks unused authority first" names no
order, and "gives newly available money the configured target split" is not its
inverse. Authority depends on event history, not on the bank."""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury import *

def base(shrink):
    t = Treasury(50000, shrink=shrink)
    # the pilot tranche is spent in two CEO-sized actions ($100 limit, then 25% of the rest is not enough:
    # write the consumption directly so the scenario is only about the shrink rule)
    t.unused["pilot"] -= 20000; t.consumed["pilot"] += 20000; t.B -= 20000
    return t

print("A. Pilot has consumed its $200. A $50 refund obligation appears. Three readings of 'shrinks unused authority first':")
for rule in ("prorata", "weights", "unallocated_first"):
    t = base(rule); t.add_obligation("refund", 5000)
    A = sum(t.unused.values())
    flag = "  <-- authority exceeds free cash" if A > t.F else ""
    print(f"  {rule:<18} F={usd(t.F)} tools={usd(t.unused['tools'])} research={usd(t.unused['research'])} unallocated={usd(t.unused['unallocated'])} sum={usd(A)}{flag}")

print("B. Round trip: a $50 card hold appears, then drops without posting. Bank state is identical before and after.")
t = base("prorata"); t.show("before hold")
t.add_obligation("hold", 5000); t.show("hold posted")
t.drop_obligation("hold"); t.show("hold released (no cash moved)")
print(f"  research lost {usd(8000 - t.unused['research'])}; the pilot, whose $200.00 is consumed, now holds {usd(t.unused['pilot'])} of fresh authority")
print('  plan: "Recalculating a target never restarts a pilot\'s loss allowance."')

print("C. Ten such transient holds in a row (still zero cash moved):")
t = base("prorata")
for i in range(10):
    t.add_obligation("hold", 5000); t.drop_obligation("hold")
t.show("after 10 hold/release cycles")
