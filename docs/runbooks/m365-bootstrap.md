# Microsoft 365 mail: bootstrap and the isolation test

The owner, or the operator acting for the owner, runs this once per business at launch, after every scope change, and weekly ([security](../spec/07-security.md#microsoft-365-isolation), gate G-27). Builders never run it: it needs the real tenant. Builders prove the script against a fake Graph and fake Exchange output in [`isolation.unit.test.ts`](../../packages/connectors/m365-mail/isolation.unit.test.ts).

Every Microsoft behavior below was read on Microsoft Learn on 1 December 2026, through the Microsoft Learn MCP server.

| Behavior | Source |
|---|---|
| A management scope selects mailboxes by a recipient filter such as `CustomAttribute1 -eq '...'`. `New-ManagementRoleAssignment -App` takes `-CustomResourceScope`. | [RBAC for Applications](https://learn.microsoft.com/exchange/permissions-exo/application-rbac), [New-ManagementRoleAssignment](https://learn.microsoft.com/powershell/module/exchangepowershell/new-managementroleassignment?view=exchange-ps) |
| `New-ServicePrincipal` takes the IDs from Enterprise applications, not App registrations. | [RBAC for Applications](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#configuration-instructions) |
| "Exclusive management scopes don't restrict app access." | [Limitations](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations) |
| App permission changes take 30 minutes to 2 hours to apply. `Test-ServicePrincipalAuthorization` bypasses that cache. | [Limitations](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations) |
| Entra grants and RBAC grants add up, so a tenant-wide `Mail.Read` in Entra leaves no effective scope. | [FAQ](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations) |
| `Test-ServicePrincipalAuthorization -Resource <mailbox>` reports `InScope` per granted permission. | [Test-ServicePrincipalAuthorization](https://learn.microsoft.com/powershell/module/exchangepowershell/test-serviceprincipalauthorization?view=exchange-ps) |
| `appRoleAssignedTo` on the Microsoft Graph service principal lists every app granted Graph application permissions. | [appRoleAssignedTo](https://learn.microsoft.com/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0) |

## 1. Per business: mailbox, app and scope

Run in Exchange Online PowerShell as the owner's admin, after `Connect-ExchangeOnline`. `<biz>` is the business id.

```powershell
# The shared mailbox, created by hand. Only the owner writes CustomAttribute1, so no agent can move a mailbox into a scope.
Set-Mailbox -Identity "<shared mailbox>" -CustomAttribute1 "theoffice-<biz>"
New-ManagementScope -Name "theoffice-<biz>" -RecipientRestrictionFilter "CustomAttribute1 -eq 'theoffice-<biz>'"

# The business's own Entra app, registered in the Entra admin center with no Graph Mail.* application permission.
New-ServicePrincipal -AppId <application id> -ObjectId <enterprise application object id> -DisplayName "theoffice-<biz>"
New-ManagementRoleAssignment -Name "theoffice-<biz>-read" -Role "Application Mail.Read" -App <application id> -CustomResourceScope "theoffice-<biz>"
New-ManagementRoleAssignment -Name "theoffice-<biz>-send" -Role "Application Mail.Send" -App <application id> -CustomResourceScope "theoffice-<biz>"
```

Do not use an exclusive scope to fence the owner or recovery mailbox: exclusive scopes do not restrict apps. Those mailboxes live outside the tenant.

Write down the time of the last command. That is the last scope change.

## 2. Exchange's own test

Run right away; it bypasses the permission cache. Save one result per mailbox into one JSON object keyed by mailbox.

```powershell
$r = @{}
foreach ($m in "<A mailbox>", "<B mailbox>", "<owner mailbox>", "<recovery mailbox>") {
  $r[$m] = @(Test-ServicePrincipalAuthorization -Identity <application id> -Resource $m | Select-Object RoleName, GrantedPermissions, ScopeType, InScope)
}
$r | ConvertTo-Json -Depth 4 | Set-Content exchange.json
```

A mailbox outside the tenant, such as the owner or recovery mailbox, makes the cmdlet fail. Record its error in place of rows, as `{"error": "<the cmdlet's message>"}`, and the script counts that mailbox as out of scope. A mailbox missing from the file, or with no `Mail.*` rows, fails its check.

## 3. Graph test, at least 2 hours after the last scope change

Get two tokens with the client-credentials flow: one for business A's app, and one for a directory reader that can list service principals. Pass them as environment variables, never on the command line or in a file in the repository.

```sh
M365_TOKEN_APP=... M365_TOKEN_SCAN=... node packages/connectors/m365-mail/isolation.ts \
  --mailbox "<A mailbox>" --deny "<B mailbox>" --deny "<owner mailbox>" --deny "<recovery mailbox>" \
  --last-scope-change "<ISO time from step 1>" --exchange exchange.json
```

The script refuses to run earlier than 2 hours after the scope change (exit 2). It prints one JSON report and exits 0 when every check passes, 1 when one fails, and 3 when Graph throttled or failed. On 1 or 3, hold the business's mail connector and do not move it to `live`.

## Record

Attach to the pull request or the connector's account entry, with no token in it:

- the commands of step 1 as run, with the time of the last one
- `exchange.json`
- the script's JSON report and exit code, and the time it ran
- the Graph app's application ID, and the `principalDisplayName` of any app the scan listed
