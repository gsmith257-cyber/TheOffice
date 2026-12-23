# Agents, models and inference budgets

This document covers how runtime agents run, which models they use, and how inference is paid for. Agents that write this repository's code are covered in [`AGENTS.md`](../../AGENTS.md).

## Runtime contract

An agent run is one task executed under one role identity, with the one role skill its task type names. The skills are in [`roles/`](../../roles/README.md), and every run also loads [`roles/COMMON.md`](../../roles/COMMON.md), the rules all roles share. `control` records every tool call before it answers, and the `runner` stores each run's whole transcript for 30 days. See [audit](17-audit-and-transcripts.md).

```ts
interface AgentRun {
	role: RoleId;
	skill: SkillId; // roles/<skill>/SKILL.md, named by the task type; the role must be in its runs_as
	task: TaskId;
	tier: ModelTier; // "frontier" | "strong" | "fast" | "small"
	route: ProviderRoute; // which plan account runs it
	budget: { maxCalls: number; maxInputTokens: number; maxOutputTokens: number; maxUsageBps: number }; // usage as a share of the route's weekly limit
	tools: ToolName[]; // drawn from the fixed set below
}
```

Runtime agents have these tools and no others:

| Tool | Does |
|---|---|
| `query` | Read one of `control`'s [views](#views), such as the ticket its task names, the venture, the commit it releases, the idea it works on, the treasury or the brain. A research task can also search and fetch public pages through the [web fetch](08-connectors.md#web-fetch) connector, with the `web` view. Fetched pages come back labeled `untrusted`. |
| `submit` | Create a typed internal record in `control`: a task, a ticket or [a move of one](16-objectives-and-delivery.md#qa-and-tickets), a compliance case, hold, objective, stage move, experiment registration, simulation run, legal hold on a transcript, library item, provisioning plan, change plan, staffing request, standing-authorization proposal, connector proposal, ledger correction, archived forecast or owner exception. `control` checks its schema and the role's delegation. |
| `decide` | Sign a decision of one of two kinds. A decision on an item `control` routed to this role: an approval of an action request's digest, a staffing request, an objective, a case's decision, referral or reopening, a hold release, a claim verification, a suspense item's owner, deadline or clearing, a release check's pass or fail, a readiness-plan review, a follow-up action, a pipeline stage or venture lifecycle transition, a library item's review, a subscription's renewal, the answer to a question another role asked, or a change-plan vote. Or an allocation inside the role's own delegated authority, which has no separate requester: a hire within the role's staffing allowance, a venture's first tranche ceiling, a director pool, a staffing allowance, `envelope.moved`, or an `infra` grant of an approved change plan. An approver who should not make the decision passes it up with `escalated`, as [escalation](04-authority.md#escalating-a-question) says, and a decision may cite the memory claims it rests on, which `control` checks are current (G-29). `control` reads the request's recorded challenge itself. It refuses a routed decision by the item's requester, and any decision outside the role's delegation. |
| `request_action` | Submit a typed `ActionRequest` to `control`, for an external effect. The `records` view lists each kind the role may ask for, with its fields. `control` adds the company, and the task's business when the draft names none, and a refused draft names each field that does not fit. The view gives the shape of a change plan, a provisioning plan and a pitch's packets the same way |
| `consult` | Ask another role or one of Compliance's specialties [a question](04-authority.md#escalating-a-question), or add one to an open compliance case. A new case is opened with `submit`. The owner answers no consult: a role tells the owner with a `submit` of an `owner.exception`, which waits on the [weekly batch](14-operating-loop.md#the-weekly-batch). |
| `propose_claim` | Propose a memory claim with its source |
| `propose_improvement` | File an item in the improvement backlog, with its evidence |
| `report` | Attach an artifact or a result to the task. A result ends the task, and `control` refuses one that does not fit the task type's output schema as `bad_report`, naming each problem, so the session corrects it while it still holds its work. A result `control` keeps as a record is filed in the same transaction, once per run, and only on the task's own idea: idea cards, a pattern card, an evidence pack, a model record, a simulation report and the capital memo. The kind `task.blocked` instead says what the task [waits on](14-operating-loop.md#what-a-task-waits-on) |
| `read_message` | Read the inbound customer message the task answers, and no other: its text redacted and labeled `untrusted`, and its sender as a customer id, never an address |

No tool executes an external effect. See [authority](04-authority.md) and [security](07-security.md).

### Views

A run reads records only through `query`, which answers one view of `control`'s: `task`, `records`, `ticket`, `launch_tests`, `suspense`, `views`, `venture`, `release`, `idea`, `pipeline`, `treasury`, `close`, `effect`, `manager`, `forecasts`, `objectives`, `subscription`, `vendors`, `library`, `claims`, `inbox`, `requests`, `staffing`, `connectors`, `standing`, `change_plan`, `hosting`, `case`, `transcript`, `web`, `launch_gate`, `task_types` and `reviewed`. The view `views` lists the ones the run's role reads, with what each holds and the fields a call may name. Each playbook names the views its steps read.

- A view answers from the run's own task and its role's scope. A venture's role reads its own venture, a director the ventures its staffing pool holds, a department's worker its task's venture, and the CEO, the Controller, Compliance, the Platform lead and the independent reviewer every venture of the entity. No view crosses an entity.
- A run of `reviewer.acceptance` reads each view as the role whose result it judges, so it checks the result against the records its author read. Its `reviewed` view adds the author's playbook, reports and requests, each message's text included. It asks the brain, and for a transcript, as itself.
- A role reads what became of its own requests in the `requests` view: the decision and its reason, why treasury reserved nothing for one that was approved (`treasury_refused`), and the owner's answer to one [done by hand](03-domain-model.md#what-the-owner-carries-out-by-hand).
- Whoever decides a message reads what it says. The `requests` view answers the text of each `mail.send` that waits on the role, beside the hash the approval covers, and the owner's Approvals page shows it with every field the request names.
- No view answers a customer's contact or a secret, and text an outsider wrote comes labeled `untrusted`.
- A search in the `library` view is logged under the run, and the record of what the search found cites the log's id (gate G-81).
- The `library` view with an `item`, a `version` and a `file` answers that file's text, or every file's for `*`, under the same rule on who reads the item. A run never needs a tag or a token: `control` keeps the text of a card, a template and a legal page, and the executor reads a design or code item's files at the commit its card pins ([what the library holds](19-company-library.md#what-the-library-holds)).

## Scheduling

Agents wake on events and on the cycles in the [operating loop](14-operating-loop.md#cycles). They do not run continuously. Each run starts from a computed briefing, not from raw history, and runs a registered task type.

Deterministic code does arithmetic, reconciliation, schema checks, routing and scheduling. A model call is for judgment and language only. Recurring work moves down the automation ladder in the operating loop until code does it.

## Model tiers

Role definitions name a tier, not a model. The model registry binds each tier to a concrete model per provider at deploy time. The registry stores the model id, the provider route, the published per-token prices with their check date, the context and latency limits, and the data-handling terms.

- A task type uses the least expensive tier that passes that task type's evaluation on held-out inputs, within its latency and data-handling limits.
- One retry on the next tier up is allowed when it fits the budget. The evaluation tracks whether retries raised acceptance enough to pay for themselves.
- A change of model, prompt, tool or playbook ships through the [evaluation stages](#evaluation-stages) below. Rules and models version and roll back independently.

### Evaluation stages

Gate G-36 in the [gate register](15-gates.md) lets a run start only under an evaluation key that passed. The key is a hash over everything the run loads: the task type's files, the role skill, `roles/COMMON.md`, the tool list and the model binding. A change to any of them makes a new key, which passes these stages in order:

| Stage | What runs | Who records it |
|---|---|---|
| `replay` | Each case of the task type's evaluation set that has a `replay`, as one real session. The case is the session's whole world: a tool server answers each call from it, so nothing reads or writes production. A result a reviewer or a person accepts also goes to a real review session. The operator runs it with [the replay command](../../evals/README.md#replay-a-task-type), and commits each passing result under `evaluations/`. | `control`, when it starts, for each key a committed result of the content it serves names |
| `shadow` | [Trials](#trials-on-live-tasks): real sessions of the changed version on the type's live tasks, with everything they do taken back. It passes once `loop.shadow.runs` trials, 3 at launch, had an accepted result. It fails once so many were rejected that `loop.shadow.max_runs`, 5, could no longer hold that many. A type no key of which ever passed a canary is not live yet, so its shadow passes on no cases. | `control`, once the trials decide it, or with the replay where no trial runs |
| `canary` | The key's first `loop.canary.runs` runs, 10 at launch, each on a real task and each reviewed whatever the type's rung. It passes when at least `loop.canary.min_accepted_bps` of them, 80% at launch, are accepted. | `control`, once the verdicts decide it |

- With no passing replay, the runner refuses a run as `no_evaluation`. While a stage waits for what its runs come to, the next run waits as `shadow_full` or `canary_full`. A failed stage stops the key as `shadow_failed` or `canary_failed`, until a file or the binding changes.
- A failed shadow or canary also alerts the Platform lead and the owner, since the type's work then waits ([watchdog](14-operating-loop.md#watchdog)).
- A session that ended by asking a question counts for nothing in a canary: its task runs again once the answer is in.
- `control` logs at start each task type with no passing replay, since the runner refuses them all.

### Trials on live tasks

A trial shows a changed version on the company's real work before anything it does counts.

- **What it is.** A trial takes a task that is due, and gets the same prompt, tools and records as any session. It is not told that it is a trial.
- **What `control` does.** `control` checks and answers each call as it would a real one, and then rolls it back. A later call finds what the trial's earlier calls did, under the same ids. No request, task, message, record or memory claim is left.
- **What stays.** The two audit rows of each call, marked `trial`, the record of any transcript it read, the public pages it had fetched, its own transcript, and what its result came to (`trial_result`).
- **How it is judged.** By the result's schema, the records as the trial would have left them, and the type's own check. What a reviewer or a person would decide waits for the canary. A session that asks a question and stops did its part. One that ends with no accepted result is rejected.
- **What it does to the task.** The task stays due, and a trial uses none of its runs. One task can serve every trial. A trial whose session failed says nothing of the version, and counts as a failed run of its task. While the trials run, the type's real work waits.
- **What it costs.** Each trial uses plan usage and its worker's allowance, like any session.
- **Which types run none.** Developer and designer types push to the venture's repository, which `control` cannot take back. Nothing uses a push before QA approves the commit and CI passes. `research.simulation_report` waits for simulation runs that a trial never leaves behind. Both get the shadow with the replay and go to their canary, where every run is reviewed.
- **Its limits.** A trial previews no release: `release.preview` is refused as `trial`. If `control` restarts during a trial, it forgets what the trial did so far, and that trial may be rejected.

## How runs are paid for

Runtime agents run through the Claude Code and Codex command-line tools. Each account a tool signs in to is one route, and an account is one of two kinds:

| Kind | Signs in with | Costs | Limit |
|---|---|---|---|
| Plan login | the folder where the owner signed the tool in to a Claude or ChatGPT plan | no cash beyond the subscription | the plan's own weekly limit and any shorter window |
| [API key](#api-key-accounts) | a file that holds the key | cash, by the token | the monthly cap the owner signs, $0 at launch |

The owner configures the accounts and their order, and may mix the two kinds. A plan's terms may not allow automated work. Read [your provider's terms](adr/0004-runtime-on-plan-usage.md#read-your-providers-terms-first) before you choose.

- A plan route's budget is its account's usage limits: the weekly limit and any shorter window. What the tool reports about the account, which `plan_account` holds, governs routing. Each run's own usage in the ledger is an estimate until the runner's [live runbook](../../packages/runner/README.md#live-runbook) confirms what each tool reports per run: Claude Code's headless documentation does not describe `rate_limit_event`.
- New work moves to the next account with room when the current account passes `plan_usage.switch_at_bps`, 80% of its weekly limit at launch. When every account has passed it, P2 and P3 work queues, and P0 and P1 work continues until `plan_usage.p0_p1_only_at_bps`, 95%. A limit-reached signal pauses the account until its reset. Work never pushes an account past its limit.
- `plan_usage.builder_reserve_bps`, 30% of each account's weekly limit at launch, is held back for builder sessions the owner starts.
- An account's week counts the larger of what its tool last reported, which includes the owner's builder sessions, plus the agent runs that report may not cover yet, and what the `runner`'s usage ledger holds for agent runs. A new run counts with its estimate, and two runs placed at once both count. Agent runs on an account stay within its limit minus the builder share, and work other than P0 also leaves `p0_reserved_bps` of it. Past the switch threshold, P0 and P1 work runs on the account with the most room. The [`runner`](../../packages/runner/README.md#one-run) implements this rule.
- Agents never create, share or sign in to accounts. The owner signs each tool in once on the `runner`, and the session tokens live in the `runner`'s vault scope.
- Each session runs with its built-in shell, file and web tools off and only the company's MCP server on, which exposes the agent tools above. Developer, designer and QA workers are the exception: they run with file and shell tools on the [sandbox host](16-objectives-and-delivery.md#the-sandbox), an app apart from the `runner`'s, in a folder that holds a clone of only their venture's repository, recorded by managed hooks as [audit](17-audit-and-transcripts.md#what-the-trail-records) describes, and with the third-party skills their role skill names, pinned in [`roles/third-party.json`](../../roles/third-party.json). A QA sandbox can also reach its venture's preview and live hosts, under the browser rules in [security](07-security.md#browser-automation). See [objectives and delivery](16-objectives-and-delivery.md#development).

### API-key accounts

An API key is for a company whose provider asks for one, or one that has more work than its plans hold. Its account names a `key_file` in place of a `home`, and the registry's `api_key_route.enabled` must be true, or the `runner` refuses to start.

- **Its limit is money.** A calendar week, Monday to Monday in UTC, may use 12/52 of the owner's monthly cap. That is the route's week, so the switch threshold, the use split, the staffing allowances and the P3 rule above work on it as they do on a plan. Nobody else uses the key, so no builder share is held back.
- **A run's ceiling.** The most a run may cost is its task type's token budget at its tier's output price. It starts only while the ceiling fits in what the month's cap has left, and counts as its ceiling until it ends. Claude Code gets `--max-budget-usd` at 80% of the ceiling, because it stops only after the response that passes the figure. Codex has no such option.
- **The smallest useful cap.** A run whose ceiling is more than a week's money up to the switch threshold never starts, and its task goes overdue. At the launch policy's 80% the cap must be at least 5.5 times the dearest run's ceiling.
- **A run's cost.** The larger of what the tool reports and its tokens at the registry's prices. A run that got an answer and reports nothing costs its ceiling, and one that got no answer costs nothing.
- **The money.** Treasury holds the month's cap, the books post what each business's runs cost, and the bank line that pays the provider is matched, as [paid inference](05-treasury.md#paid-inference) says.
- **The key.** The process that starts the tool reads the file at each session, so a new key works from the next session on. The key goes into that session's `ANTHROPIC_API_KEY` or `CODEX_API_KEY` and nowhere else, beside an empty config folder. Its text is taken out of the session's output before anyone stores it. A session with a shell can read its own key, as it can read a plan's login. Give the office a key from a workspace or project of its own, with a spend limit set at the provider.
- **When the provider turns a session away.** No credit left, or a key it refuses, rests the account for an hour, and the CEO and the owner get an [alert](14-operating-loop.md#watchdog). The alert ends when a session gets an answer again.
- **An account keeps its kind.** A key for an account that was a plan login is a new account with a new id, because the old one's runs counted another way.

## Inference budget

Each route's weekly usage, after the builder share, splits by use. The split is `inference_split_bps` in `spec/policy/operating.launch.json`, which the owner signs under O-14. `node spec/policy/check.ts` fails when this table and the file disagree:

| Use | Share of the route |
|---|---|
| GM daily reviews and customer cases | 35% |
| Workers | 25% |
| Research | 15% |
| CEO, independent challenge and evaluation | 15% |
| Controller and Compliance | 5% |
| Nightly rehearsal | 5% |

- The `runner` estimates each run's usage before dispatch from its task type's history, reserves it against the route, and reconciles it with the usage the tool reports.
- A runner round that fails, such as one whose run start a deadlock rolled back, ends only that round. The next poll starts a new round, which asks for the task again.
- Caps apply per task, per role per day, per business and per route.
- The priority classes and fan-out caps are in the [operating loop](14-operating-loop.md#scheduling-and-usage).

## Hiring workers

A worker is a role identity that a GM hires to run named task types. A department lead hires workers for its department the same way: the Research lead for the research team, the Controller for finance. Each hire names one skill from [`roles/`](../../roles/README.md), and every task type in the hire must name that skill. A hire on a plan route costs plan usage and no cash. One on an API-key route spends part of the monthly cap the owner signed. Each worker has a weekly usage allowance on one route. A worker runs only when it has a task, so hiring one starts no process.

A hire's role carries the title `worker`, except QA's, which carries `qa`. [Release checks](16-objectives-and-delivery.md#releases) and [ticket checks](16-objectives-and-delivery.md#qa-and-tickets) ask for that title, so no developer's role can pass a release or verify a fix. Everything else this spec gives a worker, it gives QA.

### Staffing allowances

Each route's weekly `Workers` share from the table above flows down in layers:

| Holder | Allowance | Set by |
|---|---|---|
| CEO staffing pool | the route's `Workers` share, minus what is assigned below it | the policy split |
| Director pool | a slice of the CEO pool, for the ventures that director supervises | the CEO, at the weekly capital review |
| Venture staffing allowance | a slice for one venture's workers | the CEO, or the director whose pool holds the venture, within that pool |
| Department staffing allowance | a slice for one department's workers: research, finance, compliance or platform | the CEO |
| Worker allowance | one worker's weekly usage | the venture's GM, or the department lead |

- An assigned allowance never exceeds the unassigned part of the layer above it. A venture's worker allowances never sum to more than the venture's staffing allowance.
- Only the CEO puts a venture in a director's pool, which makes that director its supervisor, and only the CEO moves it to another director's pool or back to the CEO pool. The venture brings its allowance to the pool it joins. A venture has one supervisor: on every route that a director's pool holds it, it is the same director's. So a move covers every route: the venture's allowance on each route where it holds one joins the new pool in one act, and each must fit there. On a route where a supervised venture holds no allowance yet, it is in its director's pool: its requests there go to that director, and an approval puts it in that pool. A director sets the allowances of the ventures in its own pool only.
- At launch no director exists, so the CEO assigns venture allowances directly.
- Allowances reset with the route's weekly limit. An allowance on an API-key route is a share of the cap the owner signed, so no staffing decision can spend more cash than that.
- A worker that needs a paid tool goes through a normal spend request in [treasury](05-treasury.md).

### Who decides a hire

| The request | Decider | Condition |
|---|---|---|
| hire, resize or retire a worker within the venture's unassigned staffing allowance | the GM | the venture's worker cap and the GM's tier cap hold. A resize that lowers a worker's allowance needs neither. |
| the same, within a department's unassigned staffing allowance | the department lead | `staffing.max_active_workers_per_department` and the tier cap hold |
| more staffing allowance for a venture, within the director's unassigned pool | the director whose pool holds the venture, and no other | none |
| more allowance than the director's pool holds, a request from a venture with no director, or more allowance for a department | the CEO | the decision must cite the Controller's input |
| more usage than the request's route holds this week: the holder's allowance would pass that route's `Workers` share | the owner | only as a policy change that raises the monthly cap on an [API key](#api-key-accounts). The Controller's input states its cash cost. |

A hire within the GM's own allowance is an allocation of authority the level above already granted. The GM decides it alone and the decision record names the GM, the same way the CEO sets a venture tranche in [treasury](05-treasury.md#ceilings). The GM lowers any of its workers' allowances, a frontier worker's too. Raising a worker above the GM's tier cap is not a resize: the GM retires it and files a request for a new hire. A request beyond that allowance goes up one level at a time, and a level that cannot cover it passes it on.

A request names one route. An approval raises the holder's allowance on it by what the request needs when it is approved: a hire needs its allowance less the holder's unassigned allowance at that moment, so room the manager freed since filing is not drawn again. A venture's comes from its director's pool, which the CEO pool tops up when the CEO approves and that pool is short. The title that decides moves the pools, so a request the director escalates is topped up when the CEO approves it, and the owner deciding a request escalated to it acts as the CEO would. A department's, and a venture's with no director, come from the CEO pool. `control` refuses to record an approval that the pools no longer hold, an approval of a venture's request filed before the CEO moved the venture to another pool, or a hire that now needs more than the request asked because its manager spent the room since filing, so the request stays open for a rejection. Whatever path decides a request, an agent's decide tool, the owner's approvals page or a direct call, the approval's moves and hire commit with the decision or not at all. The owner's approval answers the policy change and moves no allowance. Raising the cap on the Policy page makes every allowance on an API-key route worth more.

### The Controller's input

Every staffing request the CEO decides carries the Controller's input. The Controller answers the request as a consult within one business day, with:

- each route's usage this week and its forecast to the weekly reset
- each venture's and department's assigned and used staffing allowance
- the accepted results per unit of usage of the requesting venture's current workers
- the cash cost: zero on a plan route, and on an API-key route the monthly cap times the allowance asked for
- a recommendation

The input informs the decision. The CEO decides. `control` refuses to record a CEO staffing decision without the Controller's input attached, and so does a trigger on the `decision` table. The owner's policy change needs the input too, since the input states its cash cost, and is refused the same way. A late input leaves the request waiting, and the watchdog flags it.

### Limits and retirement

The limits are the `staffing` section of `spec/policy/operating.launch.json`.

| Limit | Launch default |
|---|---|
| active or paused workers per venture | 5 |
| active or paused workers per department | 8, so the research launch team of 6 fits |
| highest tier a GM may hire | strong. A frontier-tier worker needs the CEO. |
| automatic retirement | after 14 days with no task |

- A paused worker counts toward the worker limits as an active one does. It keeps its allowance and its place, so it resumes without a new decision and no resume can pass a limit. Only retirement frees them. A paused worker runs nothing: the `runner` queues its run as `worker_paused`, so its task waits as a spent allowance's does, until `control` makes it active again. A retired worker runs nothing ever: the `runner` refuses its run as `worker_retired` before any row.
- Each hire names its task types. A worker runs only those task types, and a task type that touches money or customer data still starts at L1 on the [automation ladder](14-operating-loop.md#the-automation-ladder). A hire's tier is the highest tier its task types name, so naming a lower one never passes the tier limit.
- When a worker's allowance is spent, its tasks wait. The GM can raise the allowance within the venture's staffing allowance. A worker runs only on its hire's route, and the `runner` counts what its runs used there in the route's week, as it counts the account's week. A run that would pass the allowance is queued as `allowance_spent`, neither refused nor failed, and writes nothing, so its task stays `open` with no run: the venture board shows it open and held by the worker, and a waiting task past its deadline reaches the GM's briefing as the watchdog's late-task alert. It starts at the first placement after the route's week resets or the GM raises the allowance.
- After 10 tasks, a worker whose acceptance rate is 10 points below its task types' average is flagged in its hiring manager's daily review: the GM's, or the department lead's. That manager retires it or narrows its task types.
- A retired worker's unspent allowance returns to the staffing allowance it came from: the venture's or the department's.
- The 14 days are elapsed time on `control`'s clock, 14 times 24 hours since the worker's last task was created or, with none, since its hire, and the worker has no open task. No time zone enters.

A staffing request (`stf_`) names the business or department, the requester, the skill, the task types, the tier, the allowance, the route, and the justification: the accepted results expected per month and the queued tasks the worker would take.

## Costs in the books

Report three numbers separately:

- cash paid by the entity, which includes runs on an API key
- plan usage by route
- economic profit after the allocated cost of the supplied subscriptions

An included call is never charged both as an API expense and as an allocated subscription cost.
