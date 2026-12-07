# Infrastructure change plans core

Pure types and rules for [infrastructure changes](../../../docs/spec/16-objectives-and-delivery.md#infrastructure-changes), gate [G-55](../../../docs/spec/15-gates.md), build plan [PR-09b](../../../docs/spec/13-build-plan.md#pr-09b-infrastructure-change-plans). Nothing here touches the database or a provider. The control layer runs these rules in Postgres transactions and hands treasury the plan's cost.

## Contract

| File | Export | What a caller may rely on |
|---|---|---|
| `plan.ts` | `ChangePlanBody`, `parsePlan(raw)` | Every field the board checks: the resources, the provider and region, each resource's size, the monthly cost as treasury's `Terms` with its dated price, the lifetime, the data classes, the network access, the rollback, the test, the cited S1 ticket (`incident`, null on the board's path) and the expiry. A plan with a field missing, an unknown field, no resource, or a resource named twice does not parse. |
| | `ResourceId`, `parseResourceId` | An Azure Resource Manager id, lowercased, because ARM compares names case-insensitively. No segment holds `?`, `#` or `%`. |
| | `ChangePlan`, `planDigest(body)` | `{ id, requester, digest, body }`. The digest is the SHA-256 of the body's canonical JSON, as for an action request, so a changed field needs new votes. |
| | `nextState(state, step)` | The lifecycle: `submitted`, then `approved` by the board or by the CEO on the S1 path, then `reserved`, `delegated`, and `applied` or `failed`. `rejected`, `returned` and `expired` end it. Null for a step the state does not allow, so nothing is delegated before treasury reserves the cost. |
| `board.ts` | `parseBoardPolicy(raw)` | The `review_board` section of the operating policy: at least two distinct titles, and at least 2 approvals, at most the number of members. |
| | `voteRefusal(plan, vote, earlier, policy)` | `other_plan` for a vote on another digest, `requester` for a vote by the plan's requester or its seat (SOD-10), `not_member`, and `already_voted` for a second vote by one seat. |
| | `boardState(plan, votes, policy)` | `approved` once `approvals_required` seats approve the digest; `pending` with the seats still waiting while that count can be reached; then `returned` with the named fields if any seat returned it, else `rejected`. A refused vote counts for nothing, and the requester's seat never votes. |
| | `approveS1(plan, by, incident, at, tz)` | The CEO, who did not request the plan, approves alone a plan that cites an open S1 ticket: of the plan's own venture, or for company hosting of any venture of the entity (decision D5). The result is the board's review, due `oneBusinessDayAfter(at, tz)`. Refusals: `not_ceo`, `requester`, `other_incident`, `other_business`, `not_s1`, `incident_closed`. |
| | `oneBusinessDayAfter(at, tz)` | PR-09b decision D4: the same local time on the next Monday-to-Friday day in `tz`, an IANA name such as `Asia/Tokyo`. Public holidays are not counted out. Across a daylight saving change the local time stays, a local time the change skips moves forward by the gap, and a local time the change repeats is its earlier occurrence. Throws on an unknown zone. |
| `grant.ts` | `InfraGrant`, `grantRefusal(...)` | The `infra` grant: a named worker, the plan's digest, a scope equal to the plan's region and resources, an issuer and an expiry no later than the plan's. Refusals: `not_reserved`, `other_plan`, `wrong_issuer` (a venture's plan: its GM, a director, or the CEO while no director is active; company hosting: the CEO), `not_a_worker`, `scope_not_plan`, `bad_expiry`. |
| | `changeRefusal(worker, target, grants, now)` | `no_delegation` when the worker holds no live grant of its own, `outside_plan` when none lists the resource, `change_not_planned` when the change or size differs from the plan. |
| | `Applier`, `applyChange(...)` | The provider boundary. `applyChange` runs `changeRefusal` first, so a change no grant covers never reaches the applier, and keys each call `plan:resource:change`, so a retry repeats the same operation. |

`infra.test.ts` holds PR-09b's Unit and Result tests against a fake Azure Resource Manager. `node packages/core/infra/mutations.ts` breaks one rule at a time in a temporary copy and checks that the tests fail.

## Live: an operator step

Builders hold no Azure credential, so the operator runs this in a test subscription, signed in with an identity whose role is scoped to one test resource group:

1. `az group create --name rg-office-g55-test --location eastus2`.
2. `az storage account create --resource-group rg-office-g55-test --name <unique name> --location eastus2 --sku Standard_LRS --kind StorageV2`. Record the `id` it prints.
3. `az resource show --ids <the id in upper case>` returns the same resource. ARM names are case-insensitive, which `parseResourceId` relies on.
4. Run step 2 again. It succeeds and leaves one account.
5. `az storage account delete --resource-group rg-office-g55-test --name <name> --yes`, then `az resource show --ids <id>` fails with `ResourceNotFound`.
6. `az group delete --name rg-office-g55-test --yes`.

Record each command's output and the date in the pull request. Once the executor's Azure applier exists (PR-12h), the same steps run through [`packages/control/infra/`](../../control/infra/README.md) with a plan, two votes, a reservation and a grant.

Sources, read on 7 December 2026 on Microsoft Learn: [naming rules](https://learn.microsoft.com/azure/azure-resource-manager/management/resource-name-rules) (names are case-insensitive, compare them case-insensitively, and `#` breaks ARM URL parsing); [Resource Manager overview](https://learn.microsoft.com/azure/azure-resource-manager/management/overview#resolve-concurrent-operations) (two concurrent updates of one resource: one succeeds, the other gets 409); [reliability in Resource Manager](https://learn.microsoft.com/azure/reliability/reliability-resource-manager#resilience-to-transient-faults) (make operations idempotent and retry 408 and 5xx with backoff); [manage resource groups with the Azure CLI](https://learn.microsoft.com/azure/azure-resource-manager/management/manage-resource-groups-cli#deploy-resources) and [create a storage account](https://learn.microsoft.com/azure/storage/common/storage-account-create#delete-a-storage-account) (the create and delete commands); [start](https://learn.microsoft.com/azure/postgresql/configure-maintain/how-to-start-server) and [stop](https://learn.microsoft.com/azure/postgresql/configure-maintain/how-to-stop-server) a PostgreSQL flexible server (start works only on a stopped server, depends on regional capacity, and a stopped server starts by itself after 7 days).

## Not here yet

The executor's Azure Resource Manager applier, which implements `Applier` under the executor's identity, is build plan PR-12h. Tests pass a fake.
