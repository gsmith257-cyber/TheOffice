"""M7: section 3 example pilot against the section 7 envelopes, using only the plan's numbers."""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury import *

env = split(40000)
print("A. 'Five independent sales across the funded cohorts' at the 'measured $60 acquisition cost'")
for cac in (6000, 9000):
    need = 5 * cac
    rp = env["research"] + env["pilot"]
    allp = rp + env["unallocated"]
    print(f"  CAC {usd(cac)}: five sales cost {usd(need)}; research+pilot = {usd(rp)} buys {rp // cac} sales; "
          f"adding all unallocated = {usd(allp)} buys {allp // cac}")
print(f"  break-even CAC for five sales with every non-tools dollar: {usd((env['research']+env['pilot']+env['unallocated'])//5)}")
print(f"  'the director can approve a $60 acquisition experiment': at $60 CAC that experiment's expected yield is {6000/6000:.0f} customer")
print("  envelope arithmetic: research $80 = one $60 sale + $20 left; pilot $200 = three $60 sales + $20 left; the two $20 remainders sit in different envelopes")

print("B. Reinvestment gate: 'five unrelated paying customers and two consecutive 30-day periods of positive contribution after direct costs'")
print("   contribution 'includes acquisition' (section 10). Five customers acquired in period 1 at $60, $40 contribution each, 100% retention:")
cum = 0
for p in (1, 2, 3):
    acq = 5 * 60 if p == 1 else 0
    contrib = 5 * 40 - acq
    cum += contrib
    print(f"  period {p}: contribution {contrib:+d} (cumulative {cum:+d})")
print("  period 1 is negative by construction, so the earliest request is day 90, and only if no acquisition is bought in periods 2-3 above $200 a period")

print("C. Do recycled receipts fund the fifth sale? Stateful envelopes, instant payout, zero refunds, zero fees (all generous):")
t = Treasury(50000)
t.reserve("r1", "director", "research", 6000); t.settle("r1")
for i in range(3):
    t.unused["pilot"] -= 6000; t.reservations[f"p{i}"] = {"cat": "pilot", "amount": 6000, "role": "owner"}; t.settle(f"p{i}")
t.show("after 4 sales bought ($240)")
t.receipt(4 * 4000)
t.show("after 4 x $40 contribution lands")
print(f"  research has {usd(t.unused['research'])} (< $60.00). The only envelope that can buy sale five is the pilot's {usd(t.unused['pilot'])},")
print(f"  of which {usd(t.unused['pilot'] - 2000)} is a regrant after {usd(t.consumed['pilot'])} of its $200.00 was consumed: 'Recalculating a target never restarts a pilot's loss allowance.'")
