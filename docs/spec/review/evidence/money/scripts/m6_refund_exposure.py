"""M6: O "includes refunds", and receipts become usable "after fulfillment liabilities
... are covered". The plan never says whether a refundable prepayment is an obligation
before the customer asks for the refund. The two readings differ by every dollar of receipts.
Numbers are the plan's own section 3 pilot: $49/month, $9 delivery cost. Processor fees
are left out (stripe.com could not be fetched from this session), which flatters the plan."""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury import *

PRICE, COST, N, REFUNDS = 4900, 900, 5, 2

def run(reading):
    t = Treasury(10000)          # everything discretionary already spent; cash sits on the $100 floor
    for i in range(N):           # five customers prepay a month (the plan's "five independent sales")
        t.B += PRICE
        t.obligations[f"deliver{i}"] = COST if reading == "known" else PRICE   # held until refund window closes
    t.rebalance()
    freed = t.F
    # agents commit everything the rules call free, and it settles
    t.unused = {c: 0 for c in CATS}; t.B -= freed
    # two customers ask for the refund the offer promised
    for i in range(REFUNDS):
        t.obligations.pop(f"deliver{i}"); t.obligations[f"refund{i}"] = PRICE
    short = reserve_target(t.B) + t.O - t.B
    print(f"  reading '{reading}': receipts {usd(N*PRICE)}, treated as free and spent {usd(freed)}; after {REFUNDS} refund requests "
          f"B={usd(t.B)} O={usd(t.O)} -> {'reserve breached by ' + usd(short) if short > 0 else 'reserve intact, headroom ' + usd(-short)}")
    return freed

a = run("known")      # only requested refunds and the $9 delivery cost count as obligations
b = run("refundable") # the full refundable amount is an obligation until the window closes
print(f"  spendable receipts differ by {usd(a - b)} between the readings; section 4 makes 'reserve breach' a Hold trigger")
