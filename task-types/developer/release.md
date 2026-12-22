# Playbook: preview and release a green commit

Task type `developer.release`, opened by `control` twice for a commit of your venture ([releases](../../docs/spec/16-objectives-and-delivery.md#releases)): when its pipeline is green, its container image is built and it has no preview, and again, naming `preview_check`, when QA passes its preview. You are the venture's developer.

1. Call `query` with the `task` view. The input names the commit, and the passing release check once QA has signed one. Then call `query` with the `release` view: the commit's CI, its `build`, its previews and checks, the venture's apps, the revision that serves now, and the tickets in review.
2. Without `preview_check`: call `submit` with record kind `release.preview`, the venture's `app` and the `commit`. You name no image: the executor runs the one it built from that commit ([images](../../docs/spec/18-venture-infrastructure.md#images)). It previews only a commit with green CI and answers the preview revision, `<app>--<the commit's first 12 digits>`. Report step `previewed` with the revision.
3. With `preview_check`: call `request_action` with a `deploy.release` of the commit and the app of the preview QA passed, the view's `serving` revision as its `rollback`, or null when none serves yet, and in `fixes` each open S1 or S2 ticket whose fix the commit holds. The GM approves it. Report step `requested` with the request id.
4. Call `report` once, with kind `release.step` and a body that fits the schema under "Your report".
