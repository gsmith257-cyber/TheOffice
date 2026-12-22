# Research in control

Build plan PR-15: the import of R-01 memos, idea stage moves, experiment registration with its forecast and loss cap,
and the capital review memo, from [research and ventures](../../../docs/spec/10-research-and-ventures.md). Build plan
PR-15c: the [research team](#the-research-team)'s records and the Simulate stage. Migrations `0026_research.sql` and
`0034_research_team.sql` hold the rows, and `0041_incubate.sql` the [pitch, the funding decision and the move into
Incubate](#funding-and-incubation).

| File | Holds |
|---|---|
| `power.ts` | the power function of each metric design (G-41): `paid_acquisition` ports `spec/research/power.ts` |
| `memo.ts` | the memo format: its required fields, the parser, and Screen's archive reason |
| `memos.ts` | `importMemos`: files each memo of `research/` that is not on file yet, for control's main, at its start and before each weekly research review. It answers those imported, those waiting for room in a stage, and those refused with their reasons |
| `research.ts` | on Postgres: `importMemo`, the stage table with `moveIdea`, and `registerExperiment` |
| `team.ts` | on Postgres: the team's records, simulation runs, the Simulate rule, the CEO's override and the reviewer's grade |
| `market-test.ts` | on Postgres: the item that asks the owner to approve a test, their answer, and what `control` counts of a test's orders and spend ([the market test](../../../docs/spec/10-research-and-ventures.md#the-market-test)). It imports nothing that imports it back |
| `capital.ts` | the ranking, `draftCapitalMemo` and `fileCapitalMemo` (G-18), and `capitalOption`, which reads a venture's option in its latest filed memo from the forecast archive for G-18's limits |
| `constraints.ts` | the research constraints (G-84): `researchConstraints` from the records, with G-18's owner-capital limits in force from `limitsInForce` under the owner's key, `render` and `researchSection` for a research run's briefing, `fundable` and `withinBudget` for Screen, Model and registration |
| `team-fixture.ts` | the team and its hires for database tests, and a helper that takes an idea through Simulate |
| `market-fixture.ts` | a venture with an approved market test, its purchases and its sales, for database tests |
| `mutations.ts` | plants one defect at a time and checks that the tests catch it |
| `incubate.ts` | on Postgres: the pitch, its challenge, the funding decision, the readiness reviews and `incubate` (G-40) |
| `terms.ts` | `termsAllow`: whether an onboarding packet's terms review allows it, for `incubate` and provisioning's `accept`. `VENDOR_TERMS`, the reason such a review's case has, and `TermsFacts`, what its decision says |

```sh
pnpm --filter @theoffice/control-research test       # tsc, the power port against the script, the memo format, R-01's memos, the ranking
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-research test:db
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/research/mutations.ts
```

Each function that applies a limit takes a `ResearchPolicy`. The caller passes `experiments` (`max_false_fail_bps`,
`max_false_pass_bps`), `loop.wip` (`screen`, `model`, `test`, `live_pilots`) and
`loop.owner_minutes_per_idea_per_month` from Config's operating policy,
[`spec/policy/operating.launch.json`](../../../spec/policy/operating.launch.json). Never pass
`policy_version.document`: it holds only treasury keys.

## The memo format

An R-01 memo is `research/<name>.md`. The prose is for people. The importer reads only the memo block: the fenced
block outside any other fence whose info string's first word is `research-memo`, as CommonMark tags it, such as
` ```research-memo ` or ` ~~~research-memo `. It holds one JSON object with the fields the [operating loop](../../../docs/spec/14-operating-loop.md#research-starts-before-the-platform)
lists. `fixtures/data-digest.md` is a complete example. Every field below is required, and a memo missing one is
refused with the field's path.

- **One block.** A file with two memo blocks is refused (`two_memo_blocks`), whatever their fences. A block inside
  another fence, such as an example inside ` ~~~ ` or a longer backtick fence, is not read. A fence is CommonMark's:
  three or more backticks or tildes indented at most three spaces, closed by a line of the same character at least
  as long, or else by the end of the file. So a memo block left open runs to the end of the file and is read, as
  CommonMark renders it.
- **No fence the importer cannot place.** The importer does not track list items, and a list item changes where
  CommonMark opens and ends a fence. So a file is refused (`ambiguous_fence`) when:
  - the memo block opens indented one to three spaces. It may sit in a list item's fence, where CommonMark renders
    it as plain code. A memo block opens at indent 0, where a line ends any list item.
  - a fence opens indented one to three spaces and a later non-blank line, before it closes, is indented less. A list
    item that holds the fence ends at that line, and the fence with it. A blank line holds only spaces and tabs.
  - the first word of a fence's info string holds a `\` or an `&`. CommonMark decodes escapes and character
    references there, so ` ```research&#45;memo ` is a memo block too.
  - the file starts with a byte order mark and then a fence. cmark, which GitHub uses, drops the mark, and
    commonmark.js keeps it as text, so only one of them opens the fence. Otherwise the importer drops the mark.
- **No raw HTML.** HTML can hide part of the memo when it renders, and the hidden part would still be imported. So a
  file is refused (`raw_html`) when any line outside the memo block meets one of CommonMark's HTML block start
  conditions, types 1 to 7, comments included: a line indented at most three spaces that opens with `<!--`, `<?`,
  `<!` and a letter, `<![CDATA[`, `<script`, `<pre`, `<style` or `<textarea`, a block tag such as `<div`, or a
  complete tag alone on its line. That holds whatever the paragraph around it, and inside example fences too, since
  a fence in a list item ends with the item: a memo cannot show HTML even in an example. Inline HTML after text and
  autolinks such as `<https://...>` are fine.
- **At most 256 kB, and a block of at most 64 kB.** A file over 256 kB is refused before it is read, so no memo holds
  control's event loop, and a longer block before it is parsed. Both are `memo_too_large`, and both count bytes.
- **LF, CRLF or CR.** Each ends a line, as in CommonMark. The memo's digest is of the file as given.
- **Stored as given.** Postgres's jsonb refuses a NUL and a lone surrogate, so a text field below is at most 2,000
  characters with neither (`invalid_field`). The block nests at most 32 levels, the memo object being the first, and
  any other string or key in it with either is refused too (`not_json`). So is a number past a double's range, such
  as `1e400`, which JSON reads as Infinity and jsonb would store as null.

| Field | Holds |
|---|---|
| `memo` | the format version, `1` |
| `buyer`, `substitute`, `purchase_trigger`, `channel`, `delivery` | text |
| `launch_constraints.passes`, `launch_constraints.notes` | the [charter](../../../docs/spec/01-charter.md) check: true or false, and why |
| `operability.<line>` | `{"answer": "yes" or "no", "evidence": "..."}` for each line of the [agent-operability test](../../../docs/spec/10-research-and-ventures.md#the-agent-operability-test): `recurring_operations`, `no_person`, `partners_api`, `stack_path`, `obligations_priced`, `compliance_path` |
| `owner_minutes_per_month` | the estimated owner touches, in minutes |
| `model.good_cac_cents`, `model.bad_cac_cents` | the metric's good and bad values from the model stage. Other model numbers may sit beside them. |
| `test.hypothesis`, `test.refund_policy` | text |
| `test.metric` | a metric with a power function: `paid_acquisition` |
| `test.spend_ceiling_cents`, `test.pass_at_least`, `test.window_days` | the spend ceiling, the pass rule's paid orders, the window |
| `test.false_fail`, `test.false_pass` | the rates as `node spec/research/power.ts` prints them, such as `9.7%` |

The importer refuses a test past the largest design, more than 10,000 sales needed or expected
(`design_out_of_range`). It computes both rates again and refuses a memo whose typed rates differ (`rate_mismatch`).
A memo with a "no" on any operability line, or a failed launch-constraint check, is filed archived with that reason.
Any other memo files an idea in Screen, within Screen's work-in-progress limit. `importMemo` takes the file's path and
its text. A path that is not text, longer than 200 characters, or not one file directly in `research/` is refused
before it is matched (`invalid_field`, on `source`), and text that is not a string is refused (`markdown`). A memo is keyed by its path: importing the same file
again changes nothing and returns the same records, and a changed file at an imported path is refused
(`memo_changed`), since its forecast is archived.

### The template and R-01's check

[`research/README.md`](../../../research/README.md) holds the blank template, with every field `null`, inside a
` ~~~markdown ` fence. So `parseMemo` finds no memo block in that README, and an unfilled template is refused as
`missing_field`. `memos.unit.test.ts` is R-01's check. It runs every other `research/*.md` file through `SOURCE`, the
path pattern of `importMemo`, and `parseMemo`. It fails on any refusal and on a test with either rate above the
`experiments` limits, which the import does not check. It also fills the template with the data digest's values and
parses the result.

## Rules and where each is enforced

| Rule | Enforced by |
|---|---|
| The error rates come from code (G-41) | `registerExperiment` computes both from the test of the idea's latest model record. A registration that names a rate is refused (`rate_supplied`), as is a metric with no power function. It computes them before it takes the chain heads, so no other write waits on the sum, and refuses the registration (`memo_changed`) if the idea's facts differ once it holds the idea. |
| The registration is the model record's test | `registerExperiment` takes the hypothesis, metric, pass rule, spend ceiling, window and refund policy from the test of the idea's latest model record, which Simulate evaluated. A registration may leave them out, and one that gives any of them with another value is refused (`test_changed`). |
| A design needs and expects at most 10,000 sales | `parseRegistration` refuses a pass rule above 10,000 sales, and `fileModelRecord` a test whose spend ceiling expects more than 10,000 at its good acquisition cost, both as `design_out_of_range`. The model record's schema caps its pass rule at 10,000. `parseMemo` refuses either in a memo. The sum takes one step per sale needed, and `node spec/research/power.ts --check` checks it against exact sums up to this size. |
| A rate above `experiments.max_false_fail_bps` or `max_false_pass_bps` is refused | `registerExperiment`, with the limits from the operating policy it is given. `importMemo` does not check them, so R-01's `memos.unit.test.ts` holds each memo in `research/` to the launch policy's limits |
| Every registered experiment has its forecast (G-41) | `registerExperiment` inserts both in one transaction, and a deferred constraint trigger refuses the commit otherwise |
| The loss cap is a treasury ceiling (G-12) | `registerExperiment` sets it through the treasury's `within` in the same transaction |
| An idea's experiment runs under its entity's one research business | `registerExperiment` finds or opens it, and the database allows one per entity and keeps its state at `incubating`. See [the research business](#the-research-business). |
| Nothing edits an archived forecast | the database: no role holds UPDATE or DELETE on `forecast`, and a trigger refuses both even for the owner. control has no edit path: a different registration under a registered id is refused (`already_registered`), an id the treasury already holds for an experiment with no registration is refused (`experiment_id_taken`), and so is a changed memo. |
| Stage moves and work-in-progress limits (G-40) | `moveIdea` and `registerExperiment`: The stage table `MOVES` in `research.ts` names each move's sources, its stage limit and its guard. A memo idea leaves Screen with the owner's minutes within `loop.owner_minutes_per_idea_per_month` or the CEO's override, and a card idea as [the research team](#the-research-team) says. Test is entered only by registering an experiment: `moveIdea` refuses a move to Test, or to a stage the table does not name (`invalid_field`). An archive needs a reason (`reason_required`), and a null reason is none. A reason that is blank, not text, longer than 2,000 characters, or holds a NUL or a lone surrogate is refused (`invalid_field`), as memo text is. A reason, and the import's archive reason, is kept to its first 500 characters, counted by code point so that a cut never splits a surrogate pair. Screen and Model hold at most their `loop.wip` limit of ideas. Test holds at most `loop.wip.test` experiments registered for ideas in Test, checked on every registration. An experiment counts until its idea leaves Test. An idea leaves Test for Pitch once the owner approved its latest test (`test_not_approved`), and for Model once they declined it (`test_not_declined`). It leaves Pitch for Model after a retest (`no_retest`). |
| The forecast archive is the Controller's | control archives each forecast on the Controller's behalf in the transaction that files it: a memo's at import, an experiment's at registration, each option's when the CEO files the capital memo. Each row names the role that made it. Grading uses a subject's earliest forecast. |
| The capital memo's order and holding cash (G-18) | `fileCapitalMemo` drafts the memo again inside its own transaction, after it takes the chain heads, and refuses a ranking without holding cash, one out of the computed order, compared subject by subject and in length, and one that cites any treasury review but the latest |

## The research business

An experiment's row and its loss-cap ceiling each need a business, and so does a compliance case, and an idea has none
until Incubate creates the venture's. So an experiment registered for an idea, and the compliance case of each pattern
card, sit under the entity's research business: one `business` row per entity, with `research` set.

- **Found or created.** `registerExperiment` and `filePatternCard` look it up by entity. At the entity's first
  registration or pattern card, control opens it in the same transaction, named `Research`, and appends
  `research.business_opened`. A unique index allows one per entity.
- **Who creates it.** Only `control`, inside a registration or a pattern card's filing. No role names a business in
  a registration or creates the research business: a registration with a `business` field is refused (`unknown_field`).
- **Not a venture.** A check keeps its state at `incubating`, and no lifecycle moves it. The capital memo leaves it out
  of the ventures, the live-pilot count and the options.
- **No treasury rule changes.** The research and pilot envelopes still pay for tests, and each experiment's loss cap is
  its own `experiment_loss` ceiling on this business, set through the treasury's `within` like any other ceiling.

## The research team

Build plan PR-15c. Each specialty files one record, whose shape is its task type's output schema in
[`task-types/research/`](../../../task-types/research/): `team.ts` reads each schema and validates against it, so the
schema is the one source, and adds the rules a schema cannot state. Filing needs an active research worker whose hire
names the task type ([hiring workers](../../../docs/spec/06-agents-and-models.md#hiring-workers)).

| Rule | Enforced by |
|---|---|
| Duplicates merge | `fileIdeaCard` and `filePatternCard` key a card by its buyer and problem after NFKC normalization and lower-casing, with each run of characters other than letters and digits read as one space. A card with the key of an idea that is not archived merges into it (`idea.card_merged`). Any other card files a new idea in Source. The database allows one live idea per entity and key. |
| A pattern card states what it does not copy (G-64) | the output schema requires all seven items as text that is not blank, and a database check refuses a card without them |
| Compliance reviews each pattern card (G-64) | `filePatternCard` opens the card's compliance case with the compliance module's `openCase`, on the [research business](#the-research-business), with reason `pattern_card`. No reviewed case playbook decides one yet, so Compliance refers it and the owner records the human decision. Every forward move out of Screen or a later stage, and every registration, needs each of the idea's pattern cards in a decided case on that business whose latest decision is not `block`, since a card can merge into an idea at any live stage. A reopened case counts again only once it is decided. A move past a decision of `allow_with_conditions` records the conditions in its `idea.moved` event. Code does not check that they are met. |
| Screen's exit for a card idea (G-40) | the latest evidence pack, by its filing event, in no excluded category, passing the launch constraints, with every operability line `yes` with evidence. Then the owner's minutes within policy, or the CEO's override filed while the idea is in Screen (`overrideOwnerMinutes`). |
| Model records never change | each new record names the one it replaces in `replaces`, and the database keeps each idea's records one chain. The latest is the one nothing replaces. |
| A run is reproducible (G-65) | `submitSimulation` gives a base run a fresh seed and the policy's run count and CPU cap. A model record has one base run: another is refused while one is submitted or succeeded (`base_run_exists`), and a unique index holds it, so a marginal result is not drawn again on new seeds until it passes. A failed base run may be retried. A rerun copies its run's variant, seed, run count, CPU cap and holdbacks, and a sensitivity run moves one assumption on a base run's seed. `fileSimulationReport` needs the base run and a rerun of it to have succeeded with the same code version, inputs and result. |
| The Simulate rule (G-66) | `simulateRule` computes the expected loss, rounded up to the cent, against the loss cap of the model record's test, which is its spend ceiling, and the chance of reaching the test's pass rule, rounded down to the basis point, against `research_team.simulation.min_signal_chance_bps`. The runner takes the signal from that pass rule, and the record states neither number twice. So the simulation spends at most the test's spend ceiling within the test's window: `fileModelRecord` refuses a record whose months times its monthly spend exceed the spend ceiling, or whose months of 30 days exceed the window, as `design_out_of_range`. Simulating less is allowed, since it only lowers the chance of reaching the signal. `fileSimulationReport` stores the test's error rates beside the rule. A database check holds a report's `passes` to its stored numbers. Registration refuses a failed report (`simulate_rule_failed`), and the Research lead sends the idea back to Model for a new record or archives it. |
| Nobody advances their own idea (G-66) | `move` refuses any forward move by anyone who filed a card for the idea, merged cards included (`own_idea`), and `registerExperiment` refuses the registration. Archiving and sending back are not forward moves. Only a creative or a pattern analyst hired for the task type files an idea card: the Research lead, the one role that moves ideas, is refused (`not_permitted`), so no idea of the launch's one lead is stuck. |
| The reviewer's grade (G-40, L164) | `gradeExperiment`, by the independent reviewer, once, with their notes. The orders and the spend come from `resultsOf`, never from the caller, and `passed` is the registered pass rule applied to them. It is refused before the venture bought the test's advertising (`test_not_run`), before the window ended (`window_open`) and before the processor's sales were read past its end (`sales_not_read`). A trigger keeps the grade final. |
| A launch within what the company can fund (G-84) | `withinBudget`, from Screen's exit (a card idea's latest evidence pack's first test plus stack; a memo idea's test spend ceiling, a lower bound), from Model's exit into Simulate (the latest model record's test spend ceiling plus its stack) and from `registerExperiment` (the registered spend ceiling, against that model record's override), against `fundable`: the research and pilot envelopes less the open room on tranche ceilings of ventures not closed and on loss caps of the tests of ideas in Test and Pitch. Above it is `over_budget` unless the CEO's `overrideBudget`, given in Screen, Model or Simulate, covers the cost together with the loss caps the idea's experiments in Test already hold, each at its limit or at what it has spent if more, so spending or lowering a cap frees nothing: it names the record the cost came from, which `costRecord` says is current, and only the latest override for that record counts. A model record over the figure is still filed, so the CEO can argue against it. |

Memo ideas pass Simulate too: `registerExperiment` takes the test, with its good and bad acquisition costs, from the
idea's latest model record, so a memo idea goes from Model through Simulate like a card idea. The memo's own model numbers stay in
its archived forecast.

## The capital memo

`draftCapitalMemo` reads the latest `treasury.reviewed` event and its age, the treasury's state through its read-only
snapshot (cleared cash, the reserve, committed cash, free cash, the limit basis and the envelopes), each venture's
contribution to date from the ledger's postings to accounts 4000 to 5400, and the incubating ventures. It reads
all of them in one read-only `repeatable read` transaction, so they agree with each other, and writes nothing.

The options are an array of at most 100, and the CEO's ranking an array of at most one subject more than the options:
anything else is refused (`invalid_option`) before the filing takes the chain heads. Each option names its subject once, and a second option for the same subject is refused
(`invalid_option`). An option holds only its fields: an unknown key at any level is refused (`invalid_option`, naming
its path), and control rebuilds each option from the fields it checked, so the memo holds nothing else. A subject is
an idea in Pitch or an `operating` venture, since expansion is a tranche release on an `operating` venture
([venture lifecycle](../../../docs/spec/03-domain-model.md#venture-lifecycle)). An unknown subject is refused
(`unknown_subject`), an idea in any other stage (`not_in_pitch`), and a venture in any other state (`not_current`), in
the draft and again in the filing.
It ranks the options by expected incremental cash per dollar committed: the probability-weighted low, base and high
cases over the commitment, compared as exact integers. Holding cash commits nothing and expects nothing, so an option
ranks above it only when it expects to add cash, and a tie goes to holding cash. Options that tie with each other rank
by subject. Then, keeping the order, it marks an
option whose commitment, added to the unmarked options above it, exceeds free cash (`exceeds_free_cash`), and a new
venture past `loop.wip.live_pilots` (`live_pilot_limit`). `fileCapitalMemo` appends the computed memo as `capital.memo`
and archives each option's cases as a forecast.

## Funding and incubation

`incubate.ts` takes an idea from Pitch into Incubate, as
[funding and incubation](../../../docs/spec/10-research-and-ventures.md#funding-and-incubation) says. The Research lead
files the pitch (`filePitch`): the venture's name, `stack_budget_cents`, the offer's kind, the providers its bill of
materials names as `partners`, the launch's other `owner_minutes`, each new vendor's onboarding packet as `packets`, and a
physical pitch's readiness plan with its six parts. The independent reviewer
challenges it (`challengePitch`), Compliance and the Controller review a physical pitch's plan (`reviewReadiness`), the
CEO decides it (`decideFunding`) and moves it (`incubate`). `filePitch`, `challengePitch` and `decideFunding` parse raw
input and refuse an unknown field (`unknown_field`); `reviewReadiness` and `incubate` take typed arguments. Each refuses
an idea not in Pitch (`wrong_stage`), and works on the idea's latest pitch, so a new pitch needs its own challenge, reviews and
decision. Every row is inserted once, and no role may update or delete one.

| Rule | Enforced by |
|---|---|
| The CEO decides, citing the memo (G-40) | `decideFunding`: only the CEO (`not_permitted`), on a pitch (`no_pitch`), against the entity's latest `capital.memo` (`stale_memo`), which must hold an option for the idea (`not_in_memo`). The option's commitment is the tranche, and the decision names the option's `capital` forecast, so every decision has its forecast without archiving another |
| The stack fits the model | `filePitch` refuses a `stack_budget_cents` above the stack the idea's latest model record states (`stack_over_model`, naming `stack_budget_cents`), and an idea whose latest model record states no launch cost, or that has none (`no_launch_cost`, naming the record or the idea). [Provisioning](../provisioning/README.md) then holds the venture's plan to the latest pitch's figure (`over_pitch_stack_budget`) |
| The stack fits the tranche | `decideFunding` refuses a fund whose pitch's `stack_budget_cents` exceeds the tranche (`stack_over_tranche`) |
| A material fund has its challenge (G-28) | `fundingIsMaterial` in core: a tranche above `challenge.funding_share_of_limit_basis_bps` of the limit basis from the last treasury review. `decideFunding` then refuses without a named challenger whose challenge is on this pitch (`challenge_missing`, which also covers a challenger of another title, who cannot have filed one), and a challenge by the pitch's filer (`challenger_is_proposer`) or by the CEO (`challenger_is_approver`), from core's `challengeRefusal`. `challengePitch` refuses evidence delivered after the conclusion, the proposer's route where two exist, and a second challenge by the same reviewer. The database refuses a material decision with no challenger, one whose challenger filed no challenge on its pitch, and a material one that is not a fund |
| A decline archives the idea | `decideFunding` archives it with the reason, in the same transaction. Fund, defer and retest leave it in Pitch |
| Into Incubate only when funded | `incubate` refuses with no decision on the latest pitch (`no_funding_decision`), and when the latest is not a fund (`not_funded`, naming it) |
| One live pilot | `incubate` counts incubating ventures that are not research ventures against `loop.wip.live_pilots` (`stage_full`) |
| Physical goods need both reviews (G-59) | `incubate` refuses unless the latest review by each of Compliance and the Controller approved the plan (`readiness_unapproved`, naming the title). `reviewReadiness` refuses a pitch that is not physical (`not_physical`) |
| The recovery inventory | `incubate` refuses a pitch with no partner (`no_recovery_inventory`). Its caller passes `manifestOf`, which returns the manifest a partner's connector ships, or nothing for a vendor the company has never used. A partner with a connector needs a manifest that passes the core schema for it (`partner_manifest_invalid`) with `owner_recoverable_verified_at` (`partner_unrecoverable`), dated no later than the move (`recovery_after_move`). Each partner becomes a `recovery_inventory` row |
| A new vendor's onboarding packet (option (a)) | The pitch's `packets` hold, by partner, the owner exception step of a provisioning plan (PR-12g's `ProvisioningStep`, parsed by `parsePlan` at filing). `incubate` refuses a partner with no connector and no owner exception packet (`partner_no_packet`), a packet missing a part of 18's that PR-12g's check does not cover (`incomplete_packet`, naming `<partner>.plan`, `quoted_on`, `why_new`, `manifest` or `verify`), any problem PR-12g's `check` finds in the packets, such as `incomplete_packet`, `owner_minutes_over_cap` (the cap less the pitch's `owner_minutes`) or `over_stack_budget` (against `stack_budget_cents`, at the treasury's forecast horizon), a terms case that is not a decided case of the entity whose latest decision is not `block`, lists its `data_classes` as names that are not blank (an empty list when the vendor receives none), and allows `automated_access`, `agent_use` and `commercial_use`, spec 18's four facts (`termsAllow` in `terms.ts`; `packet_terms_not_allowed`), a draft manifest that fails the core schema or names another provider (`partner_manifest_invalid`), and one that claims a recovery date (`draft_claims_recovery`). The partner's row is pending, with a null `verified_at`, and the venture's `launched` move waits for it ([ventures](../ventures/README.md#guards-and-their-records)). Every owner exception of the venture's provisioning plan that names the vendor or the draft manifest's provider must be equal, apart from its id and needs, to a pitched step it matches, or [provisioning](../provisioning/README.md)'s `accept` refuses it (`pitch_packet_mismatch`), and the plan carries each pitched step once (`pitched_step_repeated`). `accept` also refuses a venture plan's owner exception whose terms case fails this terms check, `termsAllow` (`packet_terms_not_allowed`). Open: the per-account directory ([security](../../../docs/spec/07-security.md)) |
| The tranche ceiling | `incubate` refuses a tranche above the pilot envelope (`tranche_over_pilot`), the CEO's limit for a tranche, and sets the tranche as the venture's `tranche` ceiling through the treasury's `within` |
| One creation path | `incubate` opens the venture with `openVenture` in [ventures](../ventures/README.md), through the lifecycle's funded row, refusing under a hold. The database refuses a business `control` inserts without that transition and an idea in Incubate that names it, and an idea in Incubate or Scale that names no business |
