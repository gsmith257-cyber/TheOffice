# Builder instructions for TheOffice

TheOffice is the control plane for an agent-run portfolio of small businesses. Read [`docs/spec/README.md`](docs/spec/README.md) before changing anything. The spec is the source of truth. When code and spec disagree, change one of them in the same pull request.

## Set up pstack once per builder environment

pstack is a third-party plugin from the `cursor/plugins` repository. Builders use pstack 0.15.49 at commit 4d5593ed7f5d978ab643800443aad3d8c131d289. On 30 November 2026 a fresh Claude Code 2.1.332 cloud session with that install passed the first-run check below. [`tools/first-run.json`](tools/first-run.json) holds the result, and `tools/first-run-check.sh` reproduces it from the session transcript.

| Client | Install | Then |
|---|---|---|
| Claude Code | `.claude/settings.json` declares the marketplace and enables the plugin for this project. After you trust the folder, run `claude plugin install pstack@cursor-plugins --scope project` once per clone. Without the settings file, run `/plugin marketplace add cursor/plugins`, then `/plugin install pstack@cursor-plugins`. | `/pstack:setup-pstack` |
| Cursor | `/add-plugin pstack` | `/setup-pstack` |

Notes:

- In a cloud session, the TheOffice cloud environment's setup script installs pstack at that commit before each session starts. Each cloud session runs `/pstack:setup-pstack` first, because the model rule it writes lives in the container's home folder and a new container starts without it.
- `.claude/settings.json` pins the marketplace to the commit above with `sha`. The Claude Code docs say the field needs Claude Code 2.1.324 or later. Claude Code 2.1.332 loaded this file without an error on 30 November 2026. That cloud session added the marketplace from the setup script, not from this file, so the pin itself has not been exercised yet. If your client rejects the field, report it and remove the pin.
- Claude Code leaves auto-update off for third-party marketplaces, so an install stays on the version it got. Test an upgrade with the first-run check below and a representative build before you move to it. Record the new version here.
- `setup-pstack` asks for a reasoning budget and writes your model choices outside the repository. Never put its role lines in this file.

## Microsoft and Azure documentation

`.mcp.json` (Claude Code) and `.cursor/mcp.json` (Cursor) add the official Microsoft Learn MCP server at `https://learn.microsoft.com/api/mcp`. Its `microsoft_docs_search` tool searches Microsoft and Azure documentation. Use it before you cite an Azure limit, price page or API behavior in the spec or in code. The server needs no key. A cloud session can reach it only when its network allows `learn.microsoft.com`. The TheOffice cloud environment allows it.

For Azure prices, query the Azure Retail Prices API at `https://prices.azure.com/api/retail/prices`. It needs no key either. Record each price with the date you read it.

## Start every substantive task with poteto-mode

`poteto-mode` cannot start itself. Its skill file sets `disable-model-invocation: true`, so this file cannot load it for you. Type it as the first token of the task:

- Claude Code: `/pstack:poteto-mode <task>`
- Cursor: `/poteto-mode <task>`

A coordinator that sends work to a builder puts the same prefix at the start of every task it sends.

Give the task four things:

1. the intended outcome
2. the relevant files or evidence
3. the verification condition
4. the budget: a pstack reasoning level, plus a turn or usage cap that you enforce yourself. pstack has no cost cap. In headless Claude Code, `--max-turns` sets one.

Record the playbook pstack chose and the verification result in the pull request's `Verification` section.

Runtime development agents work the same way: the runner opens every development session with `/pstack:poteto-mode`, as [development work](docs/spec/16-objectives-and-delivery.md#development-work-runs-in-poteto-mode) says.

## Design work uses impeccable

UI work in this repository, such as the console, the office view and the venture board, uses the [impeccable](https://github.com/pbakaus/impeccable) skill at the commit pinned in `roles/third-party.json`. Install it from that commit, with live mode and telemetry off, as [design work](docs/spec/16-objectives-and-delivery.md#design-work-uses-impeccable) describes. Venture design work at runtime uses the same pin.

`poteto-mode` asks for `/deslop` from the `cursor-team-kit` plugin before each commit. The Claude Code marketplace does not list that plugin. In Claude Code, write `Skipped in Claude Code: /deslop. cursor-team-kit is not in the marketplace.` in the PR, and run `/simplify` on the diff instead.

## First-run check

Run this in a fresh builder session to prove the environment works:

```text
/pstack:poteto-mode Read docs/spec/05-treasury.md. Right after a treasury review, the entity has $300 of cleared cash and a $40 bill outstanding. How much can it commit? Cite the rule and make no edits.
```

The check passes when all of these hold:

- The reply says $160, and cites the free-cash definition in `docs/spec/05-treasury.md`.
- The session transcript shows that the session read pstack's `playbooks/investigation.md`. Check the transcript, not the reply.
- `git status --porcelain` prints nothing afterwards.

Then run `tools/first-run-check.sh`. It checks the three conditions in the session transcript and writes `tools/first-run.json`.

In headless mode, pass the plugin's install folder with `--add-dir`, or the session cannot read the plugin's own files. Attach the pstack version and the result to the pull request that sets up the environment.

## Commands

| Command | Does |
|---|---|
| `pnpm install --frozen-lockfile`, then `pnpm test` | installs the pinned workspace dependencies, then runs `tsc` and `node --test` in every package under `packages/` |
| `node spec/treasury/vectors.ts` | checks the treasury reference model against every golden scenario |
| `node spec/treasury/vectors.ts --write` | regenerates `spec/treasury/vectors.json` after an intended rule change |
| `node spec/treasury/mutations.ts` | breaks one rule at a time in a temporary copy and checks that the vectors fail |
| `spec/treasury/tla/check.sh` | model-checks the reservation protocol with TLC. Needs Java. |
| `node spec/research/power.ts --example` | prints the experiment error-rate table |
| `node spec/policy/check.ts` | checks the operating policy, and that the spec's credit-split table matches it |
| `node spec/loop/check.ts` | checks the accountability chain's cases |
| `node spec/research/simulate.ts --check` | checks the pilot simulation against exact answers |
| `node spec/roles/lint.ts` | checks every runtime role skill in `roles/` against `roles/README.md` |
| `node spec/audit/check.ts` | checks the audit chain model against tampering cases, golden hashes and the transcript retention rule |
| `node spec/audit/mutations.ts` | breaks one audit rule at a time in a temporary copy and checks that the audit check fails |
| `node spec/library/check.ts` | checks the company library rules: item checks, reuse before create, and update tasks |
| `node spec/provisioning/check.ts` | checks the provisioning plan rules on the example launch plan, the internal GitLab plan, and 31 broken copies |
| `node <folder>/mutations.ts --check` | for any mutation suite: checks that each plant's target text appears exactly once in its file, and not in a database function that a later migration replaces. It runs no test and needs no database |
| `node packages/control/loop/setup.ts open "<legal name>"` | opens the company in a new database: its entity, roles and treasury. It prints what the owner has still to sign. `sign` and `record` do the rest, as the [pilot guide](docs/runbooks/first-pilot.md#2-choose-and-create-the-database) shows |
| `node packages/control/loop/restore-brain.ts [bundle]` | restores the agents' memory from its nightly bundle into a new folder, as [a restore](docs/runbooks/rehearsal.md) needs |
| `node packages/control/loop/stop.ts [entity \| portfolio \| business <name> [<kind>] \| resume <hold>]` | the owner stop without the console, as the [owner stop runbook](docs/runbooks/owner-stop.md) says. With no argument it lists what is stopped and changes nothing |
| `node tools/check-links.ts` | checks every relative link and anchor in the tracked Markdown files |
| `node tools/plan.ts` | checks `docs/spec/plan.json` against the build plan table and `.github/CODEOWNERS`. `--write` regenerates CODEOWNERS, and `--pr` checks a pull request's scope |
| `node tools/spec-check.ts` | compares numbers quoted in the docs with their source files. `--pr` fails a change to a mapped folder without its spec document |
| `node tools/lint-pr.ts` | checks `PR_TITLE` and `PR_BODY` against the pull request rules below |
| `node tools/lint-model-ids.ts` | fails on a model identifier in any tracked file |
| `node tools/lint-deps.ts` | fails on a dependency that is not an exact version, or a `packageManager` without its hash, in any workspace `package.json` |
| `node tools/check-wired.ts` | fails on an operation that no production code calls, unless `tools/unwired.json` gives the reason, on a setting a deployed process reads that the first pilot runbook does not name, and on a secret the executor reads for itself that no runbook names |
| `tools/secret-scan.sh` | runs the pinned gitleaks over the tree. `--staged` is what the pre-commit hook runs |
| `tools/first-run-check.sh` | proves the first-run check from the session transcript and writes `tools/first-run.json`. `--lint` checks that the pin and the result name one commit |
| `gh api "repos/$GITHUB_REPOSITORY/actions/workflows/nightly.yml/runs?branch=main&event=schedule&exclude_pull_requests=true&per_page=50" \| node tools/pilot-gate.ts --decisions <record.json> --owner-key <owner.pem>` | checks PR-18's start: the latest seven scheduled nights on main green on their first attempt, O-1 to O-22 decided in the charter, and the owner's signed decision record in force. `--self-test` plants a defect in each check. `--before-record` replaces `--decisions` and `--owner-key` before the owner has signed a record: it skips only the record check and never prints `pass`. |
| `pnpm exec tsc -p tools` | type-checks every `tools/*.ts`; CI's Workspace tests job runs it |
| `node packages/runner/replay.ts --all --setup <file> --cli <claude>` | the operator's replay of every task type on real plan accounts, as [evaluations](evals/README.md#replay-a-task-type) says. A builder never runs it. |
| `node tools/check-replay.ts --pr` | G-36: fails each task type a PR changes with no committed passing replay result for its new content hash, only when REPLAY_GATE is on |
| `node images/images.ts --self-test`, `lint` and `list` | check every image definition and the office image's files: each OS package at its exact version, each pip install by hash, the runner's CLIs at exact locked versions, and oryx's telemetry key emptied on an oryx base |
| `node images/images.ts inspect <image>` and `starts <image>` | check a built image: no root, proxy or CA, the revision label, no model's files, and each main's own refusal. Needs Docker |
| `node images/images.ts list --kind runner\|brain` and `starts <image> --kind runner\|brain` | each image's files, and its mains' refusals |

Every command under `tools/` also takes `--self-test`, which plants defects and fails unless each one is caught. CI runs all of them, as `.github/workflows/ci.yml` shows.

## Rules

- A change to a money rule updates `docs/spec/05-treasury.md`, `spec/treasury/model.ts` and the vectors in one pull request. Regenerate `vectors.json` with `--write`, never by hand, and explain each changed step in the PR.
- A change to a spec rule updates every role skill in `roles/` that states it, in the same pull request. `grep -rl` the section's anchor in `roles/` to find them, and run `node spec/roles/lint.ts`.
- No secrets, tokens or customer data in the repository, in tests or in logs.
- No model identifiers in committed files. Roles name a tier, and the deploy-time registry binds tiers to models.
- Builder agents never hold production credentials.
- Pull request title: `type(scope): subject`. Body headings, in this order, with empty ones dropped: `Why`, `What changed`, `Scope`, `Tradeoffs`, `Blast Radius`, `Verification`.
- The body names its build plan entry on a `Plan: PR-nn` line, and the PR touches only that entry's folders. Name several entries with commas when a change spans them.
- A PR that changes a code folder mapped in `tools/spec-map.json` without its spec document says why on a `Spec-unchanged: <reason>` line.
- `Verification` holds a `Playbook: <name>` line with the pstack playbook and a `Result:` line.
- Install the secret-scan pre-commit hook once per clone with `git config core.hooksPath tools/hooks`.
