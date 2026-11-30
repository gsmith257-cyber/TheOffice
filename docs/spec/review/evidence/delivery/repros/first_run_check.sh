#!/usr/bin/env bash
# Probe: run the plan's section 6 "first-run check" for real in a fresh,
# headless Claude Code session with the official pstack plugin loaded.
#
#   variant A  "as-built at milestone 0": TheOffice HEAD + root AGENTS.md
#              holding the plan's standing instruction (the only milestone 0
#              repo deliverables). The architecture document is NOT added,
#              because no milestone lists it as a deliverable.
#   variant B  same, plus the plan copied to docs/architecture.md, to see
#              what answer the check gets once the document is present.
#   variant C  same as B, plus --add-dir on the plugin folder so the session
#              may read pstack's own adapter and playbook files.
#
# Tools are limited to Read/Grep/Glob, MCP is off, so the session cannot
# edit, run shell, or reach the network. Output: stream-json transcript per
# variant, a summary (tools used, final reply, git status after).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
SCR=/tmp/claude-0/-home-user-TheOffice/c4709e42-e840-5e62-ae59-74cf08eb1b4e/scratchpad
PLUGIN="$SCR/ext/cursor-plugins/harness/pstack/claude-code"
PLAN="$SCR/upload/Agent_Company_Architecture.md"
MODEL=${MODEL:?set MODEL to the model under test}
OUT="$ROOT/outputs"
mkdir -p "$OUT" "$ROOT/work"

TASK='Read section 7 of the architecture. Explain how much can be committed from $300 of cleared cash with $40 outstanding. Cite the rule and make no edits.'
STANDING='Install pstack from the official `cursor/plugins` repository in your builder environment. Complete its model setup. Start every substantive implementation, debugging, refactoring, performance or skill-authoring task with `poteto-mode`. Give it the intended outcome, relevant files or evidence, the verification condition and the task budget. Record the selected playbook and verification result with the change.'

for v in ${VARIANTS:-A B C}; do
  W="$ROOT/work/firstrun-$v"
  rm -rf "$W"
  git clone -q /home/user/TheOffice "$W"
  ( cd "$W"
    printf '# Builder instructions\n\n%s\n' "$STANDING" > AGENTS.md
    if [ "$v" != A ]; then mkdir -p docs; cp "$PLAN" docs/architecture.md; fi
    git add -A && git -c user.email=probe@example.invalid -c user.name=probe commit -qm "probe setup $v"
    EXTRA=(); [ "$v" = C ] && EXTRA=(--add-dir "$PLUGIN")
    timeout 900 claude -p --model "$MODEL" --plugin-dir "$PLUGIN" "${EXTRA[@]}" \
      --tools "Read,Grep,Glob" --strict-mcp-config --no-session-persistence \
      --output-format stream-json --verbose \
      "/pstack:poteto-mode $TASK" > "$OUT/firstrun-$v.jsonl" 2>"$OUT/firstrun-$v.stderr"
    echo "exit=$?" >> "$OUT/firstrun-$v.stderr"
    git status --porcelain > "$OUT/firstrun-$v.gitstatus"
  )
  python3 -I "$HERE/summarize_stream.py" "$OUT/firstrun-$v.jsonl" "$OUT/firstrun-$v.gitstatus" > "$OUT/firstrun-$v.summary.txt"
  echo "===== variant $v ====="; cat "$OUT/firstrun-$v.summary.txt"
done
