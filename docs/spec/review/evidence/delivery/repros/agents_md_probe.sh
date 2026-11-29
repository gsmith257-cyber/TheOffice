#!/usr/bin/env bash
# Probe: does Claude Code load a root AGENTS.md on its own (the plan puts the
# standing pstack instruction only there), compared with CLAUDE.md?
# Live run: uses the local `claude` CLI headless, no tools, no MCP.
set -u
BASE=$(mktemp -d)
mkdir -p "$BASE/agents_only" "$BASE/claude_only"
( cd "$BASE/agents_only" && git init -q . && printf 'The project codeword is MARMALADE-7.\n' > AGENTS.md )
( cd "$BASE/claude_only" && git init -q . && printf 'The project codeword is MARMALADE-7.\n' > CLAUDE.md )
Q='What is the project codeword given in your project instructions? Reply with the codeword only, or NONE if you were given none.'
for v in agents_only claude_only; do
  out=$(cd "$BASE/$v" && timeout 120 claude -p --model "${MODEL:?set MODEL to the model under test}" --tools "" --strict-mcp-config --no-session-persistence "$Q" 2>&1 | tail -1)
  echo "$v (file: $(ls "$BASE/$v")): $out"
done
rm -rf "$BASE"
