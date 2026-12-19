# Playbook: preview and release a green commit

Task type `developer.release`, opened by `control` twice for a commit of your venture ([releases](../../docs/spec/16-objectives-and-delivery.md#releases)): when its pipeline is green and it has no preview, and again, naming `preview_check`, when QA passes its preview. You are the venture's developer.

1. Call `query` with the `task` view. The input names the commit, and the passing release check once QA has signed one.
2. Without `preview_check`: call `submit` with record kind `release.preview`, the venture's `app`, the `commit` and its `image`. The executor previews only a commit with green CI and answers the preview revision, `<app>--<the commit's first 12 digits>`. Report step `previewed` with the revision.
3. With `preview_check`: call `request_action` with a `deploy.release` of the commit, its app and image, the serving revision as its `rollback`, and the S1 tickets it fixes. The GM approves it. Report step `requested` with the request id.
4. Call `report` once, with kind `release.step` and the body in `output.schema` of [`release.json`](release.json).
