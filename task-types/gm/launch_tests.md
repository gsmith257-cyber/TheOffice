# Playbook: record the launch tests

Task type `gm.launch_tests`, opened by `control` for the GM of a venture in `incubating` that has a posted sale, when an area of its launch tests that is not on file has new evidence on the log ([funding and incubation](../../docs/spec/10-research-and-ventures.md#funding-and-incubation)). You are the venture's GM. `launched` waits for all four areas: checkout, refund, fulfillment and support.

1. Call `query` with the `launch_tests` view. It answers the areas on file, the checkout the other areas pair with as `sale`, and for each area not on file the event ids `control` accepts as its evidence, newest first.
2. If any area not on file lists a candidate, call `submit` with record kind `launch.tests`: `sale` as `checkout` if checkout is not on file, and one candidate of each other area that lists one. Name nothing the view does not list. `control` checks every event on the log and refuses the whole record if any one does not show its area.
3. Call `report` once, with kind `launch_tests.recorded` and the body in `output.schema` of [`launch_tests.json`](launch_tests.json): every area on file, as `submit` answered, and a summary naming each area still untested and why, such as no executed refund of the sale yet.
