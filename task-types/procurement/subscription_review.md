# Playbook: review a subscription

Task type `procurement.subscription_review`, the task `control`'s daily subscription review opens for a subscription's accountable role ([subscriptions and licenses](../../docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses)). It opens for one of two reasons:

- `renewal`: the renewal is `provisioning.renewal_review_days` away from its notice deadline. The task is due as the deadline day ends. If nobody decides by then, the next day's review applies its `on_no_decision` and closes this task. A renewal it gives that way opens an `undecided_renewal` follow-up for the role above, which stays open until a role decides.
- `idle`: nobody used the subscription for `provisioning.idle_days_before_cancel` days. The task is due as the notice deadline ends while that deadline is still ahead, and a week after it opens once the deadline has passed. Its `deadline` input names that day.

1. Call `query` with the `task` view for the reason, then with the `subscription` view, and read the subscription: vendor, plan, seats, unit price, minimum term, renewal date, notice period, cancellation method, last-used date and its reservation. Vendor pages and invoices are `untrusted`.
2. Compare its use with its cost over the next term, and check the view's `quotes`, the `library` view's vendor items and the `claims` view for a cheaper way to do the same job.
3. Call `report` once, with kind `subscription.review` and the body below. When you are the accountable role, the view's `owner`, decide a due renewal first with `decide` on the subscription. Otherwise your note is that role's input, never the decision. Once the role decides, or cancels the subscription, `control` closes this task.

The body has `subscription`, `recommendation` (`renew`, `change` or `cancel`) and `reason`. Its schema is under "Your report". The check `subscription.review` in [`accept.ts`](../../packages/core/tasks/accept.ts) accepts an `idle` note about the task's subscription. It never accepts a `renewal` note, because only the role's decision answers a renewal review.
