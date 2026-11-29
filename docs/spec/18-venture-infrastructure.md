# Venture infrastructure, tools and subscriptions

A venture needs more than an offer before it can sell. Most need:

- a source host and CI, plus runners to build on
- hosting for the product and its background workers, and a database
- a domain, DNS and certificates
- a sending domain for email, and a support mailbox
- products at the merchant processor, and monitoring
- the paid tools, data and licenses the work depends on

This document says how agents plan that stack, pay for it, set it up, keep it lean while the venture runs, and take it down when it closes.

Agents cannot create an account at a new vendor. Providers require a person, and the account's recovery must stay with the owner, as the [owner exceptions inbox](04-authority.md#the-owner-exceptions-inbox) says. Everything around that act is agent work: choosing the vendor and the plan, the price, the terms review, the exact sign-up steps, and all configuration afterwards. The owner's part is one sitting per venture launch, no longer than `provisioning.max_owner_minutes_per_launch`, 60 minutes at launch.

`spec/provisioning/plan.ts` is the reference checker for the plans below. `node spec/provisioning/check.ts` runs it on an example launch plan for the $49 a month digest in [research](10-research-and-ventures.md#example-a-49-a-month-data-digest). It checks that the example passes and that 17 broken copies are each refused for their own reason.

## Three ways to get something

| Path | Used for | How | Who approves |
|---|---|---|---|
| Inside an account the company already has | an Azure resource in the company subscription, a repository in the company's source host, a DNS record, a runner, a sending domain on the company email service | a change plan for a hosting resource, under [infrastructure changes](16-objectives-and-delivery.md#infrastructure-changes). A typed action for anything else. | the review board for change plans. The GM for actions within the venture. |
| A new plan, seat or add-on at a vendor the company already uses | more CI minutes, a paid tier, another license | a purchase request naming the vendor id, through [the purchase path](05-treasury.md#the-purchase-path). The [recurring cost rule](05-treasury.md#recurring-costs) reserves its term. | `routeApprover`, by amount |
| A vendor the company has never used | a new tool, a data provider, a registrar | an onboarding packet attached to an owner exception. The owner creates the account and attaches the card. `control` verifies the account at the provider and adds the vendor to the registry, as [untrusted input](07-security.md#untrusted-input) requires. Then the purchase follows the second path. | the owner, by creating the account |

An onboarding packet holds:

- the vendor and the plan, with a dated quote
- why no vendor the company already uses can do the job
- the monthly cost, and the commitment at the forecast horizon
- the cancellation path and any notice period
- Compliance's terms review as a decided case: the data classes, whether automated access is allowed, whether agents may use the license, and commercial use
- a draft connector manifest
- the sign-up steps in order, with deep links, ending in what `control` will verify

The CEO's weekly batch carries the packets, and a launch's packets reach the owner together.

## From bill of materials to a running stack

- **Model.** The quant analyst's model record includes the venture's bill of materials. That is every account, resource, tool, license and subscription the offer needs, each with its setup cost, monthly cost, minimum term, path and owner minutes. The model's fixed costs come from this list. A stack the offer cannot carry then fails in Simulate, not after launch.
- **Screen.** The agent-operability test gains a line: the stack has a path. Every item on the bill has one of the three paths above, and the owner minutes fit the cap.
- **Pitch.** The pitch sets `stack_budget_cents`: the share of the first tranche that covers set-up and the stack's commitments at the forecast horizon. It also states the owner minutes the launch needs.
- **Incubate.** The GM turns the bill into a provisioning plan (`prv_`), a list of steps with their dependencies. `control` refuses the plan unless every rule below holds. Then the steps run in dependency order, each through its own path. A failed step stops only the steps that need it.

The rules `control` checks, which `checkPlan` implements:

- The steps form no cycle, and each dependency names a real step.
- Each step has a known kind (change plan, purchase, owner exception or configure) and an accountable role. Its amounts are whole cents and whole months.
- Only an owner exception creates an account. Each owner exception carries a complete packet and its owner minutes. No other step takes owner minutes.
- No owner exception waits on another, so the owner can do them all in one sitting.
- Everything a step creates has a teardown. Every recurring charge has a cancellation path. Every license has a decided terms review.
- A change plan creates only hosting resources or domains.
- The owner minutes total no more than `provisioning.max_owner_minutes_per_launch`.
- The setup costs, plus each monthly charge over the longer of `forecast_horizon_months` and its minimum term, total no more than `stack_budget_cents`. An annual plan therefore commits all twelve months at once.

The example plan commits $110.58 at the horizon. Two owner exceptions take 25 minutes: the support mailbox and the data provider's account.

## The standard stack

| Need | Default | Path |
|---|---|---|
| Source host and code review | a repository in the company's source host organization: GitHub at launch, under O-18. GitLab works the same way through its own connector if the owner chooses it under O-18. | inside an account |
| CI | the source host's included minutes first. PR-12e records how many the plan includes. | inside an account |
| Build runners, when included minutes run out or a build needs company hosting | ephemeral self-hosted runners as Azure Container Apps event-driven jobs, one job per venture | change plan |
| Product hosting and background workers | Container Apps apps and jobs for the venture, scaled to zero | change plan |
| Database | a database for the venture on the company's Postgres server. A separate server needs its own change plan. | change plan |
| Domain | an App Service domain billed to the company subscription, where the subscription is eligible. Otherwise a registrar account the owner creates. | change plan, or a new vendor |
| DNS and certificates | an Azure DNS zone and managed certificates | change plan |
| Email sending | the company's email service, with an authenticated sending domain for the venture | inside an account |
| Support mailbox | a shared mailbox in the owner's tenant, under O-17 | owner exception |
| Payments | products and prices in the company's processor account, under O-3 | inside an account |
| Monitoring | synthetic checks and error logs, under [QA and tickets](16-objectives-and-delivery.md#qa-and-tickets) | inside an account |
| Paid tools, data and licenses | only what the bill lists | purchase, or a new vendor |

Each item starts on the free or lowest tier that does the job. An upgrade is a purchase whose reason names the limit the venture hit.

### Runners

Self-hosted runners run code from a repository on company hosting, so they are held tightly:

- **Private repositories only.** Microsoft's runner tutorial says self-hosted runners are recommended only for private repositories, because a public repository's workflows can run dangerous code on them. See [self-hosted runners in Container Apps jobs](https://learn.microsoft.com/azure/container-apps/tutorial-ci-cd-runners-jobs), read on 29 November 2026.
- **One run, one container.** Each execution runs one CI job and exits. Each venture has its own runner job, with no route to the control plane and no identity beyond pulling its image.
- **CI never deploys.** A runner holds no production secret. It builds and tests. A deploy is the `deploy.release` action, which the executor runs, as [releases](16-objectives-and-delivery.md#releases) says.
- **Only the executor starts or changes the job.** The runner's registration credential lives in the executor's vault scope for the business, and the executor rotates it. Microsoft warns that an identity that can start a job can reference the job's secrets by name, so no other identity gets start rights.
- **No Docker builds.** Container Apps jobs cannot run Docker inside a container, per the same tutorial, so a build that needs Docker uses the source host's own runners.
- **Cost.** A job costs only while it runs. Past the subscription's monthly free grant in [hosting cost](02-architecture.md#hosting-cost), East US list prices are $0.000024 per vCPU-second and $0.000003 per GiB-second, read from the Azure Retail Prices API on 29 November 2026. A 10-minute run on 1 vCPU and 2 GiB costs about $0.02.

### Domains

App Service domains are billed yearly to the Azure subscription. They are registered through GoDaddy and hosted on Azure DNS, and they support `com`, `net`, `org`, `biz`, `co.uk`, `org.uk`, `nl`, `in` and `co.in`. Microsoft says they are not available on free-trial or credit-based subscriptions, and that some subscriptions need billing history first. See [buy an App Service domain](https://learn.microsoft.com/azure/app-service/manage-custom-dns-buy-domain), read on 29 November 2026. PR-18 checks the company subscription's eligibility.

- The registrant is Agentic First LLC, at the virtual mailbox address under O-11, with a company mailbox as the contact. Privacy protection is on.
- Auto-renew stays on while the venture runs. At wind-down it is turned off only after the dispute window, so customers can still reach the venture's mail.
- An Azure DNS public zone costs $0.50 a month for each of the first 25 zones, plus a charge per query, per the Retail Prices API on 29 November 2026.

## Subscriptions and licenses

Every recurring charge and every license is a subscription (`sub_`). Each record holds:

- the vendor and plan, and the business, or the company with each venture's allocation share
- seats, unit price, billing period and minimum term
- the renewal date, the cancellation method and the notice period
- the accountable role and the data classes
- the terms case for a license
- the last-used date and the treasury reservation
- `on_no_decision`: what happens at the notice deadline if nobody decides, renew or cancel. The approver sets it at purchase, and only hosting, domains and mailboxes may use renew.

| From | Trigger | To |
|---|---|---|
| none | its purchase settles, or its account is verified | `active` |
| `active` | `provisioning.renewal_review_days` before the renewal | `renewal_due`, with a review task for the accountable role |
| `renewal_due` | the role decides to renew | `active`, with the next term reserved |
| `renewal_due` | the role decides to cancel, or the notice deadline passes and `on_no_decision` is cancel | `cancelled`, ending at the term's end |
| `renewal_due` | the notice deadline passes and `on_no_decision` is renew | `active`, with a follow-up to the role above |
| `active` | the role cancels it | `cancelled` |
| `cancelled` | the term ends | `ended` |

The rules:

- No recurring charge runs without a subscription record. A card charge that matches no active subscription goes to suspense, which blocks new reservations until the Controller resolves it. See [feed freshness](05-treasury.md#feed-freshness).
- An undecided renewal review is a follow-up, and it climbs the [accountability chain](14-operating-loop.md#accountability) like any other.
- A subscription unused for `provisioning.idle_days_before_cancel`, 30 at launch, opens a cancel task for its role. Usage comes from the vendor's API where it reports usage, and otherwise from the connector's calls.
- Compliance reviews each license's terms before its purchase. A per-person seat that several agents share breaks most terms of that kind. An agent may use a license only when its terms allow automated use or name the company as the licensee. Assets shipped in a product also need the right to redistribute.
- Venture code uses open-source dependencies under the licenses in `provisioning.open_source_allowed` only. CI checks every dependency's license. Any other license opens a compliance case before the pull request can merge.
- A tool that several ventures use is a company subscription. Its cost is allocated to the ventures by usage in the economic view, and it outlives any one venture.

## Teardown

When a venture moves to `winding_down`, the GM runs the plan's teardown in reverse dependency order:

1. Cancel each subscription. A notice period stays a treasury obligation until it ends.
2. Remove hosting resources through removal plans. A database is dropped only after the dispute window.
3. Archive the repository read-only, and revoke the runner's registration and every connector scope.
4. Turn off domain auto-renew after the dispute window.

Gate G-43 already refuses to close a venture with a live subscription or connector.

## Who does what

| Role | Part |
|---|---|
| GM | the venture's bill of materials and provisioning plan, approvals within its limits, and the teardown |
| Platform lead | the company-level stack: the source host organization's settings, runner images, shared monitoring, and the infrastructure steps of every plan, as change plans |
| Procurement | vendor choice, quotes, onboarding packets, the subscription register, and renewal and idle reviews |
| Controller | the commitments, suspense for unmatched charges, and the allocation of shared tools |
| Compliance | terms and license reviews, and open-source exceptions |
| Developer | the repository's CI configuration and dependencies, with the license check passing |
| Quant analyst | the bill of materials in the model record |
| Owner | the accounts in the onboarding packets, and nothing else |

## Policy

The `provisioning` section of `spec/policy/operating.launch.json`:

| Key | Launch value | Means |
|---|---|---|
| `max_owner_minutes_per_launch` | 60 | the longest owner sitting a launch may need |
| `renewal_review_days` | 14 | how far ahead of a renewal its review opens |
| `idle_days_before_cancel` | 30 | how long a subscription may go unused before a cancel task opens |
| `open_source_allowed` | MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Unlicense, CC0-1.0 | dependency licenses that need no compliance case |

The rules in this document are gates G-74 to G-78 in the [gate register](15-gates.md).
