# Internal GitLab connector

Build plan [PR-12h](../../../docs/spec/13-build-plan.md#pr-12h-internal-gitlab). The executor's connector to the company's own GitLab at `gitlab.office.internal`, which [`infra/gitlab/`](../../../infra/gitlab/README.md) deploys, as [the internal GitLab](../../../docs/spec/18-venture-infrastructure.md#the-internal-gitlab) and [runners](../../../docs/spec/18-venture-infrastructure.md#runners) describe.

| File | Holds |
|---|---|
| `manifest.json` | the operations: create, read and archive a project; create, list and revoke a project access token; create, list and delete a project runner; list jobs, merge requests and pipelines; read the version. There is no project update, no group token and no runner-enable route, so the executor's `guard` refuses them. |
| `gitlab.ts` | `calls`, which builds each call, and the adapter's `check`, which the executor runs on every request it builds. Every project is addressed by its venture path, `ventures/<business>`, never by number, so each call names one business. |
| `transport.ts` | the HTTPS transport, which trusts the company network's CA and sends the automation token as `PRIVATE-TOKEN` |
| `fake.ts` | a fake GitLab: projects, project and group tokens, runners, branches, merge requests, pipelines, jobs and the runner's job request, with the access rules GitLab documents |
| `gitlab.unit.test.ts` | the Unit tests below |
| `transport.unit.test.ts` | the transport against a local fake server: the URL `urlOf` builds, the vault's secret as `PRIVATE-TOKEN`, an error answer as `GitLabError` with its status and GitLab's `error` code, and a lost answer as `NoResponse` after one request |

## What `check` refuses

- **Visibility.** A project is created with `visibility` exactly `private`, under `ventures/`, for the business of the action. Any other request that carries `visibility` is refused, and the manifest has no route that edits a project, so no project is made public (G-77).
- **Sandbox tokens.** A project access token has scopes within `api`, `read_api`, `read_repository` and `write_repository`, a role no higher than Developer, and an expiry no more than 7 days out. A project token reaches only its project, as GitLab documents, and the fake enforces that, so a sandbox token for one venture cannot read or clone another's.
- **Runners.** A runner is a locked project runner for one project's numeric id. The executor's dispatch in `packages/executor/infra/runners.ts` refuses to start one venture's runner job for another venture's CI job.
- **Business.** A project path that is not a venture path, or that names another business than the action's, is refused.

The adapter's `write` refuses every action: no GitLab action kind exists yet, so nothing writes through the capability path. PR-12e adds venture delivery's actions. Migration `0035_gitlab.sql` lists every GitLab write in `capability_operation`, so each write's `provider.called` row needs its action request, and the executor's `call` refuses them all, since the adapter lists none in `writesWithoutCapability`. The executor's own calls, such as runner dispatch and the version check, go through `packages/executor/infra/send.ts`, which runs the same `requestFor` and `check`.

## Sources

The token rule the fake enforces is the one [the internal GitLab](../../../docs/spec/18-venture-infrastructure.md#the-internal-gitlab) cites from [project access tokens](https://github.com/gitlabhq/gitlabhq/blob/master/doc/user/project/settings/project_access_tokens.md). The routes and fields follow GitLab's REST documentation, which this pull request did not re-read: its one allowed read, of gitlab.com's releases API, answered 403, so the version fixture is shaped from the documented fields. The runbook's live checks confirm them against the real instance. The pages: [project access tokens](https://github.com/gitlabhq/gitlabhq/blob/master/doc/user/project/settings/project_access_tokens.md), [projects API](https://github.com/gitlabhq/gitlabhq/blob/master/doc/api/projects.md), [project access tokens API](https://github.com/gitlabhq/gitlabhq/blob/master/doc/api/project_access_tokens.md), [users API, create a runner](https://github.com/gitlabhq/gitlabhq/blob/master/doc/api/users.md), and [releases API](https://github.com/gitlabhq/gitlabhq/blob/master/doc/api/releases/_index.md).

## Operator steps

The automation token, the CA, and every live check are in [`docs/runbooks/gitlab.md`](../../../docs/runbooks/gitlab.md).

## The library group's tags

Build plan [PR-13a](../../../docs/spec/13-build-plan.md#pr-13a-company-library) appends four operations to the manifest: `library.tags.get`, `library.tags.create`, `library.protected_tags.create` and `library.protected_tags.get`, which reads one protection by the tag's name, so no read depends on the paginated list, as [design and code](../../../docs/spec/19-company-library.md#design-and-code) describes. A design or code item is the project `library/<slug>`, and each version is the tag `v<version>`.

- **Its own token.** The executor sends these with the `library` group's own group access token, `platform/gitlab-library-token`, appended to the manifest's secrets. It has the Maintainer role, which protecting a tag needs, and the `api` scope only. It reaches no venture project, and the automation token reaches no library project, so neither group's calls can touch the other's. The executor's capability path sends a connector's first secret, the automation token, so the library calls go only through `packages/executor/library/tags.ts` with `send.ts`'s `direct`.
- **What `check` refuses.** Any tag or protected-tag request outside `library/<slug>`, any method but GET and POST, so no tag or protection is ever deleted, a tag that is not `v<semver>`, a tag made from anything but a commit id, and a protection with any `create_access_level` but 0. A library path in any other call fails the venture path rule above.
- **Moves.** `tags.ts` reads the tag first and refuses `tag_exists` when it points at another commit. A create that GitLab answers with 400 or 405, which its tags API page gives for an existing tag, is read again, so a tag another publisher made after the read is protected at the same commit or refused at another. It reads the tag's protection by name: none is created, and an existing one stands only when its one rule is access level 0 with no user, group or deploy key (`weak_protection` otherwise, for the operator to fix). GitLab refuses the same move again: the fake answers a create of an existing tag with 400, and a tag protected with Allowed to create set to No one cannot be pushed over, deleted by a push, or deleted through the API. A Maintainer can still unprotect a tag in GitLab, and the manifest lists no such route.
- **The fake.** `fake.ts` keeps a `library` group with its own token, each library project's commits, branch heads, tags and protections, and refuses as GitLab does. It pages the protected-tag list 20 at a time, as GitLab does, and serves one protection by name. `libraryProject` stands in for the operator or a sandbox making a project, since no call creates one, and `pushTag` and `cloneTag` stand in for `git push` and `git clone --branch`.
- **Sources.** [Protected tags](https://github.com/gitlabhq/gitlabhq/blob/master/doc/user/project/protected_tags.md) and the [protected tags API](https://github.com/gitlabhq/gitlabhq/blob/master/doc/api/protected_tags.md), read on 12 December 2026: protection prevents an update or a deletion, deleting a protected tag needs the Maintainer role and a place in its Allowed to create list, and `create_access_level` 0 is No access.
- **Operator steps.** Create the `library` group and its token, as [the runbook](../../../docs/runbooks/gitlab.md#the-library-group) says. The executor's tests prove the rest against the fake: `packages/executor/library/tags.unit.test.ts`.
