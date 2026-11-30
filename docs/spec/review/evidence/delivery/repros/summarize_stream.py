"""Summarize a `claude -p --output-format stream-json --verbose` transcript.

Prints: whether the poteto-mode skill text reached the session, every tool
call with its main argument, the final reply, the dollar figures the reply
names, and the git status captured after the run.
"""
import json
import re
import sys

path, gitstatus = sys.argv[1], sys.argv[2]
tools, final, skill_loaded, init_cmds, first_text, denials = [], None, False, [], None, []
with open(path) as fh:
    for line in fh:
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if ev.get("type") == "system" and ev.get("subtype") == "init":
            init_cmds = [c for c in ev.get("slash_commands", []) if "pstack" in c]
        if ev.get("type") == "user":
            blob = json.dumps(ev)
            if "Poteto mode" in blob or "poteto-mode" in blob and "Non-negotiables" in blob:
                skill_loaded = True
        if ev.get("type") == "assistant":
            for c in ev.get("message", {}).get("content", []):
                if c.get("type") == "text" and first_text is None:
                    first_text = c.get("text", "")
                if c.get("type") == "tool_use":
                    inp = c.get("input", {})
                    arg = inp.get("file_path") or inp.get("pattern") or inp.get("path") or ""
                    tools.append(f"{c.get('name')}({arg})")
        if ev.get("type") == "result":
            final = ev.get("result")
            denials = [d.get("tool_input", {}).get("file_path") for d in ev.get("permission_denials") or []]

print("pstack slash commands visible:", len(init_cmds), "e.g.", [c for c in init_cmds if "poteto-mode" in c or "setup-pstack" in c])
print("first assistant text (poteto-mode rule: restate the goal first):", (first_text or "")[:160].replace("\n", " "))
print("permission-denied reads:", denials)
print("tool calls (%d):" % len(tools))
for t in tools:
    print("  ", t)
print("reads investigation playbook:", any("investigation.md" in t for t in tools))
print("reply uses Investigation output headings (Overview/Key Concepts/How It Works):", all(h in (final or "") for h in ("Overview", "Key Concepts", "How It Works")))
print("final reply:")
print("-----")
print(final)
print("-----")
amounts = re.findall(r"\$\d[\d,]*(?:\.\d+)?", final or "")
print("dollar figures in reply:", amounts)
print("reply contains $160:", "$160" in (final or ""))
st = open(gitstatus).read().strip()
print("git status after run:", st if st else "(clean)")
