# Maintaining the repository

What a maintainer sets once on GitHub, and does often. The workflow files hold the rest, and `tools/lint-workflows.ts` (gate G-89) keeps them safe.

## Before the repository becomes public

- The whole history becomes public: every commit, branch, issue, pull request and workflow log. Scan them, delete the branches nobody needs, and decide whether that history may be read by anyone.
- Merge the workflows in `.github/workflows` first, so no older one runs on a stranger's pull request.
- The README hides its badges for CI, the nightly rehearsal, stars, forks, contributors, open issues and the last commit, because they work only on a public repository. Once it is public, delete the two comment lines around them in `README.md`.

## Settings

| Where in Settings | Set | Why |
|---|---|---|
| Actions, General, "Approval for running fork pull request workflows from contributors" | Require approval for all external contributors | Nobody outside the project starts a run before a maintainer has looked at the change. |
| Actions, General, "Workflow permissions" | Read repository contents and packages permissions, and turn off "Allow GitHub Actions to create and approve pull requests" | A workflow that names no permission then gets a read-only token. |
| Rules, Rulesets, the rule for `main` | Require a pull request and a code owner's review, and require these status checks: every job of `ci`, `G-02 spec and code` and `G-03 PR lint` | A red or skipped check cannot be merged. |
| Environments, `production` | Yourself as a required reviewer, and `main` as the only deployment branch | `deploy.yml` signs in to Azure only from this environment. |
| Advanced Security | Private vulnerability reporting, Dependabot alerts and security updates, secret scanning with push protection, and CodeQL's default setup | [SECURITY.md](../SECURITY.md) sends people to the first. |
| General, Social preview | `assets/social-preview.png` | It shows when somebody shares a link. |

Do not add the `images` jobs to the required checks: that workflow skips a pull request that changes only documentation, and a required check that never runs blocks the merge.

A fork's pull request gets a read-only token and no secret of this repository. It runs as its author. The run still counts as this repository's usage, which costs nothing on GitHub's standard runners while the repository is public. Never add `pull_request_target`, a larger runner or a self-hosted runner: G-89 refuses all three.

## Review a stranger's pull request

1. Read the diff before you approve the run. Look first at `.github/`, `tools/`, any `package.json`, `pnpm-lock.yaml` and `images/`.
2. Approve the run. When it is green, review the change against its page in `docs/spec/`.
3. Check that a new dependency is needed, is at an exact version, and has a license that allows the use.
4. Squash and merge. The title becomes the commit's subject.

A change under `task-types/`, `roles/` or `playbooks/` is a change to what an agent is told, so read it as code.

## The nightly rehearsal

`nightly.yml` runs on `main` each night, and opens or updates an issue labeled `rehearsal-red` when it fails. [The runbook](runbooks/rehearsal.md) says how to read one.

## Releases

There are none yet. `deploy.yml` deploys a commit of `main` that passed the night, by hand, to the operator's own Azure subscription.
