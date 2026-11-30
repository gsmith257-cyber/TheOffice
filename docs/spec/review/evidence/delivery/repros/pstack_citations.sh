#!/usr/bin/env bash
# Check every pstack command, skill name and path the plan cites (section 6,
# lines 127-140) against the upstream clone (read as data only; nothing in it
# is executed). Also checks two plan claims the clone contradicts.
set -u
SCR=/tmp/claude-0/-home-user-TheOffice/c4709e42-e840-5e62-ae59-74cf08eb1b4e/scratchpad
UP="$SCR/ext/cursor-plugins"
PLAN="$SCR/upload/Agent_Company_Architecture.md"
H="$UP/harness/pstack/claude-code"
ok()  { printf '  OK    %s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; }
chk() { if eval "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }

echo "upstream revision: $(git -C "$UP" log -1 --format='%h %cs') pstack version: $(python3 -I -c "import json;print(json.load(open('$H/.claude-plugin/plugin.json'))['version'])")"
echo "[commands and paths the plan cites]"
chk "/plugin marketplace add cursor/plugins (README)"        "grep -qF '/plugin marketplace add cursor/plugins' '$UP/pstack/README.md'"
chk "/plugin install pstack@cursor-plugins (marketplace name + plugin)" "python3 -I -c \"import json,sys;d=json.load(open('$UP/.claude-plugin/marketplace.json'));sys.exit(0 if d['name']=='cursor-plugins' and any(p['name']=='pstack' for p in d['plugins']) else 1)\""
chk "/pstack:setup-pstack -> skills/setup-pstack/SKILL.md"   "test -f '$H/skills/setup-pstack/SKILL.md'"
chk "/pstack:poteto-mode -> skills/poteto-mode/SKILL.md"     "test -f '$H/skills/poteto-mode/SKILL.md'"
chk "/add-plugin pstack (Cursor)"                            "grep -qF '/add-plugin pstack' '$UP/pstack/README.md'"
chk "tree/main/pstack#install anchor"                        "grep -q '^## install' '$UP/pstack/README.md'"
chk "pstack/docs/harness/claude-code.md"                     "test -f '$UP/pstack/docs/harness/claude-code.md'"
chk "pstack/skills/poteto-mode/SKILL.md"                     "test -f '$UP/pstack/skills/poteto-mode/SKILL.md'"
chk "an investigation playbook exists"                       "test -f '$H/skills/poteto-mode/playbooks/investigation.md'"

echo "[plan claim: AGENTS.md tells each builder to start tasks with poteto-mode (L127)]"
grep -n 'disable-model-invocation' "$H/skills/poteto-mode/SKILL.md" | sed 's/^/  poteto-mode SKILL.md:/'
echo "  skills the model itself may invoke (no disable-model-invocation): $(grep -L 'disable-model-invocation: true' "$H"/skills/*/SKILL.md | xargs -n1 dirname | xargs -n1 basename | tr '\n' ' ')"
grep -n 'The `Skill` tool refuses most pstack skills' "$H/docs/harness/claude-code.md" | sed 's/^/  adapter:/' | cut -c1-200

echo "[plan claim: give poteto-mode 'the task budget' and apply it to parent, delegates and reviews combined (L127, L136)]"
grep -n -o 'Give it the intended outcome, relevant files or evidence, the verification condition and the task budget' "$PLAN" | sed 's/^/  plan L/'
grep -n -o 'Apply the same task budget to the parent run, delegated work and reviews combined' "$PLAN" | sed 's/^/  plan L/'
echo "  every 'budget' in poteto-mode + setup-pstack + adapter:"
( cd "$H" && grep -n -o -i '[^.]*budget[^.]*' skills/poteto-mode/SKILL.md skills/setup-pstack/SKILL.md docs/harness/claude-code.md | cut -c1-190 | sed 's/^/    /' )
n=$(grep -c -i -E 'max(imum)? (cost|spend|tokens|tool calls)|cost (cap|ceiling|limit)|token budget|spend (cap|limit)' "$H/skills/poteto-mode/SKILL.md" "$H/skills/setup-pstack/SKILL.md" "$H"/skills/poteto-mode/playbooks/*.md | awk -F: '{s+=$2} END {print s}')
echo "  lines naming a cost, token or tool-call cap in poteto-mode, its playbooks and setup-pstack: $n"
echo "  default models (setup-pstack rule shape):"; grep -E '^(feature, refactoring|swarm workers|judgment and prose):' "$H/skills/setup-pstack/SKILL.md" | sed 's/^/    /'

echo "[poteto-mode non-negotiable: 'Before commit -> /deslop from the cursor-team-kit plugin']"
grep -n 'deslop' "$H/skills/poteto-mode/SKILL.md" | sed 's/^/  poteto-mode:/'
python3 -I -c "
import json
c=[p['name'] for p in json.load(open('$UP/.claude-plugin/marketplace.json'))['plugins']]
k=[p['name'] for p in json.load(open('$UP/.cursor-plugin/marketplace.json'))['plugins']]
print('  Claude Code marketplace plugins:', c, '| cursor-team-kit present:', 'cursor-team-kit' in c)
print('  Cursor marketplace has cursor-team-kit:', 'cursor-team-kit' in k)"
grep -c -i 'cursor-team-kit\|deslop' "$H/docs/harness/claude-code.md" | sed 's/^/  adapter rows mapping cursor-team-kit or deslop: /'
