"""M0 (control, not a finding): reproduce every number in the section 7 tables,
the purchasing example, the section 6 $160 check and the section 3 arithmetic."""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury import *

ok = True
def check(label, got, want):
    global ok
    good = got == want
    ok &= good
    print(f"  {'PASS' if good else 'FAIL'}  {label}: got {got}, plan says {want}")

print("Bank scenario table")
for B, O, res, F, lim in [(50000, 0, 10000, 40000, (2000, 6000, 10000)),
                          (30000, 4000, 10000, 16000, (800, 2400, 4000)),
                          (80000, 0, 16000, 64000, (3200, 9600, 16000)),
                          (12000, 3000, 10000, 0, (0, 0, 0))]:
    f = free_cash(B, O)
    check(f"B={usd(B)} O={usd(O)} reserve", reserve_target(B), res)
    check(f"B={usd(B)} O={usd(O)} free cash", f, F)
    check(f"B={usd(B)} O={usd(O)} gm/director/ceo", tuple(role_limit(r, f) for r in ("gm", "director", "ceo")), lim)
print("Category table at $500")
check("split of $400", split(40000), {"tools": 6000, "research": 8000, "pilot": 20000, "unallocated": 6000})
print("Purchasing example at opening (F=$400)")
F = 40000
for amt, want in [(1500, "gm"), (4500, "director"), (8500, "ceo"), (34000, "owner")]:
    who = next((r for r in ("gm", "director", "ceo") if amt <= role_limit(r, F)), "owner")
    check(f"{usd(amt)} first authorized approver", who, want)
print("Section 6 first-run check: $300 cleared, $40 outstanding")
check("free cash", free_cash(30000, 4000), 16000)
print("Section 3 pilot arithmetic")
check("$49 - $9", 49 - 9, 40)
check("$60 CAC payback months", 60 / 40, 1.5)
check("$90 CAC payback months", 90 / 40, 2.25)
print("ALL TABLE NUMBERS REPRODUCE" if ok else "MISMATCH")
print("Section 11 exit test, run against the rules with an atomic reserve: two purchases race for the last $15 of a category")
t = Treasury(50000); t.unused["tools"] = 1500; t.unused["unallocated"] += 4500
a, _ = t.reserve("a", "gm", "tools", 1000); b, _ = t.reserve("b", "gm", "tools", 1000)
print(f"  first commits $10: {a}; second commits $10: {b}  (the rules pass this test when the reserve is atomic)")
