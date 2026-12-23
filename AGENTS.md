# Instructions for coding agents

TheOffice is the control plane for a portfolio of small businesses that AI agents run. This file is for a coding agent that changes the repository, whoever runs it. [`CONTRIBUTING.md`](CONTRIBUTING.md) is the guide for people, and its rules hold for agents too.

Read [`docs/spec/README.md`](docs/spec/README.md) before changing anything. The spec is the source of truth. When code and spec disagree, change one of them in the same pull request.

## Rules

- A change to a money rule updates `docs/spec/05-treasury.md`, `spec/treasury/model.ts` and the vectors in one pull request. Regenerate `vectors.json` with `--write`, never by hand, and explain each changed step in the pull request.
- A change to a spec rule updates every role skill in `roles/` that states it, in the same pull request. `grep -rl` the section's anchor in `roles/` to find them, and run `node spec/roles/lint.ts`.
- Never edit a migration that is on main. Add a new one with the next free number.
- No secrets, tokens or customer data in the repository, in tests or in logs. A coding agent never holds a production credential.
- No model identifiers in committed files. Roles name a tier, and the deploy-time registry binds tiers to models.
- Every dependency is at an exact version.
- Pull request title: `type(scope): subject`. The scope is optional. The description has a `## Why` and a `## Verification` section, and neither is empty.
- A pull request that changes a folder mapped in `tools/spec-map.json` without its spec document says why on a `Spec-unchanged: <reason>` line.
- Install the secret-scan pre-commit hook once per clone with `git config core.hooksPath tools/hooks`.

## Commands

| Command | Does |
|---|---|
| `pnpm check` | runs every check that needs no database, container or browser, about 30 seconds. `pnpm check links roles` runs only those whose command contains a word |
| `pnpm install --frozen-lockfile`, then `pnpm test` | installs the pinned dependencies, then type-checks every package and runs its unit tests |
| `pnpm test:db` | runs the database tests of every package against `DATABASE_URL`, one package at a time. `pnpm --filter @theoffice/<package> test:db` runs one |
| `pnpm demo` | starts the console with sample data on a throwaway database |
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
| `node tools/check-migrations.ts` | checks that every migration has its own number. `--pr` fails a pull request that changes a migration main already has |
| `node tools/lint-workflows.ts` | checks that no workflow gives a pull request a secret, a write permission or a script it can inject into |
| `node tools/spec-check.ts` | compares numbers quoted in the docs with their source files. `--pr` fails a change to a mapped folder without its spec document |
| `node tools/lint-pr.ts` | checks `PR_TITLE` and `PR_BODY` against the pull request rules above |
| `node tools/lint-model-ids.ts` | fails on a model identifier in any tracked file |
| `node tools/lint-deps.ts` | fails on a dependency that is not an exact version, or a `packageManager` without its hash, in any workspace `package.json` |
| `node tools/check-wired.ts` | fails on an operation that no production code calls, unless `tools/unwired.json` gives the reason, on a setting a deployed process reads that the first pilot runbook does not name, and on a secret the executor reads for itself that no runbook names |
| `tools/secret-scan.sh` | runs the pinned gitleaks over the tree. `--staged` is what the pre-commit hook runs |
| `tools/first-run-check.sh` | proves the first-run check from the session transcript and writes `tools/first-run.json`. `--lint` checks that the pin and the result name one commit |
| `gh api "repos/$GITHUB_REPOSITORY/actions/workflows/nightly.yml/runs?branch=main&event=schedule&exclude_pull_requests=true&per_page=50" \| node tools/pilot-gate.ts --decisions <record.json> --owner-key <owner.pem>` | checks whether the first live pilot may start: the latest seven scheduled nights on main green on their first attempt, O-1 to O-22 decided in the charter, and the owner's signed decision record in force. `--self-test` plants a defect in each check. `--before-record` replaces `--decisions` and `--owner-key` before the owner has signed a record: it skips only the record check and never prints `pass`. |
| `pnpm exec tsc -p tools` | type-checks every `tools/*.ts`; CI's Workspace tests job runs it |
| `node packages/runner/replay.ts --all --setup <file> --cli <claude>` | the operator's replay of every task type on real plan accounts, as [evaluations](evals/README.md#replay-a-task-type) says. It spends real plan usage, so a coding agent never runs it. |
| `node tools/check-replay.ts --pr` | G-36: fails each task type a PR changes with no committed passing replay result for its new content hash. It only warns until the repository variable `REPLAY_GATE` is `on` |
| `node images/images.ts --self-test`, `lint` and `list` | check every image definition and the office image's files: each OS package at its exact version, each pip install by hash, the runner's CLIs at exact locked versions, and oryx's telemetry key emptied on an oryx base |
| `node images/images.ts inspect <image>` and `starts <image>` | check a built image: no root, proxy or CA, the revision label, no model's files, and each main's own refusal. Needs Docker |
| `node images/images.ts list --kind runner\|brain` and `starts <image> --kind runner\|brain` | each image's files, and its mains' refusals |

Every check under `tools/` also takes `--self-test`, which plants defects and fails unless each one is caught.

## Microsoft and Azure documentation

`.mcp.json` (Claude Code) and `.cursor/mcp.json` (Cursor) add the official Microsoft Learn MCP server at `https://learn.microsoft.com/api/mcp`. Its `microsoft_docs_search` tool searches Microsoft and Azure documentation. Use it before you cite an Azure limit, price page or API behavior in the spec or in code. The server needs no key.

For Azure prices, query the Azure Retail Prices API at `https://prices.azure.com/api/retail/prices`. It needs no key either. Record each price with the date you read it.

## Design work uses impeccable

UI work in this repository, such as the console, the office view and the venture board, uses the [impeccable](https://github.com/pbakaus/impeccable) skill at the commit pinned in `roles/third-party.json`. Install it from that commit, with live mode and telemetry off, as [design work](docs/spec/16-objectives-and-delivery.md#design-work-uses-impeccable) describes. Venture design work at runtime uses the same pin.

## The maintainers' agents use pstack

This section is optional for contributors. pstack is a third-party plugin from the `cursor/plugins` repository that gives a coding agent a playbook for each kind of task. The maintainers' agents use it, and so do the runtime's [development sessions](docs/spec/16-objectives-and-delivery.md#development-work-runs-in-poteto-mode). `.claude/settings.json` offers it to anyone who opens this folder in Claude Code. You can decline it, and nothing in CI asks for it.

The tested version is pstack 0.15.49 at commit 4d5593ed7f5d978ab643800443aad3d8c131d289.

| Client | Install | Then |
|---|---|---|
| Claude Code | After you trust the folder, run `claude plugin install pstack@cursor-plugins --scope project` once per clone. Without the settings file, run `/plugin marketplace add cursor/plugins`, then `/plugin install pstack@cursor-plugins`. | `/pstack:setup-pstack` |
| Cursor | `/add-plugin pstack` | `/setup-pstack` |

- `.claude/settings.json` pins the marketplace to that commit with `sha`, which needs Claude Code 2.1.324 or later.
- `setup-pstack` asks for a reasoning budget and writes your model choices outside the repository. Never put its role lines in this file.
- Start a task with `/pstack:poteto-mode <task>` in Claude Code or `/poteto-mode <task>` in Cursor. The skill cannot start itself. Give it the intended outcome, the relevant files, the condition that proves the work, and a budget.
- In the pull request's `Verification` section, name the playbook on a `Playbook: <name>` line.
- `poteto-mode` asks for `/deslop` from the `cursor-team-kit` plugin, which the Claude Code marketplace does not list. Run `/simplify` on the diff instead.

### First-run check

Run this in a fresh session to prove that pstack works:

```text
/pstack:poteto-mode Read docs/spec/05-treasury.md. Right after a treasury review, the entity has $300 of cleared cash and a $40 bill outstanding. How much can it commit? Cite the rule and make no edits.
```

The check passes when all of these hold:

- The reply says $160, and cites the free-cash definition in `docs/spec/05-treasury.md`.
- The session transcript shows that the session read pstack's `playbooks/investigation.md`. Check the transcript, not the reply.
- `git status --porcelain` prints nothing afterwards.

Then run `tools/first-run-check.sh`. It checks the three conditions in the session transcript and writes `tools/first-run.json`. In headless mode, pass the plugin's install folder with `--add-dir`, or the session cannot read the plugin's own files. Run the check again before you move to another pstack version, and record the version here.
