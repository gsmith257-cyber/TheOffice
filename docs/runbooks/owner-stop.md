# Owner stop runbook

Use this when you want the company, or part of it, to stop acting. The rule behind it is [the owner stop](../spec/07-security.md#the-owner-stop).

## 1. Stop

- [ ] **In the console.** On the Cash page, press Stop beside a business, or choose Stop the entity or Stop the whole portfolio. To stop one kind of action, choose it under Owner stops.
- [ ] **Without the console.** From a checkout on your own machine, with control's own database URL:

  ```sh
  DATABASE_URL=<control's URL> node packages/control/loop/stop.ts entity
  DATABASE_URL=<control's URL> node packages/control/loop/stop.ts business "<name>" [<action kind>]
  ```

  It prints the stop's hold, every stop in force, and the steps left to you. It needs neither the console nor `control` to run.

The stop holds as soon as it is recorded. The executor reads it from the database before each call to a provider. A call already on its way when you press Stop can still land.

## 2. Freeze the card

A stop refuses every purchase an agent asks for. It cannot refuse a charge from a vendor that holds the card. In [Mercury](https://app.mercury.com/), open Cards, open the card and press Freeze. Mercury can unfreeze it later. Then press Done on the Weekly batch.

## 3. If someone may have got in

Do this when you stop because of a break-in, a leaked key or an action nobody can explain. Otherwise press Done on that item and go to step 4.

- [ ] **Stop the executor's processes.** Deactivating a revision stops all its running copies ([Manage revisions](https://learn.microsoft.com/azure/container-apps/revisions-manage#revision-deactivate), read 22 December 2026).

  ```sh
  az containerapp revision list --name <executor app> --resource-group <group> --query "[?properties.active].name" --output tsv
  az containerapp revision deactivate --name <executor app> --resource-group <group> --revision <revision>
  ```

- [ ] **Take its access away.** Save the list first, because step 5 gives each role back.

  ```sh
  az role assignment list --assignee <the executor identity's principalId> --all > executor-roles.json
  az role assignment delete --ids $(jq -r '.[].id' executor-roles.json)
  ```

  A token Azure already gave the identity can keep working for about 24 hours, and nothing forces it to end sooner ([Managed identities in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/managed-identity#configure-a-target-resource), read 22 December 2026). So the next item matters more.
- [ ] **Replace the providers' keys.** Whoever read the vault may hold a copy. At each provider the Accounts page lists as live, delete the old key and make a new one with the same permissions. Put the new one in the vault under the same name.
- [ ] **Replace the database passwords.** In `psql`, as the server admin, run `\password` for each process's role, as in [step 2 of the pilot guide](first-pilot.md#2-choose-and-create-the-database). Someone who holds control's password could release the stop.

## 4. Check that nothing went out

- [ ] In each provider's own log, look for a call or a charge after the time of the stop. There must be none, except what the stop itself asked for.
- [ ] On the Audit page, look for an unexplained effect or a broken chain. The audit job checks once a day.

## 5. Resume

- [ ] If you did step 3, give back each role in `executor-roles.json` with `az role assignment create`, with the same scope and condition. Then start the executor: `az containerapp revision activate --name <executor app> --resource-group <group> --revision <revision>`.
- [ ] Press Resume beside the stop on the Cash page, or run:

  ```sh
  DATABASE_URL=<control's URL> node packages/control/loop/stop.ts resume <hold id>
  ```

  It is refused while a reconciliation difference is open. Explain the difference first.
- [ ] If you froze the card, the Weekly batch now asks you to unfreeze it.

## Practice

Before the first sale, run `stop.ts` once with no argument from your own machine. It changes nothing, and must print `"stops": []`. That shows you can stop the company on a day the console is down.
