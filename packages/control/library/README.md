# control/library

The company library on Postgres (build plan PR-13a, [the company library](../../../docs/spec/19-company-library.md), gates G-81 to G-83). The rules are `spec/library/library.ts`, ported to `packages/core/library/library.ts`.

| Call | Does |
|---|---|
| `submit` | a new draft version of an item, after the port's `checkItem`, no control character in the title or license, the scan of every field the card shows (provenance included), and for a third-party license a terms case of the entity whose newest decision allows it, as a dependency's below |
| `approve` | a draft no older than the newest approved version, by a reviewer of its kind who is not its author, with counsel's confirmation of its file at the template's path in `playbooks/` for a legal item, read from the template registry the launch gate reads (`playbooks/templates.json` through PR-14's `loadLibrary`, or the `templates` a test injects), never from the reviewer. That registry confirms nothing today, so no legal item is approved yet. Older approved versions become `deprecated`. |
| `withdraw` | an approved or deprecated version, by its owner role or a reviewer of its kind, with a reason |
| `search` | approved versions of a kind, the company's and those of each business whose scope the caller may read under the brain's `mayRead` (the venture's own roles and the CEO), ranked by Postgres full-text search over each version's `search` text (its slug, title, description and fit, which a 0039 trigger sets at submission, under a GIN index), with deprecated ones too when adapting. Each search is logged in `library_search` with its caller, business, run, query and hits, and returns the log's id, which the task's search record cites as `search` |
| `record` | a venture's instance of an approved version. A legal template's variables are exactly the template's. |
| `updates` | opens one `gm.library_update` task per venture behind the newest version, due in `library.legal_update_days` or `library.update_days`, or at once and P1 for a withdrawn version. A newer target cancels the open task of the same instance and urgency as `superseded` (`library_update.superseded_by`, `task.cancelled`). Under the instance's advisory lock, only a row whose task is open, claimed or waiting counts, so an update still due opens again once its task ended; no unique index holds the key, because an index cannot see the task's state. Migration 0039's `library_update_problem` refuses to accept the task until the venture's newest instance is at its `to` or newer |

A code version lists its dependencies (`dependencies`, may be empty); `submit` refuses one whose license is outside `provisioning.open_source_allowed` (`dependency_license_not_allowed`) unless it names a terms case of the entity that is decided `allow` or `allow_with_conditions` by its newest `case.decided`, and whose `case.opened` facts name that dependency (`dependency`) and that license (`license`). An open case, a decided refusal and a case about another dependency or license allow nothing.

At submission, `submit` runs the search's ranking over the approved items of the kind the item's own readers may read (the company's items for a company item, its venture's and the company's for a venture's item), with the version's title and description, and stores the three nearest other items' ids on the version (`nearest`). `submit` returns them, `library.submitted` carries them, and the card shows them to the reviewer. No task opens a library review yet, so no review task's input carries them: the join for the combine is to put the version's `nearest` in that task's input.

A card is frontmatter whose every value is JSON. When the brain refuses a card, `submit`, `approve` and `withdraw` answer `card_refused` with the brain's reason after the row commits, and `cards` rewrites every card and lists the ones still refused.

`reuseProblem` is G-81 for `control/tasks`: a result of a `reusable_kind` type is judged `library` without its `library.search` report. `withdrawnLegal` gives the launch gate its `library_withdrawn` blockers. Each change rewrites the item's `ITEM.md` in the brain when a brain is configured.

Migration 0039 holds the same rules for a direct write: the lifecycle moves, a fixed content, no self-approval, counsel for a legal approval, versions in order, and an accepted reusable result with its record.

- `node --test library.db.test.ts` with `DATABASE_URL` runs every case of `spec/library/check.ts` against Postgres, the database's own refusals, the update job, the cards, the search's 500 ms bound for 1,000 items, and the Result: a second venture launches from the first one's legal templates, brand and site starter.
- `node mutations.ts` with `DATABASE_URL` plants one defect at a time and checks that a suite fails.

A design or code version names its GitLab tag as a file, `gitlab:library/<slug>@v<version>`, pinned by the SHA-256 of the tag's commit id. The executor publishes that tag before the version is submitted, with `packages/executor/library/tags.ts`, which refuses to move a published tag. The tags' rules and the `library` group's own token are in [the GitLab connector](../../connectors/gitlab/README.md#the-library-groups-tags), and the operator's steps in [the runbook](../../../docs/runbooks/gitlab.md#the-library-group).
