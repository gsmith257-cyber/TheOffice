# Playbook: move the venture to a library item's new version

Task type `gm.library_update`, the task `control`'s library update job opens for a venture's GM when an item the venture uses has a newer approved version, or the version it uses is withdrawn ([versions and instances](../../docs/spec/19-company-library.md#versions-and-instances)). It is due in `library.legal_update_days` for a legal item, in `library.update_days` for any other, and at once for a withdrawn version. While a withdrawn legal document is in use, the offer's checkout and campaigns are held.

1. Call `query` with the `task` view, and read the item's card: what changed between `from` and `to`, and the variables the new version takes.
2. Move the venture to `to`: fill the same variables into the new version, or the new ones it names. Never edit the text. A document customers already agreed to, such as the terms of service, goes to Compliance first, which opens a case for the notice they get.
3. `control` records the new instance as the venture takes the version.
4. Call `report` once, with kind `library.update` and the body `item` and `version`. The check `library.update` in [`accept.ts`](../../packages/core/tasks/accept.ts) accepts it when `version` is the task's `to`. A task whose input has no `to` waits: no approved version replaces the withdrawn one yet, and the job opens a new task once one is approved.
