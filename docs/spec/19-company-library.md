# Company library

The company builds things once. When one venture makes something another could use, the library keeps it, so the next venture starts from it instead of from nothing. That covers legal documents, brands, designs, code, infrastructure plans, vendor onboarding packets and verified support answers. This document says:

- what the library holds
- how agents find and reuse it
- how a change reaches every venture that uses an item
- what is kept when a venture closes

`spec/library/library.ts` is the reference model for these rules. `node spec/library/check.ts` checks them on fixtures: valid items, 10 broken items, 12 reuse decisions and the update tasks a new or withdrawn version opens.

## What the library holds

| Kind | Examples | Reviewed by | Stored as |
|---|---|---|---|
| `legal` | terms of service, privacy notice, refund policy, AI disclosure text, the commercial email footer, automatic-renewal terms, shipping policy, service terms | the independent reviewer, with counsel's confirmation before launch-gate use. Compliance writes legal items, so it never approves them. | a template with named variables |
| `brand` | the company brand, and one kit per venture: name, logo files, colors, type, voice, and its trademark case | the venture's GM. The CEO for the company brand. | a card, with its text files kept in `control`'s database. A binary file, such as a logo, belongs in a `design` item's project, which the card names |
| `design` | design systems with their `DESIGN.md`, page templates, components | a designer other than the author: an active worker whose skill is `designer` | a tag of a project in the internal GitLab's `library` group |
| `code` | starter projects, modules, CI templates | the Platform lead, or the independent reviewer when the Platform lead wrote it | a tag of a project in the `library` group |
| `infra` | change plan templates for a runner job, an app, a database, DNS, and the company GitLab | the Controller or the independent reviewer, the review board members other than the Platform lead | a JSON template: an Azure Resource Manager template, stored with its version in `control`'s database and never changed. Its one file is the template, pinned by the SHA-256 of its canonical JSON, and its variables are the template's parameters. An infra item whose template defines a Container Apps app is refused `app_untagged` unless each such app carries the `office-business` tag set to the template's `business` parameter, `[parameters('business')]`, so that deploy and cost reporting find every app of the venture. One whose template defines a Container Apps job breaks no rule of [the runners](18-venture-infrastructure.md#runners), or it is refused `runner_job_unsafe`. The [standard stack's templates](18-venture-infrastructure.md#the-shipped-templates) ship with the product, and `control` files them. A change plan's resource names the version, that SHA-256 and a value for each parameter. `control` reads the template again when it applies the change, and hands it to the executor only while the version is approved or deprecated. The executor deploys it only when it hashes to the plan's SHA-256, with exactly the plan's values ([infrastructure changes](16-objectives-and-delivery.md#infrastructure-changes)). |
| `vendor` | onboarding packets and evaluations of vendors the company has used | the Controller. Procurement writes vendor items. | a card, with its text files kept in `control`'s database |
| `support` | verified answers and message templates | the GM of the venture that wrote it. A version says whether it states a policy, and one that does is approved by Compliance first, then by the GM. | a card, with its text files kept in `control`'s database |

Idea cards, pattern cards and model records already live in the brain's research directories. The library links to them and does not copy them.

The library never holds customer data or secrets. It holds a third-party asset, such as a licensed font, only with its license and a decided terms case, and the license's scope says whether other ventures may use it.

## Item cards

The library is the `library/` directory of the [brain](09-memory.md#layout), one directory per item: `library/<kind>/<slug>/`. An item scoped to one business, such as a live venture's unpublished brand kit, sits in `ventures/biz_<id>/library/<kind>/<slug>/` instead, so only that business and its supervisors can read it. Each holds an `ITEM.md` whose frontmatter has:

- the id (`lib_`), kind, title and version, numbered as semver
- the status: `draft`, `approved`, `deprecated` or `withdrawn`
- the owner role and the scope: the company, or one business
- the license, `company-owned`, an SPDX id, or a third-party license with its decided terms case, and the license's scope
- provenance: the task that made it and the items it came from
- the variables of a template, and what it fits: offer kinds, jurisdictions and business shapes
- approvals: the reviewer, the case id, and counsel's confirmation for a legal item
- each file with its path and SHA-256, or a GitLab project and tag. A path is relative, with no empty, `.` or `..` segment and no backslash, `%` or NUL, the only path the executor reads for a sandbox. The library refuses any other as `file_path`.

`control` keeps the text of each `brand`, `vendor` and `support` file with its version, in `library_version`, and works out its SHA-256 itself, so a role with no shell can submit an item and a reviewer reads exactly what it approves. Migration 0075 refuses a text that is not the one the file's SHA-256 pins, and no process may change a text after submission. The brain's publisher writes items the way it writes claims: the author never approves its own item, and the redactor in gate G-25 scans every item for customer data and secrets.

- Every frontmatter value is written as JSON, which YAML reads as the same value, so no value can add a key. A title or license with a control character is refused.
- `control` scans every field the card shows, provenance included, before it stores a version.
- A card the brain refuses comes back to the caller as `card_refused` with the brain's reason. The row stands, and rewriting the cards repairs it, so a row and its card never disagree without anyone hearing of it.

| From | Trigger | To |
|---|---|---|
| none | submitted with `submit` | `draft` |
| `draft` | a reviewer of its kind, never its author, approves it. A legal item also needs counsel's confirmation. A draft older than the item's newest approved version is never approved. A `design` or `code` version's approval also [files its publish](#design-and-code), in the same transaction. | `approved` |
| `draft` | the reviewer who would approve it turns it down, with the reason. Its author submits a new version or lets it go. | `withdrawn` |
| `approved` | a newer version is approved | `deprecated` |
| `approved`, `deprecated` | it is found wrong: a law changed, a license fails, or it misstates a fact | `withdrawn` |

## Reuse before you create

- Every task type whose output is a kind the library holds is marked `reusable_kind`. Its result must carry a library search record: the query, the items considered, and one decision. The agent files it as a `library.search` report, before its result.
- A record whose query holds no letter or decimal digit searched for nothing, and is no record.
- The decision is one of three: reuse an approved item at a named version; adapt an approved or deprecated version into a new version; or create something new, with the reason no item fits.
- `control` refuses the result without the record. It also refuses the result when the decision names an item the search did not consider, a draft, a withdrawn version, or, for a plain reuse, a deprecated one. That is `acceptResult` in the model.
- `control` logs every library search it serves: the caller, its business, its run, the query and the hits in order. The record cites that log, and `control` and the database refuse it unless the search is of the same run and of the task type's kind, the record's query is the logged one, everything it considered and the item it reuses or adapts are among the hits, and a "new" decision considered every approved hit. The search comes before the work: a record cites only a search its run logged before the run recorded its result. A result is a report of the task type's output kind, which `control` writes on the task type as `result_kind` when it loads the registry, so a progress note before the search is none. A person's acceptance names no run, so it judges the run that recorded the task's newest result, or the search's own run when no run recorded one, on that run's own newest record, or the task's newest when that run recorded none, and only that run's results count. A search of another run of the task is refused: one logged after that run's result as `search_after_result`, and an earlier one, such as the first try's search cited by a redo, as `stale_search`. The log's time and each report's time are the database's clock, never the caller's: the database sets both on every write.
- Agents search the library through `control`, which ranks each version's slug, title, description and fit with Postgres full-text search, on the query's words in any script, filtered by kind and by the scopes the caller may read. A venture's private items reach only the roles that may read the venture's scope in [the brain](09-memory.md#layout): that venture's roles and the CEO. The cards in the brain are written from the same rows. An `approved` item is current, and a search for adapting also returns `deprecated` ones. Library cards are parsed as items, not claims, so the claim rules in [the brain](09-memory.md#search) do not apply to them.
- When a task makes something another venture could use, its role submits it to the library as the task closes. The publisher shows the reviewer the three nearest existing items, and the reviewer decides whether it is a new item or a new version of one of them. At submission `control` runs the library search with the version's title and description, stores the three nearest other approved items on the version, and the item's card shows them. It ranks only what the item's own readers may read, so a company item's card never names a venture's private item.
- The bill of materials in a model record names the library items it reuses, so a reused item costs no set-up time. See [venture infrastructure](18-venture-infrastructure.md#from-bill-of-materials-to-a-running-stack).

## Versions and instances

- A venture that uses an item records an instance: the item, the version, and the variables it filled. A launched offer's digest covers the versions of its legal documents, under gate G-49: each legal instance's item, version and file SHA-256, so recording another version is another launch. A gate run fails with `library_template_mismatch` when a recorded version pins a template's file at a SHA-256 other than the text the gate renders.
- When a new version is approved, every instance on an older version gets an update task for its venture's GM. It is due in `library.legal_update_days` for a legal item, 7 at launch, and in `library.update_days` otherwise, 30 at launch.
- An instance of a withdrawn version is due at once. For a legal document, `control` also holds checkout and campaigns for the offer until the instance moves. That is `updatesFor` in the model.
- An update task is met only when the venture's newest instance of the item is at the task's version or a newer one. The GM's report alone moves nothing, and the database refuses to accept the task until the instance moves. `control` asks the database's check before the task type's own, and rejects a result it fails.
- Each instance has at most one open update task of each urgency. When a newer version is approved, `control` cancels the open task to the older one, with the reason `superseded`, and opens one to the newest. A withdrawal's urgent task opens beside a routine one. A task that ended, whether cancelled, failed, superseded or accepted, no longer counts, so the next update job opens a new one while the update is still due. The job takes the instance's lock before it reads the open tasks, so two jobs at once open one task.
- Changing a document that customers already agreed to, such as the terms of service, opens a compliance case. The case decides what notice they get.

## Legal documents

- Compliance writes each legal template once, against the playbook and launch-gate check it satisfies. Counsel confirms each template once, under O-6, instead of once for each venture.
- A legal version is approved only when the template registry the launch gate reads, `playbooks/templates.json`, holds counsel's confirmation of one of its files, naming that file's SHA-256, and the file sits at that template's own path in `playbooks/`, the path the launch gate compares with the text it renders. The registry refuses a template whose file is not a lower-case Markdown path in `playbooks/` with no dot segment, the only path the database takes, so a template's name cannot drift from it. A name the reviewer gives is not a confirmation. The registry records none today, so no legal item can be approved yet, as the launch gate already holds.
- A venture fills in the variables, such as the business name, the contact, the refund window and the renewal terms. It never rewrites the text.
- An offer that needs different words opens a case. The case produces a new version or a new template, never a one-off edit.
- When a law changes, the cases that cite it reopen, as the [monitoring rules](11-legal-compliance.md#monitoring) say. The template's owner then publishes a corrected version, and every venture on an older version gets its update task.

## Brands

- The company brand, for Agentic First LLC, is an item the CEO owns.
- Each venture's brand kit is made by its designer and reviewed by its GM. A trademark search, as a case for U.S. law, comes before approval.
- Brand kits, designs and reusable code are company property, and they are kept when a venture closes. The wind-down archives them in the library. They are never deleted.
- Giving a closed venture's brand to a new venture needs the CEO's decision and a fresh trademark case.
- At wind-down the CEO decides whether to keep the venture's domain with its brand. A domain that is kept is a subscription like any other, under [subscriptions and licenses](18-venture-infrastructure.md#subscriptions-and-licenses).

## Design and code

- A design system, a component or a code module is published as a tag of a project in the internal GitLab's `library` group, and its card points at that tag. The executor refuses to move or delete a published tag.
- The tag is `v<version>`, made from one commit, and the card pins the SHA-256 of that commit's id. The executor protects the tag by its exact name with Allowed to create set to No one, so GitLab itself refuses a push that moves or deletes it, and a deletion through its API. The executor reaches the group with the group's own access token, `platform/gitlab-library-token`, which reaches no venture's project, as the ventures group's token reaches no library project. See [protected tags](https://github.com/gitlabhq/gitlabhq/blob/master/doc/user/project/protected_tags.md), read on 12 December 2026.
- A `design` or `code` version names its commit as it is submitted, and its one file is the tag at that commit. `control` refuses a version that is not its own tag (`invalid_item`), one whose provenance names no task of the entity (`unknown_task`), and an item whose slug is another item's project (`slug_taken`). Migration 0067 refuses the same on a direct write, and a commit never changes after submission.
- The approval files the publish. In the approval's transaction, `control` files a `library.publish` request for the item, the version and the commit the version names, requested by the version's author under the version's task and approved by its reviewer. So the reviewer needs a live, owner-signed `infra` delegation, as every approver of an [`infra` action](04-authority.md#permission-kinds) does. Without one, the approval is refused `no_delegation`, and the version stays a draft. No agent files a `library.publish` itself: `request_action` answers `not_filed`. The approval stands for seven days.
- `control`'s [minute dispatch](03-domain-model.md#dispatch-of-approved-actions) sends the capability of an approved publish to the executor's internal `/library/publish` port. A venture on an older version gets its update task only once the new version's tag is published. A withdrawal's update opens at once. The executor runs it on the action `control` stored for the request, checked against the capability's signed digest, and once per capability: each call's `provider.called` row names the request and commits before the call, the first row claims the capability, so a replay sends nothing, and an owner stop refuses every row. A tag already at another commit (`tag_exists`) or a weaker protection the operator must fix (`weak_protection`) ends the request failed. So does a run that GitLab cuts off after its claim, by a refusal or a lost answer: it records its receipt with the trigger `no_effect_confirmed`, so `control`'s tick moves the request to `failed` ([the lifecycle past ready](03-domain-model.md#the-lifecycle-past-ready)), and a replay of the same capability still sends nothing. The reviewer then approves the same version again. `control` takes that second approval only when every publish of the version `failed` or `expired`. It files a new publish and changes nothing on the version. That publish converges: its run reads the tag first, finds the one the cut-off run made at the same commit, and protects it if it is not yet, so no second tag is made. `packages/executor/library/publish.ts` holds the rule.
- A code item lists its dependencies' licenses. Each is allowed by `provisioning.open_source_allowed` under [the one license rule](18-venture-infrastructure.md#policy), which venture CI applies too, or a compliance case allows it. An item's own license is read by that rule as well. A case's license is the whole expression as the dependency lists it, so a case about one side of `MIT AND GPL-3.0-only` allows nothing. A code version lists every dependency with its name, version and license, and the list may be empty. `control` refuses a license outside the list unless the dependency names a compliance case that allows it: a case whose newest decision is `allow` or `allow_with_conditions`, whose facts name that dependency and that license, and which is the company's or the item's own business's. An open case, a decided refusal, a case about another dependency or license, and another business's case allow nothing, so a company item never rests on one venture's case.
- An item's own license outside the list stands on a case the same way. Its facts name that license and no dependency, and the case is the company's or the item's own business's. A case about another license, a case about a dependency, and another business's case allow nothing.
- A run gets a design or code item as files, never as a library token. `control` asks the executor's internal `/library/files` port for them at the commit the version's card names, and the executor reads the tree and its files at that commit id with the library group's token. It reads no branch and no tag, so a moved tag changes nothing. So a reviewer reads a draft before its tag exists. A file that is not text comes back as its path alone. See [development](16-objectives-and-delivery.md#development).
- A venture that reuses a component keeps the item's id in its provenance, so a fix to the item reaches it as an update task.

### Sessions and the library

A session searches and reads items in the `library` view, submits a version with `submit`, record kind `library.submit`, and decides a review with `decide`. A new draft opens a review task for a role its kind names, and the view shows that reviewer the draft's text and its three nearest approved items. A sandboxed session also writes an item's files into its folder with one command ([the sandbox](16-objectives-and-delivery.md#the-sandbox)).

## Policy

The `library` section of `spec/policy/operating.launch.json`:

| Key | Launch value | Means |
|---|---|---|
| `legal_update_days` | 7 | how long a venture has to adopt a new version of a legal template |
| `update_days` | 30 | how long a venture has to adopt a new version of any other item |

The rules in this document are gates G-81 to G-83 in the [gate register](15-gates.md).
