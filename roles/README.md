# Runtime role skills

A role skill is the instructions an agent loads when it works in one job. It says what the job is for, what the agent receives, what it must produce, how to work, which rules apply, when to escalate, and what it must never do.

These skills are for the company's runtime agents, not for the builders of this repository. They live in `roles/`, outside `.claude/skills/`, so builder sessions in this repository never load them. This folder is the `roles/` folder that [build plan](../docs/spec/13-build-plan.md) PR-12 and gate G-36 name.

## Skills and identities

A skill is not an identity. An identity is a role in [authority](../docs/spec/04-authority.md#roles-at-launch): it holds delegations, and `control` checks its permissions. A skill is how that identity does one job.

- Several skills can run under one identity. At launch the Compliance identity covers four specialties, so `compliance`, `us-law`, `export-sanctions` and `international` all run as `compliance`.
- Every hired worker runs as its own `worker` identity. Its skill comes from its hire. A QA hire's role carries the title `qa`, which release checks and ticket checks ask for ([hiring workers](../docs/spec/06-agents-and-models.md#hiring-workers)).
- Methods that agents learn while they work go to the brain's `roles/<role>/` directory, as claims. See [the brain](../docs/spec/09-memory.md#scopes). A skill changes only through a pull request and an evaluation.

## How the runner loads a skill

- Every task type names one skill. Each hire names one skill, and the hire's task types must name that skill.
- The `runner` starts each agent session in a fresh working directory and copies in [`COMMON.md`](COMMON.md), the task type's skill, and the third-party skills that skill names in `uses`, and nothing else: to `.claude/skills/<skill>/SKILL.md` for Claude Code, and into the session's instructions file for Codex. `COMMON.md` holds the tools, the rules every role follows, and what a skill means by "tell", "escalate", "file" and "decide".
- A session that runs in [the sandbox](../docs/spec/16-objectives-and-delivery.md#the-sandbox) also gets [`SANDBOX.md`](SANDBOX.md) in its instructions: its repository, how to open a pull request, the library command and what it can reach.
- The runner refuses a run whose identity is not in the skill's `runs_as` list.
- A third-party skill comes only from [`third-party.json`](third-party.json), at its pinned commit, baked into the runner's image. Its license must be in `provisioning.open_source_allowed`, and the manifest's `used_by` must match every skill's `uses`. A third-party skill packaged as a plugin, such as pstack, is loaded whole with Claude Code's `--plugin-dir`, so its playbooks and its `/pstack:` commands work. A plain skill, such as impeccable, is copied as its whole folder. A skill that needs a slash command to start, such as poteto-mode, is started by the runner, which opens the session with that command.
- The skill's content hash is part of the evaluation key, so a changed skill runs only after its evaluation passes. That is gate G-36 in the [gate register](../docs/spec/15-gates.md).
- A committed replay result, `evaluations/<task type>/<content sha256>.json`, holds the SHA-256 of the task type's `SKILL.md`, of `COMMON.md` and, for a sandboxed type, of `SANDBOX.md` as they were when the replay ran, in its `roles` field. Its format is in [task types](../task-types/README.md#replay-results). A pull request that changes a skill's `SKILL.md`, `COMMON.md` or `SANDBOX.md` needs a new passing result for every task type that names the skill, every task type for `COMMON.md`, or every sandboxed one for `SANDBOX.md`. `node tools/check-replay.ts --pr` checks that in CI, and fails the PR only once the operator sets the repository variable `REPLAY_GATE` to `on`.
- `node spec/roles/lint.ts` checks every skill against the shape below, and checks that the tool list in `COMMON.md` matches the runtime contract. CI runs it. The loading rules above are gate G-67.

## Required shape

Frontmatter:

```yaml
---
name: <the skill id, the same as the folder name>
description: <one or two sentences that say when an agent uses this skill>
runs_as: <the identities from the table below, comma-separated>
reports_to: <the identity this job answers to, or owner>
tier: <small, fast, strong or frontier>
uses: <optional: third-party skills from third-party.json, comma-separated>
---
```

Body headings, in this order:

1. `## Purpose`: what the job is for, and what it is measured on.
2. `## You receive`: the briefing parts and other inputs.
3. `## You produce`: each output, with its record type and the fields it must hold.
4. `## How to work`: a numbered procedure.
5. `## Decision rules`: the rules the job applies. Each bullet links to the spec section or policy file it comes from.
6. `## Escalate when`: the conditions, and to whom.
7. `## Never`: the hard limits.
8. `## Before you submit`: a checklist the agent runs before it reports.

Rules for every skill:

- Link to the spec with relative links. From `roles/<skill>/SKILL.md` the spec is at `../../docs/spec/` and the policy files are at `../../spec/policy/`.
- Use the spec's names for records, states, action kinds, events, policy keys and gates. The lint rejects a dotted name in backticks that is neither a policy key nor in the spec.
- Do not repeat `COMMON.md`. A skill adds only what its job needs.
- Name model tiers, never models.
- The agent's tools are the MCP tools in [agents and models](../docs/spec/06-agents-and-models.md#runtime-contract): `query`, `request_action` for external effects, `submit` for internal records, `decide` for decisions routed to the role, `consult` for questions, `propose_claim`, `propose_improvement`, `report` and `read_message` for the inbound customer message the task answers. Developer, designer and QA workers also have file and shell tools inside their venture's sandbox. A skill never tells an agent to act any other way.
- Restate a number from the policy files only with its policy key, so a reader can check it.
- Keep each skill to 130 lines or fewer, in plain, direct sentences.

## Skills

| Skill | Group | Runs as | Reports to | Tier |
|---|---|---|---|---|
| `ceo` | leadership | `ceo` | owner | frontier |
| `director` | leadership | `director` | `ceo` | strong |
| `gm` | leadership | `gm` | `director` | strong |
| `controller` | finance | `controller` | `ceo` | strong |
| `accounting-clerk` | finance | `worker` | `controller` | small |
| `procurement` | finance | `worker` | `gm` | fast |
| `compliance` | legal | `compliance` | `ceo` | strong |
| `us-law` | legal | `compliance` | `ceo` | strong |
| `export-sanctions` | legal | `compliance` | `ceo` | strong |
| `international` | legal | `compliance` | `ceo` | strong |
| `research-lead` | research | `research-lead` | `ceo` | strong |
| `creative` | research | `worker` | `research-lead` | strong |
| `market-researcher` | research | `worker` | `research-lead` | fast |
| `pattern-analyst` | research | `worker` | `research-lead` | strong |
| `quant-analyst` | research | `worker` | `research-lead` | strong |
| `simulation-analyst` | research | `worker` | `research-lead` | small |
| `independent-reviewer` | oversight | `independent-reviewer` | owner | frontier |
| `platform-lead` | platform | `platform-lead` | `ceo` | strong |
| `review-board` | platform | `platform-lead`, `controller`, `independent-reviewer` | `ceo` | strong |
| `developer` | delivery | `worker` | `gm` | strong |
| `designer` | delivery | `worker` | `gm` | strong |
| `qa` | delivery | `worker` | `gm` | fast |
| `support` | operations | `worker`, `gm` | `gm` | fast |
| `marketing` | operations | `worker` | `gm` | strong |

Notes:

- The director identity is inactive at launch. A GM answers to the CEO until a director exists, as [authority](../docs/spec/04-authority.md#roles-at-launch) says.
- The independent reviewer answers to the owner, so its grades never depend on the roles it grades.
- `review-board` is the checklist each of the three board members uses on a change plan. The member's own skill covers the rest of its job.
- A tier here is the job's default. A task type may run a lower tier that passes its evaluation, as [model tiers](../docs/spec/06-agents-and-models.md#model-tiers) says.
