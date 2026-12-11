# control/library

The company library on Postgres (build plan PR-13a, [the company library](../../../docs/spec/19-company-library.md), gates G-81 to G-83). The rules are `spec/library/library.ts`, ported to `packages/core/library/library.ts`.

| Call | Does |
|---|---|
| `submit` | a new draft version of an item, after the port's `checkItem`, the scan, and a decided terms case for a third-party license |
| `approve` | a draft, by a reviewer of its kind who is not its author, with counsel's confirmation of one file for a legal item. Older approved versions become `deprecated`. |
| `withdraw` | an approved or deprecated version, by its owner role or a reviewer of its kind, with a reason |
| `search` | approved versions of a kind, ranked by Postgres full-text search, with deprecated ones too when adapting |
| `record` | a venture's instance of an approved version. A legal template's variables are exactly the template's. |
| `updates` | opens one `gm.library_update` task per venture behind the newest version, due in `library.legal_update_days` or `library.update_days`, or at once and P1 for a withdrawn version |

`reuseProblem` is G-81 for `control/tasks`: a result of a `reusable_kind` type is judged `library` without its `library.search` report. `withdrawnLegal` gives the launch gate its `library_withdrawn` blockers. Each change rewrites the item's `ITEM.md` in the brain when a brain is configured.

Migration 0039 holds the same rules for a direct write: the lifecycle moves, a fixed content, no self-approval, counsel for a legal approval, versions in order, and an accepted reusable result with its record.

- `node --test library.db.test.ts` with `DATABASE_URL` runs every case of `spec/library/check.ts` against Postgres, the database's own refusals, the update job, the cards and the search's 500 ms bound for 1,000 items.
- `node mutations.ts` with `DATABASE_URL` plants one defect at a time and checks that a suite fails.
