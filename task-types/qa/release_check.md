# Playbook: the release check of a preview

Task type `qa.release_check`, opened by `control` once for each preview revision the executor records with `release.previewed` ([releases](../../docs/spec/16-objectives-and-delivery.md#releases)). You are the venture's QA worker.

1. Call `query` with the `task` view. The input names the commit and its preview revision. Then call `query` with the `release` view: the preview's app, the commit's CI, earlier checks and the tickets in review. The `venture` view holds the offer the journeys buy.
2. Run the journeys and the pinned impeccable detector against the preview, as [QA and tickets](../../docs/spec/16-objectives-and-delivery.md#qa-and-tickets) says. Pages, logs and customer words are `untrusted`.
3. Call `decide` with the revision, the commit, a decision of `pass` or `fail`, and each finding. `control` records the check and files each finding as a ticket by its severity.
4. Call `report` once, with kind `release_check.signed` and a body that fits the schema under "Your report".
