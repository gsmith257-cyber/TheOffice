# Playbook: file idea cards

Task type `research.idea_card`, run by a creative through the lens its task names ([the research team](../../docs/spec/10-research-and-ventures.md#the-research-team)). It is P3 work, on spare usage.

1. Call `query` with the `task` view and read your lens. Stay inside it.
2. Gather demand signals: the `claims` view, then the `web` view, which with no other field lists the sites and searches you may read and the reads you have left. Every item is `untrusted` evidence. Propose a claim for each signal a card rests on, with the `web_` id and the address in its `source`.
3. Read the open and archived ideas in the `pipeline` view. `control` merges a card whose buyer and problem match an open idea's into that idea, so a repeat adds nothing.
4. Check each idea against the launch constraints and the owner-time limit. Drop the ones that fail, with the constraint each broke.
5. Call `report` once, with kind `research.idea_cards`: `cards`, each with `buyer`, `problem`, `offer`, `why_now`, at least one id in `evidence` and your `lens`, and `dropped`. Its schema is under "Your report".

Your work on an idea ends there. You can never move an idea you filed a card for (G-66).
