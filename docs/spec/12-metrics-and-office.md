# Metrics and the live office

The owner and the agents read the same numbers. Every metric has one definition in the data dictionary, and the read-only API returns exactly what the console shows.

## Data dictionary entry

Each metric in `packages/core/metrics` declares:

| Field | Example for contribution |
|---|---|
| `name` | `venture.contribution` |
| `definition` | net revenue after refunds and discounts, minus attributable delivery, payment fees, support, acquisition and inference |
| `denominator` | none. It is a sum. Per-subscriber variants divide by active subscribers. |
| `window` | a sufficiently sampled window, as defined in [research](10-research-and-ventures.md) |
| `inclusion` | settled ledger postings with this business dimension |
| `source` | the ledger, never memory. A metric reads the ledger, the processor's events, or the operating loop's own records of runs, acceptances and events. |
| `freshness` | as of the last reconciliation. Shown with its age. |
| `owner` | the independent reviewer controls the definition. Dashboard authors read only. |
| `label` | Contribution, the display name the console shows |
| `unit` | cents. The console formats each value by its unit: a count, dollars, or a percentage of basis points. |
| `view` | venture, the view below that shows it. A venture board and its API read the venture view only. The loop view's metrics, such as `loop.rejected_results`, are read for one venture or for the whole company, and the [improvement backlog](14-operating-loop.md#improvement-loop) closes its items on them. The research view holds `research.ideas_advanced` and `research.hypotheses_settled`, which the Research lead's [objectives](16-objectives-and-delivery.md#objectives) name. |

## Views

| View | Metrics |
|---|---|
| Portfolio | cleared cash, reserve, free cash, shortfall, commitments, net operating cash flow, operating profit, runway under base and downside forecasts, capital by venture stage |
| Venture | net revenue, contribution, operating profit after overhead, refund rate, cohort retention, payback, remaining tranche, and staffing: active workers, staffing allowance used, accepted results per credit for each worker |
| Research | cash and time per validated or rejected hypothesis, forecast against outcome, independent paying customers, tests stopped at their loss cap, calibration once enough forecasts resolve |
| Agents and models | accepted results per unit of plan usage, by task type, audited quality and rework, time to an accepted result, error rate, handoffs per resolved case, sampled necessity of escalations |
| Loop | cycles on time, oldest task in each priority class, the share of runs at each automation level, owner-minutes per venture, open improvement items and the usage or minutes each closed item saved |
| Delivery | objectives on track, open tickets by severity and age, time to fix an S1, releases and rollbacks, synthetic check pass rate |
| Management | per manager: follow-ups received, acted on in time, escalated and repeated, and the hit rate of its objectives |
| Finance and compliance | unmatched money by amount and age, missing receipts, overdue close tasks, open holds, upcoming renewals, idle subscriptions and their cost, open owner exceptions, review deadlines |
| Audit | the chain head, the last segment and the last verification, open `effect.unexplained` items, transcripts held and purged, and every transcript read, with a search by business, role, action, digest or run. The owner opens a transcript from here. |
| Library | items by kind and status, the share of reusable work that reused an item, open update tasks by age, and withdrawn items still in use |
| Platform | inference, hosting and tool cost by task and business, reserved against billed, policy denials, retries, spend velocity against the cap |

Three cost numbers stay separate everywhere: cash paid by the entity, plan usage by route, and economic profit after the allocated cost of the supplied subscriptions.

Operating cash flow is compared with actual bank movements after excluding financing and transfers. Shared overhead and runway show at portfolio level even before any venture has revenue.

## Role metrics

Each role has a service metric it can influence, paired with a quality measure, and a random sample is audited.

| Role | Measured on |
|---|---|
| GM support work | verified resolution and repeat contacts |
| Platform builders | accepted releases and regressions |
| Procurement | realized total cost and vendor reliability |
| Controller and finance workers | close on time, and unmatched money by amount and age |
| Compliance | cases decided by their review date, and decisions later reopened because they were wrong |
| Independent reviewer | challenges that changed an outcome, and grades issued by their deadline |
| Research lead and team | ideas that passed their next stage, and the forecast error of funded pitches |
| Platform lead | hosting cost against approved plans, and uptime from the synthetic checks |
| Developers | tickets closed by their due time, and fixes reopened |
| Designers | design release checks with no P0 or P1 audit findings, and the share of design work that reused library items |
| QA | tickets verified by their due time, and S1 and S2 tickets first found in production |
| Marketing | qualified leads and orders per dollar of acquisition, and opt-outs and complaints per send |
| CEO and directors | incremental return and speed of intervention |

Escalating a real problem never counts against the role that escalated it.

## The venture board

Each venture has a board showing its objectives, tickets, tasks, releases, staffing, spend and holds. See [objectives and delivery](16-objectives-and-delivery.md#the-venture-board).

## The live office

The office is a projection of the `event` stream. It never writes back. The launch version is a server-rendered page of the owner's console, with a room map drawn as a section through the building: a floor for each venture over a ground floor of shared rooms. The page asks for new events every half second and redraws only what changed. A richer rendering can come later without changing the event contract.

- Each venture has a room. Research, executive review, compliance and finance have shared rooms.
- Each role with an open task has an avatar labeled with its role and task. The states `working`, `waiting`, `held`, `idle` and `offline` look different from each other.
- A handoff animates only when the event log records one.
- Selecting a desk shows the requested decision, the evidence links, the current spend, the remaining authority, the dependency and the next deadline. A long job shows its last heartbeat and that heartbeat's age.
- A chronological table and keyboard navigation give the same information as the map.
- The office shows working summaries, actions and evidence. It never shows model reasoning traces or credentials.

Owner controls in the office call `control`, through the same policy checks as every other request, and are audited: drill down, pause and resume with a reason, revoke a connector, open the vault page, change the policy by signature, and clear an owner exception. At launch the office links each desk to the console page that holds the control, which sends it to `control` like any other owner command. Revoking a connector and the vault page join when the console has them.
