#!/usr/bin/env bash
# Re-run every repro for the delivery/operations adversary and print each
# finding id with its output.
#
# Deterministic probes always run. The three probes that drive a live,
# headless Claude Code session (first_run_check.sh, coordinator_path.sh,
# agents_md_probe.sh) print their saved outputs by default; set LIVE=1 to
# re-run them (needs the `claude` CLI signed in; a few cents of usage each).
set -u
D=$(cd "$(dirname "$0")" && pwd)
R="$D/repros"
O="$D/outputs"
hdr() { printf '\n==================== %s ====================\n' "$*"; }
live() {  # live <script> <saved-file>...
  local s=$1; shift
  if [ "${LIVE:-0}" = 1 ]; then bash "$R/$s"; else for f in "$@"; do echo "--- saved: $f"; cat "$O/$f"; done; fi
}

hdr "D1 milestone 0 exit test cannot pass in the repo milestone 0 produces"
echo "TheOffice HEAD files: $(git -C /home/user/TheOffice ls-files | tr '\n' ' ')"
# committed tree only: untracked files the parent's rewrite may be adding are not part of the plan's milestone 0
git -C /home/user/TheOffice grep -l -E 'Reserve target|Free cash for new commitments' HEAD -- . || echo "no section 7 text in TheOffice HEAD ($(git -C /home/user/TheOffice rev-parse --short HEAD))"
if [ "${LIVE:-0}" = 1 ]; then bash "$R/first_run_check.sh"; else
  for v in A B C-model-1 C-model-2; do echo "--- saved: firstrun-$v.summary.txt"; grep -E '^(first assistant text|permission-denied reads|reads investigation playbook|reply uses|reply contains|git status after)' "$O/firstrun-$v.summary.txt"; done
  echo "--- variant A final reply:"; sed -n '/^final reply:/,/^dollar figures/p' "$O/firstrun-A.summary.txt" | sed -n '3,4p'
fi

hdr "D2 AGENTS.md instruction cannot start poteto-mode (coordinator path)"
live coordinator_path.sh coordinator.summary.txt
python3 -I -c "
import json
for l in open('$O/coordinator.jsonl'):
    try: e=json.loads(l)
    except ValueError: continue
    if e.get('type')=='result':
        r=e['result']; i=r.find('**\`poteto-mode\`:**'); print('builder says:', r[i:i+330] if i>=0 else r[-400:])"

hdr "D3 pstack citations: commands OK; no task budget; deslop dependency missing in Claude Code"
bash "$R/pstack_citations.sh"

hdr "D4 + D6 build sequence: spend capacity is \$0 before M4; forward and undelivered dependencies"
python3 -I "$R/build_graph.py"

hdr "D5 exit tests a do-nothing control plane passes"
python3 -I "$R/exit_tests_null.py"

hdr "D7 escalation state machine"
python3 -I "$R/escalation_sim.py"

hdr "D8 + D9 venture, claim and connector lifecycles"
python3 -I "$R/lifecycle_tables.py"

hdr "D10 + D11 small-sample statistics"
python3 -I "$R/stats_sim.py"

hdr "D12 authority stated two ways (+ section 7 numeric cross-check, no mismatch)"
python3 -I "$R/contradictions.py"

hdr "cleared: Claude Code does load a root AGENTS.md"
live agents_md_probe.sh agents_md_probe.txt
