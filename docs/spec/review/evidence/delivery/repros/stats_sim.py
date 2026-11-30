"""Small-sample error rates implied by the plan's research and monitoring
thresholds. Exact Poisson/binomial arithmetic, no randomness.

Assumptions (labelled, not from the plan): sales arrive independently, so a
period's count is Poisson; paid acquisition converts at a constant rate, so
expected sales = ad spend / CAC whatever the cost per click.
Plan inputs (cited): the $49 digest, $40 contribution per subscriber-month,
CAC examples $60 and $90, envelopes research $80 / pilot $200 /
unallocated $60, "five independent sales", the two-period Watch trigger and
the two-period funding-proposal gate.
"""
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from planref import cite  # noqa: E402

print(cite(70, "Five independent sales across the funded cohorts provide an initial signal of willingness to pay"))
print(cite(70, "A measured $60 acquisition cost would take 1.5 paid months to recover"))
print(cite(70, "At $90 acquisition cost the same offer needs 2.25 paid months"))
print(cite(169, "| Market research and validation | 20% of F | $80 |"))
print(cite(170, "| First paid pilot | 50% of F | $200 |"))
print(cite(171, "| Unallocated capital | 15% of F, released by the CEO against a milestone | $60 |"))
print(cite(79, "Two sufficiently sampled periods below the contribution target"))
print(cite(210, "five unrelated paying customers and two consecutive 30-day periods of positive contribution after direct costs"))


def pois_cdf(k, lam):
    if k < 0:
        return 0.0
    term, total = math.exp(-lam), math.exp(-lam)
    for i in range(1, k + 1):
        term *= lam / i
        total += term
    return total


def p_at_least(k, lam):
    return 1.0 - pois_cdf(k - 1, lam)


# ---------------------------------------------------------------- part 1
print("\n[1] What 'five independent sales' costs at the plan's own CAC figures")
budgets = {"research only ($80)": 80, "research + pilot ($280)": 280,
           "research + pilot + unallocated ($340)": 340, "all free cash ($400)": 400}
for cac in (60, 90):
    for name, b in budgets.items():
        print(f"    CAC ${cac}: {name:<40} buys at most {b // cac} sales  (need 5)")

print("\n[2] P(at least 5 sales) = P(Poisson(spend/CAC) >= 5)")
print("    CAC $40 and $60 are viable under the plan's economics ($40/month contribution;")
print("    1 and 1.5 months payback). CAC $120 and $240 are not (3 and 6 months).")
spends = [80, 280, 340, 400, 1000]
print("    spend:     " + "".join(f"{'$'+str(s):>9}" for s in spends))
for cac in (40, 60, 120, 240):
    row = "".join(f"{p_at_least(5, s / cac):>9.3f}" for s in spends)
    print(f"    CAC ${cac:<4}  {row}")
lam90 = next(l / 100 for l in range(100, 3000) if p_at_least(5, l / 100) >= 0.9)
print(f"    spend needed for a 90% chance of 5 sales at CAC $60: ${lam90 * 60:.0f} (free cash at opening: $400)")


# ---------------------------------------------------------------- part 3
def p_run_of_two(q, n):
    """P(at least one run of 2 consecutive 'hits' in n periods), hit prob q."""
    # states: 0 = last period not a hit, 1 = last period a hit; absorbing = done
    s0, s1, done = 1.0, 0.0, 0.0
    for _ in range(n):
        s0, s1, done = (s0 + s1) * (1 - q), s0 * q, done + s1 * q
    return done


def p_any_two(q, n):
    return 1 - (1 - q) ** n - n * q * (1 - q) ** (n - 1)


print("\n[3] Watch trigger: 'two sufficiently sampled periods below the contribution target'.")
print("    Healthy venture: true mean sales per period 20% ABOVE the level that meets target.")
print("    Failing venture: true mean 20% BELOW it. Period = 1 month, horizon 12 months.")
print("    sales/period at target | healthy: P(below) P(Watch, 2 consecutive) P(Watch, any 2) | failing: P(flag by month 2) P(by month 3)")
for mu_t in (5, 10, 25, 50, 100):
    thr = mu_t  # below target = fewer sales than the target-meeting level
    q_h = pois_cdf(math.ceil(thr) - 1, 1.2 * mu_t)
    q_f = pois_cdf(math.ceil(thr) - 1, 0.8 * mu_t)
    print(f"    {mu_t:>6}                 |   {q_h:.3f}       {p_run_of_two(q_h, 12):.3f}                {p_any_two(q_h, 12):.3f}"
          f"          |   {p_run_of_two(q_f, 2):.3f}              {p_run_of_two(q_f, 3):.3f}")

# ---------------------------------------------------------------- part 4
print("\n[4] Funding-proposal gate: 5 customers + two consecutive 30-day periods of positive")
print("    contribution. Period contribution = $40 x sales - $200 fixed/acquisition (assumed).")
print("    Losing venture: 4 sales/month (mean -$40/month). Profitable: 6 sales/month (mean +$40).")
for label, mu in (("losing (-$40/mo mean)", 4), ("profitable (+$40/mo mean)", 6)):
    q_pos = 1 - pois_cdf(5, mu)  # positive iff sales >= 6 ($240 > $200)
    for months in (3, 6, 12):
        print(f"    {label:<28} P(gate met within {months:>2} months) = {p_run_of_two(q_pos, months):.3f}"
              f"   (P(month positive) = {q_pos:.3f})")
