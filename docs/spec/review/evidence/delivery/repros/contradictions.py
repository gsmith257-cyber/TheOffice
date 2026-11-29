"""Print pairs of plan statements that assign the same authority or fact two
different ways. Every quote is checked against the cited line of the plan.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from planref import cite  # noqa: E402

PAIRS = [
    ("C1 Who decides a wind-down after a red flag",
     [cite(45, "an independent reviewer decides release or wind-down")],
     [cite(82, "CEO records decision"), cite(20, "Fund, expand, pause, wind down, or reallocate among ventures")]),
    ("C2 Who releases a hold",
     [cite(25, "place or release holds under defined authority")],
     [cite(45, "Scoped freeze takes effect and an independent reviewer decides release or wind-down")]),
    ("C3 Where an expense above the CEO's limit goes",
     [cite(44, "GM → director → CEO, stopping at the first authorized approver"),
      cite(46, "Provider requires an owner, signer, card administrator or licensed professional")],
     [cite(216, "A $340 non-cancellable annual term exceeds launch authority and would require an owner decision")]),
    ("C4 Size of the first pilot vs the largest agent approval at opening",
     [cite(170, "| First paid pilot | 50% of F | $200 |")],
     [cite(177, "$20 / $60 / $100"), cite(182, "check higher authority when the total exceeds a delegation")]),
    ("C5 Claim states",
     [cite(101, "Its lifecycle is proposed → verified → contested, expired or superseded")],
     [cite(103, "quarantine the claim"), cite(305, "Revoked or expired guidance disappears from current retrieval")]),
    ("C6 When the $500 arrives vs when the build needs money",
     [cite(310, "Confirm the legal entity, $500 opening deposit"), cite(306, "Owner funds the entity")],
     [cite(154, "Treasury activates the cash budget when the bank confirms the deposit"),
      cite(107, "Enable paid infrastructure or accounting SaaS only after quoting its cash cost within the $60 opening tools allocation")]),
]
for title, a, b in PAIRS:
    print(title)
    for q in a:
        print("   says:   ", q)
    for q in b:
        print("   but:    ", q)
print(f"\n{len(PAIRS)} statement pairs verified against the plan text.")

# ---- numeric cross-check of section 7 tables against the YAML policy (no finding expected)
import re  # noqa: E402

import yaml  # noqa: E402

from planref import LINES  # noqa: E402

pol = yaml.safe_load("\n".join(LINES[190:205]))
mism = 0
for ln in range(177, 181):
    cells = [c.strip() for c in LINES[ln - 1].strip().strip("|").split("|")]
    b, o = (int(re.sub(r"[^\d]", "", cells[i])) * 100 for i in (1, 2))
    reserve = max(pol["reserve"]["floor_cents"], -(-b * pol["reserve"]["share_bps"] // 10000))
    f = max(0, b - reserve - o)
    lim = [min(f * v["share_of_free_cash_bps"] // 10000, v["max_cents"]) for v in pol["single_action_limits"].values()]
    want = f"${reserve // 100} | ${f // 100} | " + " / ".join(f"${x // 100}" for x in lim)
    got = " | ".join(cells[3:6])
    same = want.replace(" ", "") == got.replace(" ", "")
    mism += not same
    print(f"  L{ln} {cells[0]:<70} table: {got:<24} recomputed: {want:<24} {'match' if same else 'MISMATCH'}")
print(f"  section 7 scenario table vs YAML: {mism} mismatches")
