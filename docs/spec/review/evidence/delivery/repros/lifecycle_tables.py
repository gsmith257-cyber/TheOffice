"""Encode the section 4 venture lifecycle, the section 5 claim lifecycle and
the section 8 connector lifecycle as transition tables, using only
transitions the plan states (each with a checked citation). Then report:
non-terminal states with no exit, states with no entry, state names the plan
uses that no table defines, and conditions that fall between two triggers.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from planref import LINES, cite, grep  # noqa: E402

LIVE = ["Operating", "Watch", "Turnaround"]


def analyse(name, states, terminal, transitions, extra_names):
    print(f"\n=== {name} ===")
    for (src, dst, why) in transitions:
        print(f"  {src:>12} -> {dst:<12} {why}")
    outs = {s: [d for (a, d, _) in transitions if a == s] for s in states}
    ins = {s: [a for (a, d, _) in transitions if d == s] for s in states}
    no_exit = [s for s in states if s not in terminal and not outs[s]]
    no_entry = [s for s in states if not ins[s] and s != states[0]]
    print("  non-terminal states with NO stated exit:", no_exit or "none")
    print("  states with NO stated entry (besides the first):", no_entry or "none")
    for word, where in extra_names:
        lines = grep(word)
        print(f"  name used but not a state in this table: {word!r} on lines {lines}  ({where})")
    return no_exit, no_entry


# ---------------- venture lifecycle (section 4 table, lines 78-83) ----------
V_STATES = ["Incubate", "Operating", "Watch", "Turnaround", "Hold", "Wind-down", "Archived"]
t_watch = cite(79, "Two sufficiently sampled periods below the contribution target, rising refunds, or one material operational miss")
t_turn = cite(80, "Verified deterioration with a testable cause and enough runway")
t_hold = cite(81, "Suspected credential compromise, prohibited sale, material unreconciled cash discrepancy or reserve breach")
t_wd = cite(82, "Recovery deadline missed, thesis falsified, loss cap exhausted, or confirmed red flag makes continued operation untenable")
t_arch = cite(83, "Accounting and compliance verify settlements, retention schedule and remaining contingent liabilities")
t_hold_exit = cite(45, "an independent reviewer decides release or wind-down")
t_inc = cite(63, "Release only the pilot tranche")
V_T = [("Operating", "Watch", t_watch)]
V_T += [(s, "Turnaround", t_turn) for s in ("Operating", "Watch")]
V_T += [(s, "Hold", t_hold) for s in LIVE]
V_T += [(s, "Wind-down", "thesis falsified / loss cap / red flag (L82)") for s in LIVE + ["Incubate"]]
V_T += [("Turnaround", "Wind-down", "recovery deadline missed (L82)")]
V_T += [("Hold", "Wind-down", t_hold_exit)]
V_T += [("Wind-down", "Archived", t_arch)]
# Incubate is section 3's last pre-scale stage; the plan never says when a
# pilot becomes "Operating". Hold "release" names no target state.
v_no_exit, v_no_entry = analyse(
    "Venture lifecycle (section 3 Incubate + section 4 table)", V_STATES, {"Archived"}, V_T,
    [("pause", "CEO owns 'pause' (L20); owner console 'pause and recovery' (L119)")])
print("  Incubate exit to Operating stated? ", any(a == "Incubate" and d == "Operating" for a, d, _ in V_T),
      f"(Incubate row says only {t_inc})")
print("  Watch -> Operating (recovered / false alarm) stated?", any(a == "Watch" and d == "Operating" for a, d, _ in V_T))
print("  Turnaround -> Operating (exit thresholds met) stated?", any(a == "Turnaround" and d == "Operating" for a, d, _ in V_T))
print("  Hold 'release' target state stated?", False, f"({t_hold_exit} names no state)")


def reach(start, T):
    seen, todo = set(), [start]
    while todo:
        x = todo.pop()
        for a, d, _ in T:
            if a == x and d not in seen:
                seen.add(d)
                todo.append(d)
    return sorted(seen)


for s0 in ("Incubate", "Watch", "Turnaround", "Hold"):
    r = reach(s0, V_T)
    print(f"  reachable from {s0:<10}: {r}   Operating reachable: {'Operating' in r}")

print("\n  Gap between triggers: a venture in Watch whose deterioration is verified")
gap_cases = [
    ("verified deterioration, testable cause, enough runway", True, True),
    ("verified deterioration, NO testable cause, enough runway", False, True),
    ("verified deterioration, testable cause, NOT enough runway", True, False),
]
for label, cause, runway in gap_cases:
    to_turn = cause and runway
    # none of L82's four wind-down triggers is 'deterioration'; only loss cap exhaustion would apply, later
    print(f"    {label:<60} -> {'Turnaround' if to_turn else 'no rule fires: stays in Watch until the loss cap is exhausted'}")

# ---------------- claim lifecycle (section 5, lines 101-103) ----------------
c_life = cite(101, "Its lifecycle is proposed → verified → contested, expired or superseded")
c_excl = cite(101, "Current recommendations exclude it until revalidated")
c_quar = cite(103, "On contradiction, quarantine the claim, identify dependent decisions, assign revalidation")
c_m3 = cite(305, "Revoked or expired guidance disappears from current retrieval")
C_STATES = ["proposed", "verified", "contested", "expired", "superseded"]
C_T = [("proposed", "verified", c_life),
       ("verified", "contested", c_life), ("verified", "expired", c_life), ("verified", "superseded", c_life),
       ("expired", "verified", c_excl + " (revalidation implied)")]
c_no_exit, _ = analyse("Claim lifecycle (section 5)", C_STATES, {"superseded"}, C_T,
                       [("quarantine", c_quar), ("revoked", "milestone 3 exit test " + c_m3)])
print("  a proposed claim that fails verification has an exit?", any(a == "proposed" and d != "verified" for a, d, _ in C_T))
print("  retrieval rule stated for: expired=excluded (L101); proposed=UNSTATED; contested=UNSTATED")
print("  'revoked' is a claim state?", "revoked" in C_STATES, "-> milestone 3 exit test checks a state the lifecycle never defines")

# ---------------- connector lifecycle (section 8, line 224) ----------------
k_life = cite(224, "Lifecycle is proposed → compared → funded → sandbox-tested → scoped → live → reviewed or revoked")
K_STATES = ["proposed", "compared", "funded", "sandbox-tested", "scoped", "live", "reviewed", "revoked"]
K_T = [(a, b, k_life if i == 0 else "(chain, L224)") for i, (a, b) in
       enumerate(zip(K_STATES[:6], K_STATES[1:7]))] + [("live", "revoked", "(L224)")]
k_no_exit, _ = analyse("Connector lifecycle (section 8)", K_STATES, {"revoked"}, K_T, [])
print("  failure exits stated (e.g. sandbox test fails, funding declined)?", False)

print("\nSUMMARY")
print("  venture: non-terminal states with no exit:", v_no_exit, "| states with no entry:", v_no_entry)
print("  claim:   non-terminal states with no exit:", c_no_exit, "| undefined names used: quarantine, revoked")
print("  connector: non-terminal states with no exit:", k_no_exit)
