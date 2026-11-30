"""M4: single-action limits are a share of *current* F, so the plan's own examples
hold only for the first commitment ever made, and limits collapse as the plan's own
budget is deployed."""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury import *

def approver(t, cat, amt):
    for r in ("gm", "director", "ceo"):
        if amt <= t.effective(r, cat): return r
    return "OWNER"

print('A. Section 3: "the director can approve a $60 acquisition experiment at launch."')
print('   Section 7: "Treasury reserves $15 before activation" (the SMS trial, GM-approved).')
for order in (("experiment", "sms"), ("sms", "experiment")):
    t = Treasury(50000); out = []
    for step in order:
        cat, amt = ("research", 6000) if step == "experiment" else ("tools", 1500)
        who = approver(t, cat, amt)
        out.append(f"{step} {usd(amt)} -> {who} (director limit {usd(role_limit('director', t.F))})")
        if who != "OWNER": t.reserve(step, who, cat, amt)
    print("  order " + " then ".join(order) + ": " + "; ".join(out))
t = Treasury(50000); t.reserve("x", "gm", "tools", 1)
print(f"  after reserving one cent, director limit is {usd(role_limit('director', t.F))}: the $60 example is true only for the first commitment")

print('B. "First paid pilot 50% of F = $200", "Release only the pilot tranche" (CEO). CEO single-action limit at opening:')
t = Treasury(50000)
print(f"  pilot envelope {usd(t.unused['pilot'])}, CEO limit {usd(role_limit('ceo', t.F))} -> a $200.00 tranche needs {approver(t, 'pilot', 20000)}")
print(f"  unallocated {usd(t.unused['unallocated'])} 'released by the CEO': largest single release once the pilot is committed:")
t.unused["pilot"] -= 20000; t.reservations["pilot"] = {"cat": "pilot", "amount": 20000, "role": "ceo"}
print(f"    F={usd(t.F)}, CEO limit {usd(role_limit('ceo', t.F))}, so releasing the $60.00 in one decision needs {approver(t, 'unallocated', 6000)}")

print("C. Deploy the plan's own opening budget in order and watch the limits (each line: after the commitment)")
t = Treasury(50000)
plan = [("tools: SMS trial", "tools", 1500), ("research: acquisition experiment", "research", 6000),
        ("pilot: milestone 1", "pilot", 10000), ("pilot: milestone 2", "pilot", 10000),
        ("tools: hosting + accounting month", "tools", 4500), ("unallocated: CEO release", "unallocated", 6000),
        ("research: second test", "research", 2000)]
owner = 0
for label, cat, amt in plan:
    who = approver(t, cat, amt)
    if who == "OWNER":
        owner += 1
        t.unused[cat] -= amt; t.reservations[label] = {"cat": cat, "amount": amt, "role": "owner"}; t.rebalance()
    else:
        t.reserve(label, who, cat, amt)
    print(f"  {label:<36} {usd(amt):>8} -> {who:<8} now F={usd(t.F):>8} gm/dir/ceo = {usd(role_limit('gm',t.F))} / {usd(role_limit('director',t.F))} / {usd(role_limit('ceo',t.F))}")
print(f"  {owner} of {len(plan)} in-budget, in-category commitments had to go to the owner")

print("D. Section 6 first-run check: 'how much can be committed from $300 of cleared cash with $40 outstanding'")
F = free_cash(30000, 4000)
print(f"  free cash {usd(F)} (the expected answer); largest single action any agent can commit {usd(role_limit('ceo', F))}; largest category {usd(split(F)['pilot'])}")
