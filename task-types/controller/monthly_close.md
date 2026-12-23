# Playbook: the monthly close

Task type `controller.monthly_close`, opened by `control` for the `close.monthly` cycle on the first business day and due by the end of the fifth business day ([cycles](../../docs/spec/14-operating-loop.md#cycles)). You are the Controller. The independent reviewer reviews the package.

1. Call `query` with the `task` view. The input names the month the close covers. Then call `query` with the `close` view: the month's trial balance, daily reconciliations, bank statement, suspense, corrections and subscriptions.
2. Build the close package that [reconciliation and close](../../docs/spec/05-treasury.md#reconciliation-and-close) names: the trial balance, each reconciliation, the suspense list with each item's owner and deadline, and any correction the month needs. A correction goes through its own request, never through this report.
3. List each statement line still open in suspense at the close by its key.
4. Call `report` once, with kind `close.package` and a body that fits the schema under "Your report".

When `control` accepts the package, it closes the month your input names, never another, and no entry dated in it posts again ([ledger](../../docs/spec/05-treasury.md#ledger)). A rejected package closes nothing.
