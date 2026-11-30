"""M8: run the section 7 validation sentence against the section 7 policy block.
"Validate nonnegative integer caps, category weights totaling 10,000 basis points,
ordered role ceilings and per-entity scope." Reads the YAML out of the plan itself."""
import sys, re, yaml
plan = open(sys.argv[1], encoding="utf-8").read()
block = re.search(r"```yaml\n(.*?)```", plan, re.S).group(1)
pol = yaml.safe_load(block)
errs = []
def cap(name, v):
    if not (isinstance(v, int) and not isinstance(v, bool) and v >= 0):
        errs.append(f"{name} = {v!r} is not a nonnegative integer")
cap("reserve.floor_cents", pol["reserve"]["floor_cents"])
for r, v in pol["single_action_limits"].items(): cap(f"single_action_limits.{r}.max_cents", v["max_cents"])
cap("rolling_30d_discretionary_cap_cents", pol["rolling_30d_discretionary_cap_cents"])
cap("cash_api_overage_cap_cents_per_month", pol["cash_api_overage_cap_cents_per_month"])
w = sum(pol["free_cash_shares_bps"].values())
if w != 10000: errs.append(f"category weights total {w}")
m = [pol["single_action_limits"][r]["max_cents"] for r in ("gm", "director", "ceo")]
if m != sorted(m): errs.append("role ceilings not ordered")
if not any(k in pol for k in ("legal_entity", "entity", "entity_id")): errs.append("no per-entity scope field in the block ('Budget settings apply separately to each legal entity')")
print("  weights total:", w, "| role ceilings:", m)
for e in errs: print("  INVALID:", e)
print("  the plan's initial policy", "FAILS" if errs else "passes", "the plan's own validation rule")
