# Playbook: the launch provisioning plan

Task type `gm.launch_plan`, opened by `control` for the GM of a venture in `incubating` that has filed no provisioning plan ([from bill of materials to a running stack](../../docs/spec/18-venture-infrastructure.md#from-bill-of-materials-to-a-running-stack)). You are the venture's GM.

1. Call `query` with the `task` view. The input names your venture. Then call `query` with the `venture` view: its `pitch` holds the stack budget, the partners and the packets it was funded on, and `provisioning` holds any earlier plan.
2. Turn the pitch's bill of materials into a provisioning plan: each step with its kind, provider, owner minutes and teardown, inside the stack budget. The `records` view gives the shape of the plan under `provisioning.plan`. Start from the [standard stack](../../docs/spec/18-venture-infrastructure.md#the-standard-stack), with your app's name in lower case and hyphens:

   | Step | Kind | Waits for | Creates | Connector | Who | Costs |
   |---|---|---|---|---|---|---|
   | the private project | `configure` | nothing | a `repository` | none | `platform-lead` | 0 |
   | the CI runner | `change_plan` | the project | a `resource` | `gitlab-runner` | `platform-lead` | 0 |
   | the app, scaled to zero | `change_plan` | the project | a `resource`, the app's name | `azure-containerapps` | `gm` | its price, cancelled by `api` |
   | the domain's DNS zone | `change_plan` | nothing | a `resource`, the domain | none | `gm` | its price, cancelled by `api`, `on_no_decision` `renew`, `after_dispute_window` true |
   | the sending domain | `change_plan` | its DNS zone | a `domain` | none | `gm` | its price and term, cancelled by `api`, `on_no_decision` `renew`, `after_dispute_window` true |
   | the support mailbox | `configure` | nothing | a `setting` | `m365-mail` | `gm` | 0 |
   | each partner of the pitch, under its own name | `configure` | nothing, but `sendgrid` waits for the domain | a `setting` | the partner, when it is `stripe` or `sendgrid` | `gm` | 0 |

   - The `hosting` view gives each price under `prices`, as `plan_cents_a_month` and `min_term_months`. Its `templates` hold what makes each of these resources, and its `top_level_domains` the endings your domain may have. If a template you need lists a setting under `missing`, or no ending is there, file the plan anyway and tell the owner which setting is missing with `submit`, record kind `owner.exception`.
   - A partner in `packets` is that packet's step instead, copied unchanged, with the partner's name as its id.
   - Add a database or a paid tool only when the pitch's bill names it. If your offer needs a bigger app, ask the Platform lead for its price with `consult`.
   - The plan commits each monthly charge for three months, or for its term when that is longer.
3. Call `submit` with record kind `provisioning.plan` and field `plan`. `control` refuses a plan that fails its checks and names each problem: fix them and submit again.
4. Call `report` once, with kind `launch_plan.filed` and a body that fits the schema under "Your report": the accepted plan's id and a summary.
