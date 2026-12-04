# Microsoft 365 mail: bootstrap and the isolation test

The owner, or the operator acting for the owner, runs steps 1 to 3 once per business at launch, after every scope change, and weekly ([security](../spec/07-security.md#microsoft-365-isolation), gate G-27), and step 4 once per business at launch. Builders never run it: it needs the real tenant. Builders prove the scripts against a fake Graph and fake Exchange output in [`isolation.unit.test.ts`](../../packages/connectors/m365-mail/isolation.unit.test.ts) and [`live-reply.unit.test.ts`](../../packages/connectors/m365-mail/live-reply.unit.test.ts).

Every Microsoft behavior below was read on Microsoft Learn through the Microsoft Learn MCP server, on 1 December 2026, and the reply rows on 4 December 2026.

| Behavior | Source |
|---|---|
| A management scope selects mailboxes by a recipient filter such as `CustomAttribute1 -eq '...'`. `New-ManagementRoleAssignment -App` takes `-CustomResourceScope`. | [RBAC for Applications](https://learn.microsoft.com/exchange/permissions-exo/application-rbac), [New-ManagementRoleAssignment](https://learn.microsoft.com/powershell/module/exchangepowershell/new-managementroleassignment?view=exchange-ps) |
| `New-ServicePrincipal` takes the IDs from Enterprise applications, not App registrations. | [RBAC for Applications](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#configuration-instructions) |
| "Exclusive management scopes don't restrict app access." | [Limitations](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations) |
| App permission changes take 30 minutes to 2 hours to apply. `Test-ServicePrincipalAuthorization` bypasses that cache. | [Limitations](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations) |
| Entra grants and RBAC grants add up, so a tenant-wide `Mail.Read` in Entra leaves no effective scope. The roles that read mail include `Mail.*`, `Mail-Advanced.ReadWrite.All`, `MailboxItem.*` and `EWS.AccessAsApp`. | [FAQ](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations), [Supported Application Roles](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations) |
| A one-call reply goes to the original's `replyTo` when it has one, and a `toRecipients` in the call adds recipients. So the connector replies with a draft: `createReply` (201, the draft), an update of every recipient field (200, needs `Mail.ReadWrite`), then `send` (202, no body), which saves the reply in Sent Items. | [reply](https://learn.microsoft.com/graph/api/message-reply?view=graph-rest-1.0), [createReply](https://learn.microsoft.com/graph/api/message-createreply?view=graph-rest-1.0), [Update message](https://learn.microsoft.com/graph/api/message-update?view=graph-rest-1.0), [send](https://learn.microsoft.com/graph/api/message-send?view=graph-rest-1.0) |
| A `$filter` on `singleValueExtendedProperties` finds a message by an extended property's value. Learn gives no time for a sent message to reach Sent Items. | [Get singleValueLegacyExtendedProperty](https://learn.microsoft.com/graph/api/singlevaluelegacyextendedproperty-get?view=graph-rest-1.0) |
| `Test-ServicePrincipalAuthorization -Resource <mailbox>` reports `InScope` per granted permission. | [Test-ServicePrincipalAuthorization](https://learn.microsoft.com/powershell/module/exchangepowershell/test-serviceprincipalauthorization?view=exchange-ps) |
| `appRoleAssignedTo` on the Microsoft Graph service principal lists every app granted Graph application permissions. | [appRoleAssignedTo](https://learn.microsoft.com/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0) |

## 1. Per business: mailbox, app and scope

Run in Exchange Online PowerShell as the owner's admin, after `Connect-ExchangeOnline`. `<biz>` is the business id.

```powershell
# The shared mailbox, created by hand. Only the owner writes CustomAttribute1, so no agent can move a mailbox into a scope.
Set-Mailbox -Identity "<shared mailbox>" -CustomAttribute1 "theoffice-<biz>"
New-ManagementScope -Name "theoffice-<biz>" -RecipientRestrictionFilter "CustomAttribute1 -eq 'theoffice-<biz>'"

# The business's own Entra app, registered in the Entra admin center with no Graph application permission that reads mail.
New-ServicePrincipal -AppId <application id> -ObjectId <enterprise application object id> -DisplayName "theoffice-<biz>"
New-ManagementRoleAssignment -Name "theoffice-<biz>-readwrite" -Role "Application Mail.ReadWrite" -App <application id> -CustomResourceScope "theoffice-<biz>"
New-ManagementRoleAssignment -Name "theoffice-<biz>-send" -Role "Application Mail.Send" -App <application id> -CustomResourceScope "theoffice-<biz>"
```

Do not use an exclusive scope to fence the owner or recovery mailbox: exclusive scopes do not restrict apps. Those mailboxes live outside the tenant.

Write down the time of the last command. That is the last scope change.

## 2. Exchange's own test

Run right away; it bypasses the permission cache. The loop saves one result per mailbox into one JSON object keyed by mailbox. The owner and recovery mailboxes are outside the tenant, so the cmdlet fails for them, and the loop records its message in place of rows.

```powershell
$app = "<application id>"
$r = @{}
foreach ($m in "<A mailbox>", "<B mailbox>", "<owner mailbox>", "<recovery mailbox>") {
  try {
    $r[$m] = @(Test-ServicePrincipalAuthorization -Identity $app -Resource $m -ErrorAction Stop | Select-Object RoleName, GrantedPermissions, ScopeType, InScope)
  } catch {
    $r[$m] = @{ error = $_.Exception.Message }
  }
}
$r | ConvertTo-Json -Depth 4 | Set-Content exchange.json
```

The script in step 3 reads this file as written. A mailbox in the tenant (`--deny`) must have mail roles, each out of scope, and an error fails it, so a mistyped address cannot pass. A mailbox outside the tenant (`--outside`) must have a non-empty error. A mailbox missing from the file fails its check.

## 3. Graph test, at least 2 hours after the last scope change

Get two tokens with the client-credentials flow: one for business A's app, and one for a directory reader that can list service principals. Pass them as environment variables, never on the command line or in a file in the repository.

```sh
M365_TOKEN_APP=... M365_TOKEN_SCAN=... node packages/connectors/m365-mail/isolation.ts \
  --mailbox "<A mailbox>" --deny "<B mailbox>" --outside "<owner mailbox>" --outside "<recovery mailbox>" \
  --last-scope-change "<ISO time from step 1>" --exchange exchange.json
```

The script refuses to run earlier than 2 hours after the scope change (exit 2). It prints one JSON report and exits 0 when every check passes, 1 when one fails, and 3 when Graph throttled, failed, or sent a page link to another host. On 1 or 3, hold the business's mail connector and do not move it to `live`.

## 4. Live reply test, once per business at launch

This proves in the real tenant that a reply reaches only its resolved recipient, measures how long a sent reply takes to reach Sent Items, and proves that `sent.lookup` finds it by the key's extended property (gate G-16).

1. From an address outside the tenant that you read, `<sender>`, send a mail to A's shared mailbox with a `Reply-To` header naming a second address you read, `<reply-to>`. Most clients set it under the message's options.
2. Find the test mail's Graph id with A's app token: `GET https://graph.microsoft.com/v1.0/users/<A mailbox>/mailFolders/inbox/messages?$top=5&$select=id,subject,replyTo`. Check that `replyTo` names `<reply-to>`.
3. Run the reply with a fresh key:

```sh
M365_TOKEN_APP=... node packages/connectors/m365-mail/live-reply.ts \
  --mailbox "<A mailbox>" --message "<graph id>" --to "<sender>" --key "live-<biz>-<yyyymmdd>"
```

It makes the connector's own calls, then looks the reply up in Sent Items every 15 seconds. It exits 0 when the Sent Items copy, found by its key, went to `<sender>` alone, and 1 when it went to anyone else or did not land within the manifest's `retry.max_landing_seconds` (3600).

4. Check both inboxes: `<sender>` has exactly one reply, and `<reply-to>` has none.
5. If `found_after_seconds` is more than a tenth of 3600, raise `retry.max_landing_seconds` in `manifest.json` to at least ten times the measured time, in a pull request that records the run.

## Record

Attach to the pull request or the connector's account entry, with no token in it:

- the commands of step 1 as run, with the time of the last one
- `exchange.json`
- the isolation script's JSON report and exit code, and the time it ran
- the Graph app's application ID, and the `principalDisplayName` of any app the scan listed
- at launch: the live reply script's JSON report and exit code, `found_after_seconds`, and what each of the two inboxes received
