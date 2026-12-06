# Microsoft 365 mail: bootstrap and the isolation test

The owner, or the operator acting for the owner, runs steps 1 to 3 once per business at launch, after every scope change, and weekly ([security](../spec/07-security.md#microsoft-365-isolation), gate G-27), and step 4 once per business at launch. Builders never run it: it needs the real tenant. Builders prove the scripts against a fake Graph and fake Exchange output in [`isolation.unit.test.ts`](../../packages/connectors/m365-mail/isolation.unit.test.ts) and [`live-reply.unit.test.ts`](../../packages/connectors/m365-mail/live-reply.unit.test.ts).

Every Microsoft behavior below was read on Microsoft Learn through the Microsoft Learn MCP server, on 1 December 2026, the reply rows on 4 December 2026 and the `createReply` request body row on 6 December 2026, the token, scan-permission, Exchange Online and RBAC inventory rows on 5 December 2026, and the Inbox rule, Entra role, escalating permission, `Get-Recipient`, role-assignable group and PIM eligibility rows on 6 December 2026.

| Behavior | Source |
|---|---|
| A management scope selects mailboxes by a recipient filter such as `CustomAttribute1 -eq '...'`. `New-ManagementRoleAssignment -App` takes `-CustomResourceScope`. | [RBAC for Applications](https://learn.microsoft.com/exchange/permissions-exo/application-rbac), [New-ManagementRoleAssignment](https://learn.microsoft.com/powershell/module/exchangepowershell/new-managementroleassignment?view=exchange-ps) |
| `New-ServicePrincipal` takes the IDs from Enterprise applications, not App registrations. | [RBAC for Applications](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#configuration-instructions) |
| "Exclusive management scopes don't restrict app access." | [Limitations](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations) |
| App permission changes take 30 minutes to 2 hours to apply. `Test-ServicePrincipalAuthorization` bypasses that cache. | [Limitations](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations) |
| Entra grants and RBAC grants add up, so a tenant-wide `Mail.Read` in Entra leaves no effective scope. The roles that read mail include `Mail.*`, `Mail-Advanced.ReadWrite.All`, `MailboxItem.*` and `EWS.AccessAsApp`. | [FAQ](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations), [Supported Application Roles](https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations) |
| Graph v1.0's `createReply` page says "This method doesn't require a request body" and documents no parameter that sets other properties of the draft; only the beta page's `message` takes "any writeable properties". So the connector calls `createReply` with no body and stamps the key with the draft update, which can create an extended property on an existing message. A draft whose `createReply` answer was lost carries no key. | [createReply (v1.0)](https://learn.microsoft.com/graph/api/message-createreply?view=graph-rest-1.0), [createReply (beta)](https://learn.microsoft.com/graph/api/message-createreply?view=graph-rest-beta), [Create single-value extended property](https://learn.microsoft.com/graph/api/singlevaluelegacyextendedproperty-post-singlevalueextendedproperties?view=graph-rest-1.0) |
| A one-call reply goes to the original's `replyTo` when it has one, and a `toRecipients` in the call adds recipients. So the connector replies with a draft: `createReply` (201, the draft), an update of every recipient field (200, needs `Mail.ReadWrite`), then `send` (202, no body), which saves the reply in Sent Items. | [reply](https://learn.microsoft.com/graph/api/message-reply?view=graph-rest-1.0), [createReply](https://learn.microsoft.com/graph/api/message-createreply?view=graph-rest-1.0), [Update message](https://learn.microsoft.com/graph/api/message-update?view=graph-rest-1.0), [send](https://learn.microsoft.com/graph/api/message-send?view=graph-rest-1.0) |
| A `$filter` on `singleValueExtendedProperties` finds a message by an extended property's value. Learn gives no time for a sent message to reach Sent Items. | [Get singleValueLegacyExtendedProperty](https://learn.microsoft.com/graph/api/singlevaluelegacyextendedproperty-get?view=graph-rest-1.0) |
| `Test-ServicePrincipalAuthorization -Resource <mailbox>` reports, per granted permission, `RoleName`, `GrantedPermissions`, `AllowedResourceScope`, `ScopeType` and `InScope`. An unscoped grant has `ScopeType` `Organization`. `-Identity` takes an app's AppId. | [Test-ServicePrincipalAuthorization](https://learn.microsoft.com/powershell/module/exchangepowershell/test-serviceprincipalauthorization?view=exchange-ps) |
| RBAC for Applications grants "are independent of the unscoped grants in Microsoft Entra ID", so the Graph scan cannot see them, and an app given `Application Mail.Read` with no scope reads every mailbox. Application roles can only be assigned to service principals. `Get-ServicePrincipal` lists them with `AppId`, `ObjectId` and `DisplayName`. A role assignment shows `Name`, `Role`, `RoleAssigneeName` and `RoleAssigneeType` `ServicePrincipal`, and a scope shows its `RecipientFilter` as written (Example One). | [RBAC for Applications](https://learn.microsoft.com/exchange/permissions-exo/application-rbac), [Get-ManagementScope](https://learn.microsoft.com/powershell/module/exchangepowershell/get-managementscope?view=exchange-ps), [Get-ManagementRoleAssignment](https://learn.microsoft.com/powershell/module/exchangepowershell/get-managementroleassignment?view=exchange-ps), [Get-ServicePrincipal](https://learn.microsoft.com/powershell/module/exchangepowershell/get-serviceprincipal?view=exchange-ps) |
| `Get-Recipient -RecipientPreviewFilter <filter>` lists the recipients a filter selects. "In cloud environments, to return Microsoft 365 Groups, you need to use the RecipientTypeDetails parameter with the value GroupMailbox", so step 2 runs it twice. | [Get-Recipient](https://learn.microsoft.com/powershell/module/exchangepowershell/get-recipient?view=exchange-ps) |
| Creating an Inbox rule, which can forward every message, takes `MailboxSettings.ReadWrite`, so a tenant-wide `MailboxSettings.ReadWrite` reads mail. | [Create rule](https://learn.microsoft.com/graph/api/mailfolder-post-messagerules?view=graph-rest-1.0) |
| `appRoleAssignedTo` on a resource's service principal lists every app granted its application permissions. Its least privileged application permission is `Application.Read.All`. | [appRoleAssignedTo](https://learn.microsoft.com/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0) |
| EWS's `full_access_as_app` is an application permission of the Office 365 Exchange Online resource, application id `00000002-0000-0ff1-ce00-000000000000`, not of Microsoft Graph. EWS in Exchange Online retires completely in April 2027. | [Authenticate an EWS application](https://learn.microsoft.com/exchange/client-developer/exchange-web-services/how-to-authenticate-an-ews-application-by-using-oauth), [Application Access Policies](https://learn.microsoft.com/exchange/permissions-exo/application-access-policies), [Exchange Online cross-tenant authentication](https://learn.microsoft.com/power-platform/admin/connect-exchange-online-server-profile-oauth) |
| Some application roles can give their app a role that reads mail, or let it act as an app that has one. `Exchange.ManageAsApp` (`dc50a0fb-09a3-484d-be87-e023b12c6440`), on Office 365 Exchange Online, lets an app with an Exchange admin role run Exchange's admin cmdlets. On Microsoft Graph, permissions "that allow granting authorization" (`AppRoleAssignment.ReadWrite.All`, `RoleManagement.ReadWrite.Directory`, the role and app role assignment and eligibility schedules), "that allow managing credentials" (`Application.ReadWrite.All`, and `Application.ReadWrite.OwnedBy` on the apps it owns), `DelegatedPermissionGrant.ReadWrite.All`, and `RoleManagement.ReadWrite.Exchange`, which creates Exchange role assignments and management scopes. The reference also names `EntitlementManagement.ReadWrite.All` among those "that allow granting authorization": its access packages carry Entra role and app role assignments. `Directory.ReadWrite.All` writes the directory as a whole. `isolation.ts` adds every other application permission there that adds credentials to an app (the agent identity blueprint ones, per Add password), assigns roles or app roles (the PIM ones for directory roles, app roles and groups, and `RoleManagement-Authorization.ReadWrite.All`), or grants consent (`ConsentRequest.ReadWrite.All`, `Policy.ReadWrite.PermissionGrant`), each with its id. | [App-only authentication](https://learn.microsoft.com/powershell/exchange/app-only-auth-powershell-v2), [Exchange Online with a managed identity](https://learn.microsoft.com/powershell/exchange/connect-exo-powershell-managed-identity?view=exchange-ps), [Graph permissions reference](https://learn.microsoft.com/graph/permissions-reference), [agentIdentityBlueprint: addPassword](https://learn.microsoft.com/graph/api/agentidentityblueprint-addpassword?view=graph-rest-1.0) |
| A service principal can hold Entra roles. `roleManagement/directory/roleAssignments` and `roleDefinitions` list them, with `RoleManagement.Read.Directory`, and `GET /servicePrincipals/{id}` reads an assignee with `Application.Read.All`. The built-in roles page gives each role's template id and actions: Exchange Administrator administers Exchange, Exchange Recipient Administrator writes recipients' attributes, and the other roles `isolation.ts` lists add credentials to an app, assign roles or app roles, grant consent, or reset any admin's sign-in. | [List unifiedRoleAssignments](https://learn.microsoft.com/graph/api/rbacapplication-list-roleassignments?view=graph-rest-1.0), [List unifiedRoleDefinitions](https://learn.microsoft.com/graph/api/rbacapplication-list-roledefinitions?view=graph-rest-1.0), [Get servicePrincipal](https://learn.microsoft.com/graph/api/serviceprincipal-get?view=graph-rest-1.0), [Entra built-in roles](https://learn.microsoft.com/entra/identity/role-based-access-control/permissions-reference) |
| The same reference, read 6 December 2026, names more permissions that let an app give itself such a role or take over an account that holds one, and `isolation.ts` lists each with its id: `DelegatedAdminRelationship.ReadWrite.All`, which manages delegated admin relationships and their role assignments; `RoleManagementPolicy.ReadWrite.Directory`, `.AzureADGroup` and `.EntraAppRole`, which rewrite the PIM policies that guard activation; `User-PasswordProfile.ReadWrite.All`, which resets any user's password, and `UserAuthenticationMethod.ReadWrite.All` and every `UserAuthMethod-*.ReadWrite.All`, which write users' sign-in methods; and the `TeamsAppInstallation` permissions that manage resource-specific consent grants (`ReadWriteAndConsent`, `ReadWriteAndConsentSelf` and `ManageSelected`, for chats, teams and users). Learn's list of resource-specific consent permissions holds none that reads mail, so those count because they grant consent. | [Graph permissions reference](https://learn.microsoft.com/graph/permissions-reference), [Update user](https://learn.microsoft.com/graph/api/user-update?view=graph-rest-1.0) |
| Only a role-assignable group (`isAssignableToRole`) can hold an Entra role, its members hold the role, and groups cannot be nested in one. Managing its members takes `RoleManagement.ReadWrite.Directory`, "The *Group.ReadWrite.All* permission won't work", but its owners can manage it. So in a tenant with a role-assignable group the scan also fails on `Group.ReadWrite.All` and `GroupMember.ReadWrite.All`. `GET /groups?$filter=isAssignableToRole eq true` lists them, and `Group.ReadBasic.All` is the least privileged read permission List groups names (its only lesser one writes). `GET /groups/{id}/members` lists a group's members with `Group.ReadBasic.All`, takes no query parameter without advanced query headers, and needs `Member.Read.Hidden` for a group with hidden membership. | [Use groups to manage role assignments](https://learn.microsoft.com/entra/identity/role-based-access-control/groups-concept), [group resource](https://learn.microsoft.com/graph/api/resources/group?view=graph-rest-1.0), [List groups](https://learn.microsoft.com/graph/api/group-list?view=graph-rest-1.0), [List group members](https://learn.microsoft.com/graph/api/group-list-members?view=graph-rest-1.0), [Add members](https://learn.microsoft.com/graph/api/group-post-members?view=graph-rest-1.0) |
| `roleManagement/directory/roleEligibilitySchedules` lists who is eligible in PIM to activate an Entra role. `RoleManagement.Read.Directory`, which the scan app already holds, reads it; `RoleEligibilitySchedule.Read.Directory` is its least privileged permission and adds nothing the scan lacks. | [List roleEligibilitySchedules](https://learn.microsoft.com/graph/api/rbacapplication-list-roleeligibilityschedules?view=graph-rest-1.0) |
| An app gets a token with the client-credentials grant: a POST to `https://login.microsoftonline.com/<tenant id>/oauth2/v2.0/token` with `client_id`, `client_secret`, `scope=https://graph.microsoft.com/.default` and `grant_type=client_credentials`. | [Client credentials flow](https://learn.microsoft.com/entra/identity-platform/v2-oauth2-client-creds-grant-flow) |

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

Run right away; it bypasses the permission cache. This step only exports what the cmdlets return, as one file, and decides nothing: every role assignment, every service principal Exchange RBAC for Applications knows, every management scope, the recipients `theoffice-<biz>` selects, and each service principal's `Test-ServicePrincipalAuthorization` result against each of the four mailboxes, or the cmdlet's error message in its place. Exchange's grants add to Entra's and the Graph scan in step 3 cannot see them, so this is how the isolation test finds another app given `Application Mail.Read` with no scope, or with a scope that holds A's mailbox. The owner and recovery mailboxes are outside the tenant, so the cmdlet fails for them.

```powershell
$boxes = "<A mailbox>", "<B mailbox>", "<owner mailbox>", "<recovery mailbox>"
$filter = (Get-ManagementScope "theoffice-<biz>").RecipientFilter
$sps = @(Get-ServicePrincipal)
[ordered]@{
  assignments = @(Get-ManagementRoleAssignment)
  principals = $sps
  scopes = @(Get-ManagementScope)
  recipients = @(Get-Recipient -RecipientPreviewFilter $filter -ResultSize Unlimited) + @(Get-Recipient -RecipientTypeDetails GroupMailbox -RecipientPreviewFilter $filter -ResultSize Unlimited)
  tests = @(foreach ($p in $sps) { foreach ($m in $boxes) {
    $t = [ordered]@{ AppId = $p.AppId; Resource = $m; Rows = @(); Error = "" }
    try { $t.Rows = @(Test-ServicePrincipalAuthorization -Identity $p.AppId -Resource $m -ErrorAction Stop) } catch { $t.Error = $_.Exception.Message }
    $t
  } })
} | ConvertTo-Json -Depth 6 -EnumsAsStrings | Set-Content exchange.json
```

Run it in PowerShell 7, which has `-EnumsAsStrings`: Windows PowerShell 5.1's `ConvertTo-Json` wraps arrays in an object, and the script in step 3 then fails every RBAC check ([ConvertTo-Json](https://learn.microsoft.com/powershell/module/microsoft.powershell.utility/convertto-json?view=powershell-7.6), read 6 December 2026). Builders have no PowerShell, so this export is the one part of the isolation test no builder has run; the decisions below are tested in [`isolation.unit.test.ts`](../../packages/connectors/m365-mail/isolation.unit.test.ts) against the property names Learn's tables show, which are not JSON. If step 3 reports a check the tenant should pass, attach `exchange.json` to the pull request so the parser can be fixed.

The script in step 3 makes every decision from that file. A's app's test against a mailbox in the tenant (`--deny`) must have mail roles, each out of scope, and an error fails it, so a mistyped address cannot pass. Its test against a mailbox outside the tenant (`--outside`) must have a non-empty error. A mailbox missing from the file fails its check. A role assignment counts as an app's when its assignee type is `ServicePrincipal` or its role is an application role, in any letter case, and a role group's assignments are ignored. Every app that holds such an assignment must have been tested and hold only application roles; no app but A's may read A's mailbox or hold a mail role over the whole organization, or through a scope type the file does not spell as `CustomRecipientScope` or `AdministrativeUnit`, and `MailboxSettings.ReadWrite` counts as one, A's own app included; A's app must read mail only through `theoffice-<biz>`; and that scope's filter must be step 1's and the recipients it selects must be A's mailbox alone. An app whose test against A's mailbox errored, or is missing, leaves the result unknown.

## 3. Graph test, at least 2 hours after the last scope change

Two apps need a token. Business A's app is the one from step 1. The scan app is a separate Entra app registration whose only permissions are the Microsoft Graph application permissions `Application.Read.All`, `RoleManagement.Read.Directory`, `Group.ReadBasic.All` and `Member.Read.Hidden`, with admin consent; the scan lists which apps hold a grant on Microsoft Graph and on Office 365 Exchange Online, the role-assignable groups and their members, and which service principals hold or are eligible for an Entra role, and needs nothing more. All four only read. Run this in bash from the repository root. Each `token` call prompts for that app's client secret, which is not echoed and reaches neither the command line nor a file:

```sh
token() { read -rsp "client secret for $2: " s; echo >&2; printf %s "$s" | curl -sS --fail-with-body "https://login.microsoftonline.com/$1/oauth2/v2.0/token" --data-urlencode "client_id=$2" --data-urlencode client_secret@- --data-urlencode scope=https://graph.microsoft.com/.default --data-urlencode grant_type=client_credentials | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).access_token)'; }
export M365_TOKEN_APP=$(token "<tenant id>" "<A application id>")
export M365_TOKEN_SCAN=$(token "<tenant id>" "<scan application id>")
```

Then, in the same shell:

```sh
node packages/connectors/m365-mail/isolation.ts \
  --mailbox "<A mailbox>" --deny "<B mailbox>" --outside "<owner mailbox>" --outside "<recovery mailbox>" \
  --last-scope-change "<ISO time from step 1>" --exchange exchange.json \
  --app "<A application id>" --scope "theoffice-<biz>"
```

The script refuses to run earlier than 2 hours after the scope change, or without step 2's file (exit 2). It prints one JSON report and exits 0 when every check passes, 1 when one fails, and 3 when Graph throttled, failed, or sent a page link to another host, or when `exchange.json` records an app whose Exchange test against A's mailbox errored or is missing. It fails when any app holds a Graph or Exchange Online grant that reads mail, `MailboxSettings.ReadWrite` among them, or one that adds credentials to an app, assigns roles or app roles, or grants consent, and when any service principal holds or is eligible for an Entra role that reads mail or can grant it, or a custom role, directly or as a member of a role-assignable group. In a tenant with a role-assignable group it also fails on `Group.ReadWrite.All` and `GroupMember.ReadWrite.All`. On 1 or 3, hold the business's mail connector and do not move it to `live`.

## 4. Live reply test, once per business at launch

This proves in the real tenant that a reply reaches only its resolved recipient, measures how long a sent reply takes to reach Sent Items, and proves that `sent.lookup` finds it by the key's extended property (gate G-16).

1. From an address outside the tenant that you read, `<sender>`, send a mail to A's shared mailbox with a `Reply-To` header naming a second address you read, `<reply-to>`. Most clients set it under the message's options.
2. Find the test mail's Graph id with A's app token, in the shell of step 3, which holds `M365_TOKEN_APP`. Take the `id` of the message whose `subject` is the test mail's, and check that its `replyTo` names `<reply-to>`:

```sh
printf 'Authorization: Bearer %s\n' "$M365_TOKEN_APP" | curl -sS --fail-with-body -H @- -G "https://graph.microsoft.com/v1.0/users/<A mailbox>/mailFolders/inbox/messages" --data-urlencode '$top=5' --data-urlencode '$select=id,subject,from,replyTo'
```

3. Run the reply with a fresh key, in the same shell:

```sh
node packages/connectors/m365-mail/live-reply.ts \
  --mailbox "<A mailbox>" --message "<graph id>" --to "<sender>" --key "live-<biz>-<yyyymmdd>"
```

It makes the connector's own calls, checks right after the draft update that the draft carries the key (so the executor can find and delete a draft it did not send), then looks the reply up in Sent Items every 15 seconds. A run that stops before the send deletes every draft that carries its key, and its own draft by id. It exits 0 when the Sent Items copy, found by its key, went to `<sender>` alone, and 1 when it went to anyone else, did not land within the manifest's `retry.max_landing_seconds` (3600), or a call failed or was refused, which the report's `error` names. An `error` that says Graph kept the key on no draft means the tenant dropped the update's stamp: hold the business's connector and report it. The reply connector stays held until this test exits 0 on the business's tenant, because without the stamp neither `sent.lookup` nor the executor's draft cleanup finds the reply, and the executor deletes no draft that does not show the key.

4. Check both inboxes: `<sender>` has exactly one reply, and `<reply-to>` has none.
5. If `found_after_seconds` is more than a tenth of 3600, raise `retry.max_landing_seconds` in `manifest.json` to at least ten times the measured time, in a pull request that records the run.

## Record

Attach to the pull request or the connector's account entry, with no token in it:

- the commands of step 1 as run, with the time of the last one
- `exchange.json`
- the isolation script's JSON report and exit code, and the time it ran
- the business app's and the scan app's application IDs, and the `principalDisplayName` of any app the scan listed
- at launch: the live reply script's JSON report and exit code, `found_after_seconds`, and what each of the two inboxes received
