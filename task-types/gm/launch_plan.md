# Playbook: the launch provisioning plan

Task type `gm.launch_plan`, opened by `control` for the GM of a venture in `incubating` that has filed no provisioning plan ([from bill of materials to a running stack](../../docs/spec/18-venture-infrastructure.md#from-bill-of-materials-to-a-running-stack)). You are the venture's GM.

1. Call `query` with the `task` view. The input names your venture.
2. Turn the pitch's bill of materials into a provisioning plan: each step with its kind, provider, owner minutes and teardown, inside the stack budget.
3. Call `submit` with record kind `provisioning.plan` and field `plan`. `control` refuses a plan that fails its checks and names each problem: fix them and submit again.
4. Call `report` once, with kind `launch_plan.filed` and the body in `output.schema` of [`launch_plan.json`](launch_plan.json): the accepted plan's id and a summary.
