#!/usr/bin/env bash
# Gate G-05: prove the AGENTS.md first-run check from a session transcript. See tools/first-run.ts for the modes.
#   tools/first-run-check.sh [TRANSCRIPT.jsonl] | --lint | --self-test
set -euo pipefail
exec node "$(dirname "$0")/first-run.ts" "$@"
