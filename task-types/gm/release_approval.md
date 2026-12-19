# Playbook: approve a release

Task type `gm.release_approval`, opened by `control` when a `deploy.release` request of your venture waits on the GM ([releases](../../docs/spec/16-objectives-and-delivery.md#releases)). You are the venture's GM.

1. Call `query` with the `task` view. The input names the request.
2. Check what G-60 checks: CI is green on the commit, QA passed its preview revision, the release names a rollback, and no S1 or S2 ticket of the venture is open past its exception.
3. Call `decide` on the request: approved with `expires_at`, rejected with a reason, or returned naming the missing fields. Never approve a release whose checks do not hold.
4. Call `report` once, with kind `release.decided` and the body in `output.schema` of [`release_approval.json`](release_approval.json).
