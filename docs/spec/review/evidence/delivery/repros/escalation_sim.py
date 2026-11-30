"""Simulate the section 2 escalation and handoff rules as a state machine.

Encodes only rules the plan states (each with a checked citation), using the
section 7 opening limits (F = $400). Prints, per request, who the rules make
the approver and whether that breaks the plan's own invariant that a
proposer cannot approve its own expenditure, or leaves the request with no
approver at all.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from planref import cite  # noqa: E402

# ---- rules, with citations -------------------------------------------------
R_CHAIN = cite(44, "GM → director → CEO, stopping at the first authorized approver")
R_SELF = cite(31, "The proposing agent cannot approve its own expenditure")
R_OWNER_ONLY_FOR_PROVIDER = cite(46, "Provider requires an owner, signer, card administrator or licensed professional")
R_OWNER_340 = cite(216, "A $340 non-cancellable annual term exceeds launch authority and would require an owner decision")
R_AGG = cite(182, "Aggregate related requests")
R_GM_VENDOR = cite(23, "budget and vendor requests")
R_RD_EXPERIMENTS = cite(22, "Set research agenda, select experiments")
R_DIR_60 = cite(70, "the director can approve a $60 acquisition experiment at launch")
R_CEO_FUND = cite(62, "CEO signs fund, defer, retest or decline")
R_PILOT_200 = cite(170, "| First paid pilot | 50% of F | $200 |")
R_ONE_DIRECTOR_LIMIT = cite(198, "director: {share_of_free_cash_bps: 1500, max_cents: 15000}")
R_EVID = cite(43, "Worker → GM → director → CEO, one level at a time")
R_BOUNCE = cite(50, "returning it with the missing field or routing it to the next authority")
R_DEFER = cite(50, "When a deadline passes, defer the affected action and notify the next accountable role")

# ---- section 7 opening limits (policy YAML, F = 40000 cents) ---------------
F = 40000
POLICY = {"gm": (500, 5000), "director": (1500, 15000), "ceo": (2500, 25000)}
LIMIT = {r: min(F * bps // 10000, cap) for r, (bps, cap) in POLICY.items()}
CHAIN = ["gm", "director", "ceo"]  # section 2 expense route; owner is not on it


def route_expense(requester, cents):
    for role in CHAIN:
        if cents <= LIMIT[role]:
            return role
    return None  # walked off the top of the section 2 chain


def show(label, requester, cents):
    approver = route_expense(requester, cents)
    if approver is None:
        verdict = "NO APPROVER on the section 2 route (chain ends at CEO; owner hop not defined)"
    elif approver == requester:
        verdict = "SELF-APPROVAL: rules route the approval to the requester"
    else:
        verdict = "ok"
    print(f"  {label:<58} requester={requester:<9} ${cents/100:>7.2f} -> approver={approver!s:<9} {verdict}")
    return verdict


print("Opening single-action limits (cents):", LIMIT)
print("Rules used:")
for r in (R_CHAIN, R_SELF, R_OWNER_ONLY_FOR_PROVIDER, R_OWNER_340, R_AGG, R_GM_VENDOR,
          R_RD_EXPERIMENTS, R_DIR_60, R_CEO_FUND, R_PILOT_200, R_ONE_DIRECTOR_LIMIT, R_EVID, R_BOUNCE, R_DEFER):
    print("   ", r)

print("\n[A] Expense route outcomes")
bad = 0
cases = [
    ("plan example: worker SMS trial $15 (expects GM)", "worker", 1500),
    ("plan example: $45 commitment (expects director)", "worker", 4500),
    ("plan example: $85 commitment (expects CEO)", "worker", 8500),
    ("plan example: $340 annual term (plan expects OWNER)", "worker", 34000),
    ("GM's own vendor request, $15", "gm", 1500),
    ("research director's own $60 acquisition experiment", "director", 6000),
    ("CEO's own $90 tranche decision", "ceo", 9000),
    ("CEO releases the $200 first-pilot envelope as one tranche", "ceo", 20000),
]
for c in cases:
    if show(*c) != "ok":
        bad += 1

print("\n[B] Missing-evidence escalation with no competent level (e.g. only a provider or")
print("    specialist holds the fact). Rule at the top: return with missing field.")
up = {"worker": "gm", "gm": "director", "director": "ceo", "ceo": None}
competent = set()  # nobody on the chain can resolve it
for MAX in (3, 6):
    path, holder, handoffs, state = [], "worker", 0, "open"
    while True:
        path.append(holder)
        if holder in competent:
            state = "resolved"
            break
        if handoffs >= MAX:
            state = "expired -> deferred; 'next accountable role' after %s: %s" % (holder, up[holder] or "UNDEFINED (no role above CEO in section 2)")
            break
        holder = up[holder] or "worker"  # at the top: bounce rule returns it with the missing field
        handoffs += 1
    print(f"    max_handoffs={MAX}: path:", " -> ".join(path))
    print("      end state:", state)
print("    exits defined from 'deferred':", [], "(no rule resumes, rejects or closes a deferred request)")
print(f"\nSummary: {bad} of {len(cases)} expense cases end in self-approval or no approver; "
      f"missing-evidence request ends 'expired -> deferred' with no completion.")
