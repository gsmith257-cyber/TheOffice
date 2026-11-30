# Ledger and reconciliation

`@theoffice/control-ledger` posts journal entries, reverses them, closes periods and imports bank statements, as the [ledger](../../../docs/spec/05-treasury.md#ledger) and [reconciliation](../../../docs/spec/05-treasury.md#reconciliation-and-close) sections of the treasury spec describe. It runs as `office_control`.

| File | Holds |
|---|---|
| `statement.ts` | the CSV parser and `MAPPINGS`, the column mapping of each bank |
| `match.ts` | `CHAINS`, the match chains as data, and the one matcher that walks them |
| `ledger.ts` | the transactions: `postEntry`, `correctEntry`, `closePeriod`, `recordFinancing`, `importStatement`, `openSuspense`, `clearSuspense` |
| `chart.ts` | the launch chart of accounts, which migration `0005_ledger.sql` seeds |
| `mutations.ts` | breaks one rule at a time and checks that the tests catch it |

## Point it at a real bank export

1. Add a row to `MAPPINGS` in `statement.ts` with the export's header names: the date column and its format, the description column, the amount as one signed column (credits positive) or as a debit and a credit column, and, where the export has them, the bank's transaction id column (`reference`) and a status column with the values that mean cleared.
2. Parse the file. Nothing is written, and no database is needed:

   ```sh
   node packages/control/ledger/parse-statement.ts --bank <mapping> path/to/export.csv
   ```

   It prints the line count, the credit and debit totals in cents, the date range and each skipped row with its reason. `--lines` also prints each line. A row it cannot read fails the whole file with its row number.

`fixtures/synthetic-statement.csv` and the `synthetic` mapping are made up for tests. They are not any bank's export.

## How a line posts

Each line is keyed by the bank's transaction id when the mapping names one, and otherwise by its content plus its position among identical lines in the file. A second import of a key changes nothing. Each line posts in its own transaction, so one line that cannot post leaves the others alone. A line that loses three races in a row to other imports stops the import with the error. Run it again: the lines already imported change nothing.

A line matches a record only when the amount is equal, the description carries the record's reference, and the date is inside the chain's window. The description carries the reference when a run of its whole words, in upper case with only letters and digits kept, spells it. `Example Tools` matches `EXAMPLE TOOLS INC` and `EXAMPLETOOLS`, and `AWS` does not match `PAWS GROOMING`. A reference of fewer than three letters and digits, such as `HP`, matches nothing, so that purchase goes to suspense, and `recordFinancing` refuses one. `CHAINS` in `match.ts` holds each window.

A line matches only its own entity's records. A reservation belongs to the entity of its own business, `reservation.business`, which is never null. Its task may name no business, and the reservation still matches its entity's line.

| The line | Matches | Posts |
|---|---|---|
| a credit | the owner's `financing.recorded` of that amount, whose `reference` the description carries, from 1 day before to 5 days after its `on`, the day the owner sends the transfer | Dr 1000 Operating cash, Cr 3000 Owner financing |
| a debit | a settled reservation of that amount, with its receipt, and a request that names a chart account in `action.account` and the merchant's name in `action.merchant`. The description carries the merchant, from 1 day before to 7 days after the receipt's UTC date. | Dr that account, Cr 1000 |
| a credit | a processor payout whose sales chain is complete, from 1 day before to 5 days after it. The processor's records arrive with PR-10, so until then a payout goes to suspense. | Dr 1000, Cr 1100 Processor clearing |
| anything else, or a line with two candidates | nothing | Dr or Cr 1900 Suspense against 1000, and `suspense.opened` with the item, amount, owner and deadline |
| any line dated in a closed period | nothing | the suspense entry, dated the first day of the next open period |

The owner of a suspense item clears it with `clearSuspense`, which records `suspense.cleared` and moves the line from 1900 to the account the owner names.

## What a line tells treasury

`importStatement` takes the time the bank exported the statement. Each line records its treasury inputs through `postWithin` from [`packages/control/treasury`](../treasury/treasury.ts), in the line's own transaction, so treasury's key check makes a second import record nothing.

| The line | Records |
|---|---|
| a credit | `deposit.cleared`, keyed by the line |
| a debit that no settled reservation could explain | `debit.unmatched`, keyed by the line |
| a debit that matches one settled reservation or more | nothing: its `reservation.settled` already lowered cleared cash |
| any line that goes to suspense | `suspense.opened`, with the line as the item |

After the last line, the import records `feed.synced` as of the export time. `clearSuspense` records `suspense.cleared` through treasury, which refuses an item that is not open.

## Corrections

`correctEntry` reverses one of the entity's own entries and posts its replacement. It needs the id of an approved `decision` on a request from the preparing role whose `action` is `{ kind: "ledger.correction", entry, replacement }`, with the replacement exactly as posted. Migration 0001 refuses a decision whose approver is its requester. Which roles may approve is PR-07's authority work. Until then `control` can insert a decision row for any approver, so the database proves a second role is named, not that it reviewed.

## Tests

```sh
pnpm --filter @theoffice/control-ledger test                                         # parser and matcher, no database
DATABASE_URL=postgresql://postgres@localhost:5432/postgres pnpm --filter @theoffice/control-ledger test:db
DATABASE_URL=postgresql://postgres@localhost:5432/postgres node packages/control/ledger/mutations.ts
```

The database tests and the mutations need a Postgres 16 superuser URL. Each run creates its own database and drops it. Run the mutations alone: migrations change cluster-wide roles, and two at once collide.
