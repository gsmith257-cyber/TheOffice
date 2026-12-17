# Developer, designer and QA sandboxes

Build plan PR-12e. A sandbox holds one venture's repository on the [internal GitLab](../../../docs/spec/18-venture-infrastructure.md#the-internal-gitlab) and a project access token minted on that project alone, with file and shell tools there and no other credential ([development](../../../docs/spec/16-objectives-and-delivery.md#development), G-77 and G-80).

| File | Does |
|---|---|
| `sandbox.ts` | `checkSandbox`: refuses another venture's project, a token minted on another project or expiring outside the next seven days, any setting outside the allowed env, a host other than the GitLab in the egress list or in `GITLAB_HOST`, tools other than file and shell, impeccable without its switches, and an input that is not a library item's files mounted read-only at `/inputs/library/<slug>@v<version>`. An input's slug, tag and commit id follow the library's rules, and each file's path is relative, with no empty, `.` or `..` segment and no backslash, `%` or NUL, by the GitLab connector's `isLibraryProject`, `isTag` and `COMMIT`, and the library's `isFilePath` in `packages/core/library`. The executor reads those files with `packages/executor/library/tags.ts`'s `fetch`, so the sandbox holds no library token |
| `designer.image.json`, `image.ts` | the designer image as a build definition: pstack and impeccable at the commits `roles/third-party.json` pins, the engine with its SHA-256 from `engine-checksums.txt`, and no download in any build step. `node image.ts --verify <engine> <checkout>/engine-checksums.txt` checks a built engine against the checkout |

impeccable runs with `IMPECCABLE_LIVE_COPY_AGENT=off`, `DO_NOT_TRACK=1`, `IMPECCABLE_NO_TELEMETRY=1` and `IMPECCABLE_NO_UPDATE_CHECK=1`, from the engine baked into the image. A request to impeccable.style is refused. Without it the detector works: with no network at all, `detect --json` over `rehearsal/checks/site/` exited 0 on 12 December 2026. `concept-seed` was not run.

## Status

`openSandbox` is called only from tests: no running runner starts a sandbox yet. [PR-17](../../../docs/spec/13-build-plan.md#pr-17-nightly-rehearsal) wires it, with the executor's token minting, into the running processes.

## Live steps (operator)

Step 1 needs only the build host. Step 2 is blocked on PR-17's wiring.

1. Build the designer image from `designer.image.json` on a host that may fetch the pinned commits, and run `node image.ts --verify <engine> <checkout>/engine-checksums.txt` with the built engine and the pinned checkout's checksum file.
2. Start a developer sandbox for a fixture venture with a token from `tokens.create`, clone its project, and check that a clone of another venture's project fails with 404.

## Test

`pnpm --filter @theoffice/runner test` runs `sandbox.unit.test.ts`.
