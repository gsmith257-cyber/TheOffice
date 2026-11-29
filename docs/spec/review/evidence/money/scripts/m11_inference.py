"""M11 (control plus one consequence): recompute the section 10 inference illustration from
the live Anthropic price page saved in fetched/claude_api_pricing.txt."""
import sys, re
lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
def price(model):
    i = next(k for k, l in enumerate(lines) if l.startswith(model) and lines[k+1].startswith("$"))
    f = lambda s: float(re.match(r"\$([0-9.]+) / MTok", s).group(1))
    return f(lines[i+1]), f(lines[i+2])
claims = {"[model]": 0.16, "[model]": 0.08, "[model]": 0.04}
for m, want in claims.items():
    i, o = price(m)
    got = 10000 * i / 1e6 + 2000 * o / 1e6
    print(f"  {m:<18} ${i}/MTok in, ${o}/MTok out -> 10k in + 2k out = ${got:.2f}  plan says ${want:.2f}  {'MATCH' if abs(got-want)<1e-9 else 'MISMATCH'}")
print("  [model]: developers.openai.com not reachable. Web-search summaries of third-party pages say $8 / $40, which also gives $0.16. Unverified.")
si, so = price("[model]")
task = 40 * (10000 * si + 2000 * so) / 1e6
print(f"  plan: 'One worker doing 40 such [model] calls costs $1.60' -> recomputed ${task:.2f}")
print(f"  consequence the plan does not state: a $100 Max grant buys {100/task:.1f} such worker tasks a month ({100/task/30:.1f} a day) per Console organization;")
print(f"  the two Max grants cannot be pooled ('each Console organization can receive credits from only one plan'), and at $0 cash overage 'API requests stop until your next monthly credits arrive'")
