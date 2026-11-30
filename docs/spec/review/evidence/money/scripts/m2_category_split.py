"""M2: "Tools 15% of F" has two readings with different dollars, and neither holds up.
Reading A (stateless): a category's cap is its share of *current* F.
Reading A' (stateless, net): share of current F minus what the category already spent.
Reading B (stateful): envelopes; unused authority shrinks, new money gets the target split."""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury import *

print("Reading A: cap = 15% of current F. Tools spends its full cap, settles, repeats (B=$500).")
B = 50000; spent = 0
for i in range(1, 41):
    cap = free_cash(B, 0) * 1500 // 10000
    if cap == 0: break
    B -= cap; spent += cap
    if i <= 4 or i % 10 == 0: print(f"  round {i:>2}: tools cap {usd(cap)}, tools spent so far {usd(spent)}, F now {usd(free_cash(B, 0))}")
print(f"  after {i} rounds tools has spent {usd(spent)} of a $60.00 allocation; pilot's share of what is left: {usd(free_cash(B,0)*5000//10000)} (table: $200.00)")

print("Reading A': cap = share of current F minus the category's own spend. Tools spends $60 once.")
B = 50000 - 6000; F = free_cash(B, 0); sp = {"tools": 6000, "research": 0, "pilot": 0, "unallocated": 0}
caps = {c: max(0, F * POLICY['shares'][c] // 10000 - sp[c]) for c in CATS}
print("  caps:", {c: usd(v) for c, v in caps.items()}, "sum", usd(sum(caps.values())), "vs F", usd(F))
print(f"  pilot lost {usd(20000 - caps['pilot'])} because tools spent its own $60; {usd(F - sum(caps.values()))} of free cash belongs to no category")

print("Reading B: stateful envelopes. Tools spends $60 once.")
t = Treasury(50000); t.reserve("t1", "director", "tools", 6000); t.settle("t1"); t.show("after tools $60 settled")
