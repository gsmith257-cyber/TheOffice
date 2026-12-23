# Developer, designer and QA sandboxes

A developer, designer or QA session has file and shell tools, so it runs apart from the runner, on the [sandbox host](../../../docs/spec/16-objectives-and-delivery.md#the-sandbox) (G-77 and G-80). It works in a clone of its venture's project on the [internal GitLab](../../../docs/spec/18-venture-infrastructure.md#the-internal-gitlab), with an access token for that project alone.

| File | Does |
|---|---|
| `host.ts` | the host's process: opens one session for the runner, passes on each line it prints and each call it makes, and ends with it. Its header lists its routes and its env. |
| `client.ts` | `sandboxAt`, the runner's side: opens a session on the host, reads its output, carries its `/tool` and `/hook` calls to control, and ends it. A line or an answer lost on the way is asked for again. |
| `sandbox.ts` | `openSandbox` and `checkSandbox`: a sandbox's settings and its token. It refuses another venture's project, a token minted on another project or expiring outside the next seven days, any setting outside the allowed env, a `GITLAB_HOST` other than the internal GitLab, and impeccable without its switches or with another engine |
| `library.ts` | the command a session runs to write a library item's files into its folder: `node "$OFFICE_LIBRARY" <lib_ id> <version> [folder]` |
| `host-fixture.ts` | a real host on a free port, which starts again after each session as Azure does. The tests and the nightly rehearsal use it. |

impeccable runs with `IMPECCABLE_LIVE_COPY_AGENT=off`, `DO_NOT_TRACK=1`, `IMPECCABLE_NO_TELEMETRY=1` and `IMPECCABLE_NO_UPDATE_CHECK=1`, from the engine in [the runner's image](../../../images/README.md#the-runner-image). With no network at all, `detect --json` over `rehearsal/checks/site/` exited 0 on 12 December 2026. `concept-seed` was not run.

## What a session can and cannot reach

- It cannot reach the database, control, the internal key or another app: the host holds no login or key for them, and [its subnet](../../../infra/gitlab/README.md) has no route to them.
- It cannot meet an earlier session: the host ends after each one, and its container starts again with a clean file system.
- It can read the plan accounts' logins, the API keys agents run on, the host's own key and its project token, because it runs as the host's user.
- It can send data to any HTTPS address. A network security group filters by address and port, not by name.

## Live steps (operator)

[First pilot, step 6](../../../docs/runbooks/first-pilot.md) deploys the app and checks it with a fixture venture.

## Test

`pnpm --filter @theoffice/runner test` runs `sandbox.unit.test.ts` and `host.unit.test.ts`, which starts real hosts with the fake CLI and clones from a git server that serves the fake GitLab's projects over HTTP. `runner.db.test.ts` runs sandboxed runs through a host.
