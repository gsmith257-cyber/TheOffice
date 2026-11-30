"""Shared helper: load the plan and assert that quoted text sits on a cited line.

Every encoded rule in these probes carries (line, quote). `cite()` fails loudly
if the plan does not contain that quote on that line, so the encodings stay
auditable against the real document.
"""
import sys

PLAN = "/tmp/claude-0/-home-user-TheOffice/c4709e42-e840-5e62-ae59-74cf08eb1b4e/scratchpad/upload/Agent_Company_Architecture.md"

with open(PLAN, encoding="utf-8") as fh:
    LINES = fh.read().split("\n")


def cite(line, quote):
    text = LINES[line - 1]
    if quote not in text:
        sys.exit(f"CITATION FAILED: line {line} does not contain {quote!r}")
    return f"L{line}: \"{quote}\""


def grep(word):
    """Return line numbers (1-based) whose text contains word, case-insensitive."""
    w = word.lower()
    return [i + 1 for i, t in enumerate(LINES) if w in t.lower()]
