# Source documents

`chatgpt-architecture-2026-11-29.md` is the architecture plan the owner supplied on 29 November 2026. The spec in [`docs/spec/`](../spec/README.md) replaces it, and the [review](../spec/review/chatgpt-plan-review.md) lists what changed and why.

The file is kept as supplied, with one exception. Each model name is replaced by `[model]`, because committed files carry no model identifiers. The replacements keep every line in place, so the line numbers that the review evidence cites still match. The review evidence under `docs/spec/review/evidence/` has the same redaction, and its scripts that select a model read it from a `MODEL` variable.
