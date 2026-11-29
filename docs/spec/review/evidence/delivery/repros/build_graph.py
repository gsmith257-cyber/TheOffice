"""Model the section 11 build sequence as a dependency graph.

1. Parse the milestone table from the plan (lines 302-308).
2. Map every exit-test requirement to the milestone whose deliverable list
   provides it (requirements encoded by hand, each tied to exit-test text
   that is checked against the plan).
3. Flag requirements delivered by a LATER milestone, or by NO milestone.
4. Run the plan's own section 7 treasury rule (policy YAML parsed from the
   plan) at each milestone to show spending capacity during the build.
"""
import os
import re
import sys

import yaml

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from planref import LINES, cite  # noqa: E402

rows = {}
for ln in range(302, 309):
    cells = [c.strip() for c in LINES[ln - 1].strip().strip("|").split("|")]
    m = int(cells[0].split(".")[0])
    rows[m] = {"line": ln, "deliverable": cells[1], "exit": cells[2]}

# component -> milestone that lists it as a deliverable (text must appear in that row)
PROVIDES = {
    "architecture document in TheOffice": None,
    "pstack install + model config": 0,
    "identities": 1, "model gateway": 1, "task bus": 1, "event log": 1,
    "spend reservations": 1, "dashboard": 1, "owner stop": 1,
    "Outlook provisioning and runtime": 2, "receipt ingestion": 2, "accounting sandbox": 2,
    "bank feed": 2, "purchasing broker": 2, "recovery directory": 2,
    "signup, charge, refund": 3, "memory review": 3,
    "claim store + scoped retrieval index (section 5)": None,
    "legal/compliance case system and gates (section 9)": None,
    "Owner funds the entity": 4,
}
for comp, m in PROVIDES.items():
    if m is not None:
        key = comp.split(" + ")[0].split(",")[0]
        assert key.lower() in rows[m]["deliverable"].lower(), (comp, m)

# exit test fragment -> components it needs
NEEDS = [
    (0, "passes the read-only $160 poteto-mode check in section 6", ["pstack install + model config", "architecture document in TheOffice"]),
    (1, "Two authorized purchases racing for the last $15 of an allocated category cannot both commit $10", ["spend reservations", "bank feed"]),
    (1, "Run the four bank-balance scenarios in section 7", ["spend reservations", "bank feed"]),
    (1, "Replay a pending-to-settled debit and verify free cash changes only once", ["event log", "bank feed"]),
    (1, "A manager cannot raise its own cap", ["identities"]),
    (2, "Business A cannot read Business B's inbox", ["Outlook provisioning and runtime", "identities"]),
    (2, "A duplicated invoice and webhook post once", ["receipt ingestion", "accounting sandbox"]),
    (3, "A simulated sale, fee, payout and refund reconcile end to end", ["signup, charge, refund", "bank feed", "accounting sandbox"]),
    (3, "Exhausting model credits queues paid API work with zero bank spend", ["model gateway", "task bus"]),
    (3, "A timed-out purchase does not duplicate", ["purchasing broker"]),
    (3, "Revoked or expired guidance disappears from current retrieval", ["claim store + scoped retrieval index (section 5)"]),
    (4, "An unrelated customer pays, receives the promised service and appears in reconciled books", ["Owner funds the entity", "legal/compliance case system and gates (section 9)"]),
    (5, "The second GM retrieves the approved lesson", ["claim store + scoped retrieval index (section 5)"]),
]
WHY = {
    "bank feed": cite(163, "If the feed is older than the configured freshness limit or a discrepancy affects headroom, pause new discretionary commitments"),
    "legal/compliance case system and gates (section 9)": cite(244, "Policy automatically opens one on a triggering event") + " and " + cite(248, "U.S. launch"),
    "claim store + scoped retrieval index (section 5)": cite(99, "a scoped text/vector index for discovery"),
    "architecture document in TheOffice": cite(138, "Read section 7 of the architecture"),
}

print("Milestone table parsed from the plan:")
for m, r in rows.items():
    print(f"  M{m} (L{r['line']}): {r['deliverable'][:110]}")

print("\nExit-test dependencies:")
problems = []
for m, frag, comps in NEEDS:
    assert frag in rows[m]["exit"], (m, frag)
    for c in comps:
        p = PROVIDES[c]
        if p is None:
            tag = "NOT DELIVERED BY ANY MILESTONE"
        elif p > m:
            tag = f"FORWARD DEPENDENCY: delivered in M{p}"
        else:
            continue
        problems.append((m, frag, c, tag))
        print(f"  M{m} exit '{frag[:70]}' needs [{c}] -> {tag}")
        if c in WHY:
            print(f"       because {WHY[c]}")

# ---------------- treasury capacity during the build ----------------------
block = "\n".join(LINES[189:206])  # the ```yaml block, lines 190-206
policy = yaml.safe_load(block.replace("```yaml", "").replace("```", ""))
print("\nPolicy parsed from the plan's YAML block:", {k: policy[k] for k in ("reserve", "free_cash_shares_bps", "bank_feed_max_age_hours")})
print(cite(154, "Treasury activates the cash budget when the bank confirms the deposit"))
print(cite(107, "Enable paid infrastructure or accounting SaaS only after quoting its cash cost within the $60 opening tools allocation"))
print(cite(306, "Owner funds the entity"))


def capacity(b_cents, o_cents, feed_age_h):
    r = policy["reserve"]
    reserve = max(r["floor_cents"], -(-b_cents * r["share_bps"] // 10000))
    f = max(0, b_cents - reserve - o_cents)
    if feed_age_h is None or feed_age_h > policy["bank_feed_max_age_hours"]:
        return f, 0, "paused: no fresh bank feed"
    tools = f * policy["free_cash_shares_bps"]["tools"] // 10000
    return f, tools, "ok"


print("\nSpending capacity under the plan's own rule, by build stage:")
stages = [
    ("M0-M1: no bank feed yet, no deposit", 0, 0, None),
    ("M2-M3: bank feed live, entity not yet funded (deposit is an M4 step)", 0, 0, 1),
    ("M4: owner deposit of $500 confirmed, feed fresh", 50000, 0, 1),
]
for label, b, o, age in stages:
    f, tools, why = capacity(b, o, age)
    print(f"  {label:<72} F=${f/100:>6.2f}  tools envelope=${tools/100:>6.2f}  ({why})")

print(f"\nSummary: {len(problems)} exit-test requirements are forward or undelivered; "
      "authorized tool spend is $0 for every stage before M4, so any paid hosting, domain or "
      "licence that M1-M3 need has no funding path inside the policy.")

# ---------------- what must exist before the first dollar ----------------
deliv = []
for m in range(0, 5):
    parts = re.split(r",\s*|\s+and\s+", rows[m]["deliverable"])
    deliv += [(m, p.strip()) for p in parts if p.strip()]
print(f"\nBefore the first dollar (M4 exit): {len(deliv)} listed deliverables across M0-M4, plus "
      f"{sum(1 for c, p in PROVIDES.items() if p is None)} required components no milestone lists:")
for m in range(0, 5):
    print(f"  M{m}: " + "; ".join(p for mm, p in deliv if mm == m))

# ---------------- effort proxy per milestone ------------------------------
# Counts come from the plan text. The day figures are an ASSUMPTION (S=1, M=3,
# L=8 builder-days per deliverable), printed only to show scale.
SIZE = {"S": 1, "M": 3, "L": 8}
EFFORT = {
    0: [("checkout + AGENTS.md", "S"), ("pstack install + setup", "S")],
    1: [("charter config", "S"), ("identities (Entra app per boundary)", "M"), ("secret broker (Key Vault)", "M"),
        ("model gateway (2 SDKs, registry, entitlement metering)", "L"), ("task bus", "M"), ("event log + outbox", "M"),
        ("spend reservations (atomic, policy engine)", "L"), ("dashboard", "M"), ("owner stop", "M")],
    2: [("Outlook provisioning + runtime (Exchange RBAC scopes)", "L"), ("receipt ingestion", "M"),
        ("accounting sandbox / double-entry ledger", "L"), ("bank feed", "M"), ("purchasing broker (isolated card flow)", "L"),
        ("recovery directory", "S")],
    3: [("research memo + competing recommendation agents", "M"), ("signup/charge/refund (processor test mode)", "M"),
        ("close", "M"), ("memory review (+ unlisted claim store/index)", "L"), ("office replay", "M")],
    4: [("provider activation + offer launch", "M"), ("(unlisted) legal/compliance gates for a U.S. launch", "M")],
}
OWNER_ACTS = [
    cite(230, "Owner or delegated tenant admin verifies domain, establishes billing and licenses, grants initial admin consent"),
    cite(212, "Only a human can create those cards, increase their limits or unfreeze them"),
    cite(212, "At bootstrap the owner establishes or links the business account"),
    cite(306, "Owner funds the entity, activates needed providers"),
    cite(238, "Route personal attestations, provider-required MFA, contractual signatures"),
]
print("\nEffort proxy (sizes are an assumption; S=1, M=3, L=8 builder-days):")
total = 0
for m, items in EFFORT.items():
    d = sum(SIZE[s] for _, s in items)
    total += d
    print(f"  M{m}: {len(items):>2} work items, ~{d:>3} builder-days  | " + "; ".join(f"{n} [{s}]" for n, s in items))
print(f"  Before the first dollar (M0-M4): ~{total} builder-days of work at $0 authorized cash, plus owner acts:")
for a in OWNER_ACTS:
    print("    ", a)
