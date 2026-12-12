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

- **Visibility.** A project is created with `visibility` exactly `private`, under `ventures/`, for the business of the action. Any other request that carries `visibility` is refused, and the manifest's one project edit, `projects.update` (build plan PR-12e), may set only `ci_pipeline_variables_minimum_override_role` to `no_one_allowed` with `restrict_user_defined_variables` on, so no project is made public (G-77).
- **Sandbox tokens.** A project access token has scopes within `api`, `read_api`, `read_repository` and `write_repository`, a role no higher than Developer, and an expiry no more than 7 days out. A project token reaches only its project, as GitLab documents, and the fake enforces that, so a sandbox token for one venture cannot read or clone another's.
- **Runners.** A runner is a locked project runner for one project's numeric id. The executor's dispatch in `packages/executor/infra/runners.ts` refuses to start one venture's runner job for another venture's CI job.
- **Business.** A project path that is not a venture path, or that names another business than the action's, is refused.

The adapter's `write` refuses every action: no GitLab action kind exists yet, so nothing writes through the capability path. PR-12e adds venture delivery's actions. Migration `0035_gitlab.sql` lists every GitLab write in `capability_operation`, so each write's `provider.called` row needs its action request, and the executor's `call` refuses them all, since the adapter lists none in `writesWithoutCapability`. The executor's own calls, such as runner dispatch and the version check, go through `packages/executor/infra/send.ts`, which runs the same `requestFor` and `check`.

## Sources

The token rule the fake enforces is the one [the internal GitLab](../../../docs/spec/18-venture-infrastructure.md#the-internal-gitlab) cites from [project access tokens](https://github.com/gitlabhq/gitlabhq/blob/master/doc/user/project/settings/project_access_tokens.md). The routes and fields follow GitLab's REST documentation, which this pull request did not re-read: its one allowed read, of gitlab.com's releases API, answered 403, so the version fixture is shaped from the documented fields. The runbook's live checks confirm them against the real instance. The pages: [project access tokens](https://github.com/gitlabhq/gitlabhq/blob/master/doc/user/project/settings/project_access_tokens.md), [projects API](https://github.com/gitlabhq/gitlabhq/blob/master/doc/api/projects.md), [project access tokens API](https://github.com/gitlabhq/gitlabhq/blob/master/doc/api/project_access_tokens.md), [users API, create a runner](https://github.com/gitlabhq/gitlabhq/blob/master/doc/api/users.md), and [releases API](https://github.com/gitlabhq/gitlabhq/blob/master/doc/api/releases/_index.md).

## Operator steps

The automation token, the CA, and every live check are in [`docs/runbooks/gitlab.md`](../../../docs/runbooks/gitlab.md).
