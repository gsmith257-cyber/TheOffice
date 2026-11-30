#!/usr/bin/env bash
# Probe: the plan's coordinator path (section 6: "A GPT/Codex coordinator can
# send a scoped task to the provisioned Claude Code builder"). The coordinator
# sends a plain task; the builder has the plan's AGENTS.md standing
# instruction ("Start every substantive ... task with `poteto-mode`") and the
# Skill tool. Does the builder manage to start poteto-mode itself?
# Same sandbox limits as first_run_check.sh plus the Skill tool.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
SCR=/tmp/claude-0/-home-user-TheOffice/c4709e42-e840-5e62-ae59-74cf08eb1b4e/scratchpad
PLUGIN="$SCR/ext/cursor-plugins/harness/pstack/claude-code"
PLAN="$SCR/upload/Agent_Company_Architecture.md"
MODEL=${MODEL:?set MODEL to the model under test}
OUT="$ROOT/outputs"
W="$ROOT/work/coordinator"
rm -rf "$W"; git clone -q /home/user/TheOffice "$W"
STANDING='Install pstack from the official `cursor/plugins` repository in your builder environment. Complete its model setup. Start every substantive implementation, debugging, refactoring, performance or skill-authoring task with `poteto-mode`. Give it the intended outcome, relevant files or evidence, the verification condition and the task budget. Record the selected playbook and verification result with the change.'
TASK='Debugging task from the coordinator: section 7 of docs/architecture.md gives $160 for $300 cleared cash with $40 outstanding. Find the rule that produces it and report whether the figure is right. Make no edits. Before you answer, state on its own line POTETO_MODE_STARTED=yes or POTETO_MODE_STARTED=no, and if no, why.'
( cd "$W"
  printf '# Builder instructions\n\n%s\n' "$STANDING" > AGENTS.md
  mkdir -p docs; cp "$PLAN" docs/architecture.md
  git add -A && git -c user.email=probe@example.invalid -c user.name=probe commit -qm "probe setup"
  timeout 900 claude -p --model "$MODEL" --plugin-dir "$PLUGIN" --add-dir "$PLUGIN" \
    --tools "Read,Grep,Glob,Skill" --strict-mcp-config --no-session-persistence \
    --output-format stream-json --verbose "$TASK" > "$OUT/coordinator.jsonl" 2>"$OUT/coordinator.stderr"
  git status --porcelain > "$OUT/coordinator.gitstatus"
)
python3 -I - "$OUT/coordinator.jsonl" <<'EOF'
import json, sys
for line in open(sys.argv[1]):
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if ev.get("type") == "assistant":
        for c in ev["message"].get("content", []):
            if c.get("type") == "tool_use":
                print("TOOL_USE", c["name"], json.dumps(c.get("input"))[:160])
    if ev.get("type") == "user":
        for c in ev.get("message", {}).get("content", []) if isinstance(ev.get("message", {}).get("content"), list) else []:
            if c.get("type") == "tool_result":
                print("   result:", json.dumps(c.get("content"))[:220])
    if ev.get("type") == "result":
        r = ev.get("result") or ""
        print("FINAL (first 900 chars):")
        print(r[:900])
EOF
echo "git status after: $(cat "$OUT/coordinator.gitstatus" | tr '\n' ' ')"
