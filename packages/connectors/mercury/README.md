# Mercury bank feed

Build plan [PR-06a](../../../docs/spec/13-build-plan.md#pr-06a-automatic-bank-feed). The executor reads the entity's one checking account at Mercury every four hours, and `control` imports what it answers, as the [bank feed](../../../docs/spec/05-treasury.md#bank-feed) says. Nothing here writes: the manifest lists two reads, and the token is Read Only.

| File | Holds |
|---|---|
| `manifest.json` | the two reads: the accounts, and one account's transactions |
| `feed.ts` | `mercuryFeed`, one read of the whole account; `mercuryTransport`, the HTTPS transport; `mercuryManifest`, which names Mercury's sandbox host everywhere but production |
| `fake.ts` | a fake Mercury for the tests and the nightly rehearsal: its accounts, its transactions by page, pending ones, and a balance that can drift |
| `feed.unit.test.ts` | the tests of the read |

## One read

1. Find the account: exactly one that is a Mercury account, active and checking. None or two is an error, never a guess.
2. Read its transactions from the day before it opened, oldest first, 1,000 a page.
3. Read the balance again. If it moved, start again, up to three times.

A transaction with no `postedAt` has not settled, so it is left out. `control` then checks that the lines add up to the balance before it posts any ([`packages/control/ledger/feed.ts`](../../control/ledger/feed.ts)).

## Sources

Read on 21 December 2026:

- [Get all accounts](https://docs.mercury.com/reference/getaccounts): `currentBalance` is the sum of settled transactions and ignores pending ones.
- [List account transactions](https://docs.mercury.com/reference/listaccounttransactions): the date range, the paging, and `postedAt`, which is null until the transaction posts.

Mercury does not document the sign of `amount`. The feed takes a positive amount as money in. If that were wrong, no read would add up to the balance, so nothing would post and the watchdog would say so.

## Operator steps

1. In Mercury, open [Settings, then Tokens](https://app.mercury.com/settings/tokens), and create a token with Read Only permission. It cannot send money, and it needs no list of allowed IP addresses. Mercury deletes a token that nothing uses for 45 days.
2. Store it in the executor's Key Vault as `executor--treasury-bank-feed-token`, with the tag `environment` set to `production`. Write the token to a file first, so it never appears in your shell's history:

   ```sh
   az keyvault secret set --vault-name <vault> --name executor--treasury-bank-feed-token \
     --file <file> --tags environment=production
   ```

   Save the file with no line break at its end, and delete it afterwards.
3. Within four hours, the console's Statement page shows the account's balance. Check that it equals the balance Mercury shows.

A token made in Mercury's sandbox works only against the sandbox, and a development executor refuses a production token.
