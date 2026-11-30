"""M5: "Recheck authority immediately before execution" against three other rules.
Each case prints the dollars spent under the two readings the text supports."""
import sys, os, copy
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury import *

print("A. Two valid approvals, both reserved. Does the first still pass its own recheck?")
t = Treasury(50000)
okA, effA = t.reserve("A", "gm", "tools", 2000)
okB, effB = t.reserve("B", "director", "research", 5700)
print(f"  A: GM approves $20.00 (limit {usd(effA)}) -> reserved={okA};  B: director approves $57.00 (limit {usd(effB)}) -> reserved={okB}")
ok, eff = t.recheck("A")
print(f"  recheck A with its own reservation credited back: F={usd(free_cash(t.B, t.O-2000))}, GM limit {usd(eff)} -> passes={ok}")
print(f"  reading 1 (recheck = full effective-approval rule): A is blocked, $0.00 spent, although $20.00 is reserved for it")
print(f"  reading 2 (recheck = funds still there): A executes, $20.00 spent")

print("B. Owner lowers the GM cap from $50 to $10 while a GM-approved $20 purchase is reserved, not yet executed")
t = Treasury(50000); t.reserve("A", "gm", "tools", 2000)
t.pol["limits"]["gm"]["max"] = 1000
ok, eff = t.recheck("A")
print(f'  "Recheck authority immediately before execution": GM limit now {usd(eff)} -> passes={ok} -> $0.00 spent')
print(f'  "Apply new settings to the next discretionary decision. Flag outstanding commitments that exceed a newly lowered limit." -> flagged, $20.00 spent')

print("C. Owner raises the reserve floor from $100 to $450 with $150 reserved, not yet executed")
t = Treasury(50000)
t.unused["pilot"] -= 15000; t.reservations["P"] = {"cat": "pilot", "amount": 15000, "role": "owner"}; t.rebalance()
t.pol["reserve"]["floor_cents"] = 45000; t.rebalance()
credit_F = free_cash(t.B, t.O - 15000, t.pol)
print(f"  F={usd(t.F)}; recheck with own reservation credited: {usd(credit_F)} available vs $150.00 needed -> passes={15000 <= credit_F}")
print(f'  "Preserve signed commitments": execute -> B={usd(t.B - 15000)}, which is {usd(45000 - (t.B - 15000))} under the reserve the owner just set')
print(f"  recheck reading: block -> a signed commitment is not honored")
