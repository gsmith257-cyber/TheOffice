<h1 align="center">
  <img src="assets/logo.png" alt="" width="88" height="88"><br>
  TheOffice
</h1>

<p align="center">Run a portfolio of small businesses with AI agents. Code holds the rules, and you can stop it at any time.</p>

<p align="center">
  <a href="https://github.com/gsmith257-cyber/TheOffice/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/gsmith257-cyber/TheOffice/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/gsmith257-cyber/TheOffice/actions/workflows/nightly.yml"><img alt="Nightly rehearsal" src="https://github.com/gsmith257-cyber/TheOffice/actions/workflows/nightly.yml/badge.svg?branch=main&event=schedule"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-16352a"></a>
  <img alt="Node 22.18 or later" src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-5fa04e?logo=nodedotjs&logoColor=white">
  <a href="CONTRIBUTING.md"><img alt="Pull requests welcome" src="https://img.shields.io/badge/PRs-welcome-489a68"></a>
  <br>
  <a href="https://github.com/gsmith257-cyber/TheOffice/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/gsmith257-cyber/TheOffice"></a>
  <a href="https://github.com/gsmith257-cyber/TheOffice/forks"><img alt="Forks" src="https://img.shields.io/github/forks/gsmith257-cyber/TheOffice"></a>
  <a href="https://github.com/gsmith257-cyber/TheOffice/graphs/contributors"><img alt="Contributors" src="https://img.shields.io/github/contributors/gsmith257-cyber/TheOffice"></a>
  <a href="https://github.com/gsmith257-cyber/TheOffice/issues"><img alt="Open issues" src="https://img.shields.io/github/issues/gsmith257-cyber/TheOffice"></a>
  <a href="https://github.com/gsmith257-cyber/TheOffice/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/gsmith257-cyber/TheOffice"></a>
</p>

TheOffice is a control plane for small online businesses that AI agents run. You put in money and set the limits. The agents research ideas, launch the good ones, build and sell the product, answer customers, and close what doesn't work. Each agent has a job, a manager and a budget, as people in a company do.

The agents never hold your money or a key to your accounts at Stripe, the bank or your mail. They ask, and ordinary code decides.

<p align="center"><img src="assets/console-office.png" alt="The console's Office page: each business is a floor, each agent has a desk, and a timeline lists every open task" width="860"></p>

> [!IMPORTANT]
> TheOffice has never run a real business. Every provider in its tests is a fake, and its nightly rehearsal uses scripted agents. The [status page](docs/spec/13-status.md) says what works, what nobody has proven and what is missing. Nothing here is legal or financial advice.

## How it works

```mermaid
flowchart LR
  agents["<b>Agents</b><br/>Claude Code or Codex<br/>sessions, no business keys"]
  control["<b>Control</b><br/>rules, approvals,<br/>budget, books"]
  executor["<b>Executor</b><br/>the only process<br/>with business keys"]
  world["Stripe, email, bank,<br/>GitLab, Azure"]
  you(["You"])
  console["<b>Console</b>"]
  agents -- "asks" --> control
  control -- "decision" --> agents
  control -- "one signed permit<br/>for each action" --> executor
  executor --> world
  you --> console
  console -- "approve, set limits, stop" --> control
```

- **Money has hard limits.** An agent can commit only free cash: what is in the bank, less bills, taxes, refunds and a reserve. Larger amounts go up the chain to you.
- **Each action needs its own permit.** Control signs a permit for one exact action. The executor uses it once, and a crash or a retry never pays twice.
- **You can stop it.** One button stops a kind of action, a business, or everything, and the executor checks for a stop before each call to a provider.
- **The record can't be quietly changed.** Every event joins a chain of hashes, with copies in storage that nobody can overwrite.
- **Agents earn trust.** Every result of a new kind of task is checked. After enough good ones a reviewer looks at a sample, and one incident with money or data takes that back.
- **The rules are tested.** Money, audit and approval rules are small models that run. The checks break one rule at a time, and fail if no test notices.

## Try it

You need [Node.js](https://nodejs.org) 22.18 or later and [Docker](https://docs.docker.com/get-docker/). This starts the console with sample data. It needs no account and no key.

```sh
git clone https://github.com/gsmith257-cyber/TheOffice
cd TheOffice
corepack enable
pnpm install
docker compose up -d --wait db
pnpm demo
```

Open the address it prints, choose "Sign in with Microsoft" (it is a fake), and look around: approve a purchase, visit a venture's board, open a desk in the office.

<p align="center">
  <img src="assets/console-cash.png" alt="The Cash page: free cash after the reserve and commitments, budgets, and what each role may approve" width="49%">
  <img src="assets/console-approvals.png" alt="The Approvals page: purchases that wait for the owner, each with Approve and Reject" width="49%">
</p>

To watch a whole company work, run a [rehearsal](docs/runbooks/rehearsal.md): 21 virtual days of research, sales, support, failures and a clean shutdown, in about 13 minutes. To run a real one, follow the [first pilot runbook](docs/runbooks/first-pilot.md), and read [what your AI provider's terms allow](docs/spec/adr/0004-runtime-on-plan-usage.md) first. Agents sign in with a Claude or ChatGPT plan, or with an [API key](docs/spec/06-agents-and-models.md#api-key-accounts) and a monthly spending limit you set.

## What's in the repository

| Folder | What it holds |
|---|---|
| [`packages/core`](packages/core) | the rules, as pure functions: money, approvals, lifecycles, audit |
| [`packages/control`](packages/control) | the process that decides: authority, treasury, ledger, tasks, research, ventures, compliance |
| [`packages/executor`](packages/executor/README.md) | the process that acts, and the only one with keys to the bank, payments, mail and hosting |
| [`packages/connectors`](packages/connectors) | Stripe, SendGrid, Microsoft 365 mail, Mercury and GitLab, each with a fake |
| [`packages/runner`](packages/runner/README.md) | starts agent sessions, and sandboxes the ones that write code |
| [`packages/console`](packages/console/README.md) | the owner's web app |
| [`packages/brain`](packages/brain/README.md) | the agents' shared memory: Markdown files with search, in Python |
| [`packages/audit`](packages/audit/README.md) | anchors and checks the event chain |
| [`packages/db`](packages/db) | migrations and each process's database rights |
| [`roles`](roles/README.md), [`task-types`](task-types/README.md) | each agent's job, and the playbook and checks for each kind of task |
| [`spec`](spec) | the money, audit and planning rules as models that run |
| [`docs/spec`](docs/spec/README.md) | the specification: what the system must do, and why |
| [`docs/runbooks`](docs/runbooks) | how to run it for real |
| [`rehearsal`](rehearsal/README.md) | the nightly rehearsal of a whole company |
| [`research`](research/README.md) | twelve business ideas, with their evidence |
| [`infra`](infra), [`images`](images/README.md) | Azure templates and container images |
| [`tools`](tools) | the checks CI runs |

## Contributing

Contributions are welcome, from a typo to a connector. [CONTRIBUTING.md](CONTRIBUTING.md) gets you set up in a few minutes. `pnpm check` runs the quick checks, and you can run the full CI in your own fork before you open a pull request.

Good places to start: what is [not built yet](docs/spec/13-status.md#what-is-not-built), and trying a connector against a real sandbox account.

Found a security problem? Please [report it in private](SECURITY.md).

## License

[MIT](LICENSE). [Third-party notices](THIRD_PARTY_NOTICES.md) lists the exceptions.
