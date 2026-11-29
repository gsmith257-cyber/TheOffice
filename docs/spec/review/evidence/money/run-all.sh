#!/usr/bin/env bash
# Re-runs every money-lens repro. Usage: bash run-all.sh [path-to-plan.md]
# Output is also written to out/<id>.txt. Web evidence is read from fetched/ (pages saved 2026-11-29);
# set REFETCH=1 to pull the reachable Anthropic pages again before the quote check.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
PLAN="${1:-$HERE/../../upload/Agent_Company_Architecture.md}"
mkdir -p "$HERE/out"
if [ "${REFETCH:-0}" = "1" ]; then
  while read -r name url; do
    curl -sS -L --max-time 40 -A "Mozilla/5.0 (compatible; research-client)" -o "$HERE/fetched/$name.html" "$url" \
      && python3 -I "$HERE/scripts/html2text.py" "$HERE/fetched/$name.html" > "$HERE/fetched/$name.txt"
  done <<'URLS'
claude_api_credits https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans
claude_agent_sdk https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan
claude_max_plan https://support.claude.com/en/articles/11049741-what-is-the-max-plan
claude_pricing https://claude.com/pricing
claude_api_pricing https://platform.claude.com/docs/en/about-claude/pricing
claude_code_legal https://code.claude.com/docs/en/legal-and-compliance
anthropic_consumer_terms https://www.anthropic.com/legal/consumer-terms
anthropic_aup https://www.anthropic.com/legal/aup
anthropic_credit_terms https://www.anthropic.com/legal/credit-terms
URLS
fi
run(){ id="$1"; title="$2"; shift 2; echo; echo "=== $id: $title"; echo "\$ $*"; "$@" 2>&1 | tee "$HERE/out/$id.txt"; }
cd "$HERE"
run M0  "control: every section 3/6/7 table number reproduces (not a finding)"        python3 -I scripts/m0_tables.py
run M1  "20%-of-cash reserve: one debit moves free cash twice; spending mints authority" python3 -I scripts/m1_settlement.py
run M2  "'15% of F' category split: readings disagree; one lets tools spend all of F"   python3 -I scripts/m2_category_split.py
run M3  "shrink/regrant is undefined and path-dependent; refunds a consumed pilot"      python3 -I scripts/m3_shrink_path.py
run M4  "single-action limits as a share of current F: examples hold only once"         python3 -I scripts/m4_role_limits.py
run M5  "recheck-before-execution contradicts three other rules"                        python3 -I scripts/m5_recheck.py
run M6  "refundable receipts: spendable or owed? readings differ by all receipts"       python3 -I scripts/m6_refund_exposure.py
run M7  "section 3 pilot does not fit the section 7 envelopes"                          python3 -I scripts/m7_pilot_budget.py
run M8  "the initial policy YAML fails the plan's own validation sentence"              python3 -I scripts/m8_policy_validation.py "$PLAN"
run M9  "section 6 stack: monthly burn against a one-time \$60 tools allocation"        python3 -I scripts/m9_stack_cost.py
run M10 "section 10 subscription claims against provider pages"                         bash scripts/m10_terms.sh
run M11 "control: section 10 inference illustration recomputed from the live price page" python3 -I scripts/m11_inference.py fetched/claude_api_pricing.txt
