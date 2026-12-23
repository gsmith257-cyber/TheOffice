# Ledger and reconciliation

`@theoffice/control-ledger` posts journal entries, reverses them, closes periods and imports the bank's lines, as the [ledger](../../../docs/spec/05-treasury.md#ledger) and [reconciliation](../../../docs/spec/05-treasury.md#reconciliation-and-close) sections of the treasury spec describe. It runs as `office_control`.

| File | Holds |
|---|---|
| `statement.ts` | the CSV parser and `MAPPINGS`, the column mapping of each bank |
| `match.ts` | `CHAINS`, the match chains as data, and the one matcher that walks them |
| `deposit.ts` | the owner's record of a deposit from the console's Statement page (`financing.record`), what it refuses, and where each one stands |
| `ledger.ts` | the transactions: `postEntry`, `correctEntry`, `closePeriod`, `recordFinancing`, `importStatement`, `openSuspense`, `clearSuspense` |
| `feed.ts` | `bankFeed`, the run of the `bank.feed` cycle: it checks that the executor's read adds up to the bank's balance, then imports the new lines ([bank feed](../../../docs/spec/05-treasury.md#bank-feed)) |
| `inference.ts` | what runs on an API key cost ([paid inference](../../../docs/spec/05-treasury.md#paid-inference)): treasury's hold each minute, the daily booking, and the bank line that pays a provider |
| `suspense.ts` | the Controller's work on suspense: the `suspense` view, one clearing, and the P0 `controller.suspense` task |
| `upload.ts` | the owner's CSV upload, for a bank the feed cannot read |
| `chart.ts` | the launch chart of accounts, which migration `0005_ledger.sql` seeds |
| `mutations.ts` | breaks one rule at a time and checks that the tests catch it |

## Point it at a real bank export

Mercury needs none of this: `bank.feed` reads it. Never map a bank the feed reads, unless its export carries the feed's own transaction id, or the same line imports twice. Production takes an upload only for the banks in `LIVE_BANKS`, which are the mappings other than `synthetic`, and there are none today.

1. Add a row to `MAPPINGS` in `statement.ts` with the export's header names: the date column and its format, the description column, the amount as one signed column (credits positive) or as a debit and a credit column, and, where the export has them, the bank's transaction id column (`reference`) and a status column with the values that mean cleared.
2. Parse the file. Nothing is written, and no database is needed:

   ```sh
   node packages/control/ledger/parse-statement.ts --bank <mapping> path/to/export.csv
   ```

   It prints the line count, the credit and debit totals in cents, the date range and each skipped row with its reason. `--lines` also prints each line. A row it cannot read fails the whole file with its row number.

`fixtures/synthetic-statement.csv` and the `synthetic` mapping are made up for tests. They are not any bank's export.

## How a line posts

Each line is keyed by the bank's transaction id when the mapping names one, and otherwise by its content plus its position among identical lines in the file. A second import of a key changes nothing. Each line posts in its own transaction, so one line that cannot post leaves the others alone. A line that loses three races in a row to other imports stops the import with the error. Run it again: the lines already imported change nothing.

A line matches a record only when the amount is equal (for paid inference, when it is no larger), the description carries the record's reference, and the date is inside the chain's window. The description carries the reference when a run of its whole words, in upper case with only letters and digits kept, spells it. `Example Tools` matches `EXAMPLE TOOLS INC` and `EXAMPLETOOLS`, and `AWS` does not match `PAWS GROOMING`. A reference of fewer than three letters and digits, such as `HP`, matches nothing, so that purchase goes to suspense, and `recordFinancing` refuses one. `CHAINS` in `match.ts` holds each window.

A line matches only its own entity's records. A reservation belongs to the entity of its own business, `reservation.business`, which is never null. Its task may name no business, and the reservation still matches its entity's line.

| The line | Matches | Posts |
|---|---|---|
| a credit | the owner's `financing.recorded` of that amount, whose `reference` the description carries, from 1 day before to 5 days after its `on`, the day the owner sends the transfer | Dr 1000 Operating cash, Cr 3000 Owner financing |
| a debit | a reservation of that amount, settled or open, with its receipt, or for a purchase the owner makes by hand the item that asks for it or their answer, and a request that names a chart account in `action.account` and the merchant's name in `action.merchant`. A settled reservation's amount is its actual amount, and an open one's its reserved amount. A subscription offers only its first open month, dated a month after the receipt for each month after the first. The description carries the merchant, from 1 day before to 7 days after that date. For one the owner made by hand, the days count from the first ask to 7 days after the answer. A reservation that a line or a clearing already took matches nothing. | Dr that account, Cr 1000 |
| a credit | a processor payout whose chain is complete, from 1 day before to 5 days after it: it carries nothing but sales and refunds, every sale it carries is posted, the refunds it and earlier payouts carry for each charge sum to no more than that charge's posted refunds, and its amount is its sales less their fees and its refunds. Otherwise the payout goes to suspense. | Dr 1000, Cr 1100 Processor clearing |
| a debit | the open `inference` obligation, by the name of the provider of an API-key account, `Anthropic` or `OpenAI`, for any amount up to the obligation and on any date | Dr 2400 Inference payable, Cr 1000 |
| anything else, or a line with two candidates | nothing | Dr or Cr 1900 Suspense against 1000, and `suspense.opened` with the item, amount, owner and deadline |
| any line dated in a closed period | nothing | the suspense entry, dated the first day of the next open period |

The owner of a suspense item clears it with `clearSuspense`, which records `suspense.cleared` and moves the line from 1900 to the account the owner names. It refuses 1000 and 1900, which say nothing about the line, with the reason `cash_or_suspense_account`. For a debit that pays a reservation, the owner names the reservation too, and a reservation another bank line already took is refused with the reason `reservation_already_matched`.

## What a line tells treasury

`importStatement` takes the time the bank exported the statement, and refuses one earlier than the statement's last line or later than the database clock. Each line records its treasury inputs through `within` from [`packages/control/treasury`](../treasury/treasury.ts), in the line's own transaction and as the acting role, so treasury's key check makes a second import record nothing. A line records a cash input only when the ledger can say what it is.

| The line | Import records | `clearSuspense` records |
|---|---|---|
| a credit that matches its chain | `deposit.cleared`, keyed by the line | |
| a debit that matches an open reservation | `reservation.settled`, keyed by the line, or for a subscription's month, `subscription.renewed` keyed by the line, which settles the month | |
| a debit that matches a settled reservation | nothing: its `reservation.settled` already lowered cleared cash | |
| a debit that pays for inference | `obligation.paid`, keyed by the line, and `obligation.opened` for the rest | |
| a debit in suspense | `suspense.opened` | for a named open reservation, its settlement keyed by the line; for a named settled one, nothing when the line equals its settlement, and otherwise only the difference, keyed by the line: `debit.unmatched` when the line is larger, `deposit.cleared` when it is smaller; otherwise `debit.unmatched`, keyed by the line |
| a credit in suspense | `suspense.opened` | nothing when cleared to a liability, 2000 to 2300; otherwise `deposit.cleared`, keyed by the line |

After the last line, the import records `feed.synced` as of the export time, unless the feed is already synced as of that time or later, so a backfill of an older export never moves the feed time back, and then reserves nothing either. `clearSuspense` records `suspense.cleared` through treasury, which refuses an item that is not open, and the clearing's `journal.posted` names the reservation it took.

A subscription's charge reserves the month past the horizon. While the feed is stale or an item is open, treasury rejects that month and records `treasury.rejected` for it. So after a `feed.synced` the import records, and after a clearing's cash input, the ledger calls treasury's `renew`, which reserves each subscription's missing months, keyed by that event, the subscription and the month. A month still blocked records `treasury.rejected` again. `renew` skips a subscription whose latest month was released, because releasing its open months is the only way to stop one today. Cancellation, in [subscriptions and licenses](../../../docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses), is the real owner of that rule.

## Corrections

`correctEntry` reverses one of the entity's own entries and posts its replacement. It needs the id of an approved `decision` on a request from the preparing role whose `action` is `{ kind: "ledger.correction", entry, replacement }`, with the replacement exactly as posted. Migration 0001 refuses a decision whose approver is its requester. Migration 0007 refuses one whose approver is not a title the action-kind registry lets decide `ledger.correction` (the Controller, the independent reviewer or the owner), and a reversing entry whose `journal.posted` event names no unexpired approval of a correction of that entry requested by the role that posts it.

## Tests

```sh
pnpm --filter @theoffice/control-ledger test                                         # parser and matcher, no database
DATABASE_URL=postgresql://postgres@localhost:5432/postgres pnpm --filter @theoffice/control-ledger test:db
DATABASE_URL=postgresql://postgres@localhost:5432/postgres node packages/control/ledger/mutations.ts
```

The database tests and the mutations need a Postgres 16 superuser URL. Each run creates its own database and drops it. Run the mutations alone: migrations change cluster-wide roles, and two at once collide. Each mutant runs in a copy that holds every workspace package the tests import, found by following their imports, so a new import needs no change here. A mutant of the processor's postings runs the processor connector's database tests, which exercise them; every other mutant runs this package's tests. CI does not run this suite.
