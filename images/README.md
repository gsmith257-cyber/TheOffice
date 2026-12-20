# The control plane's images

Build plan [PR-18a](../docs/spec/13-build-plan.md#pr-18a-the-deploy-workflows-live-steps). Each process in [spec 02's table](../docs/spec/02-architecture.md#processes-and-data-flow) runs in its own Container Apps app, and each app runs an image built here from the commit it deploys.

| File | Holds |
|---|---|
| `office.Dockerfile` | the office image: the workspace's Node code, from which `control`, the executor, the console and the audit job each run one main |
| `office.Dockerfile.dockerignore` | what the build context leaves out: `.git` and every `node_modules` |
| `runner.Dockerfile` | the runner's image: the runner main's and the sandbox hook's code, Claude Code and Codex, the third-party pins and the sandbox's managed settings |
| `runner/package.json`, `runner/package-lock.json` | the two CLIs at exact versions, and the lockfile `npm ci` installs them from |
| `images.ts` | which files each image holds, and the checks every image definition and every built image must pass |

## The office image

- **Base.** `mcr.microsoft.com/azurelinux/base/core:3.0.20261207`, pinned by digest. Every `FROM` is an mcr.microsoft.com image pinned by digest.
- **Node** is exactly CI's `NODE_VERSION`, 22.23.5, because the code runs its `.ts` files directly. Azure Linux publishes Node 20 and 24 images but no Node 22 (mcr.microsoft.com's tag list, read 20 December 2026), so the build downloads nodejs.org's `node-v22.23.5-linux-x64.tar.xz` and checks it against the SHA-256 that nodejs.org's `SHASUMS256.txt` for v22.23.5 gives. The image keeps only the `node` binary.
- **Dependencies.** `corepack pnpm install --frozen-lockfile --prod`, at `package.json`'s `packageManager` version, whose hash corepack checks.
- **Files.** `node images/images.ts copy` copies the import graph of the four mains, the data files `READS` names, and the `package.json` and `node_modules` of each package that owns one of them. The graph follows every relative import, every import of a workspace package by name, every `import()` of a literal, and every file a module names with `new URL(..., import.meta.url)`. A folder a module names is read only if `READS` lists it, with the files it takes and who reads them; `BASES` lists the folders named only as a base for other paths. `node images/images.ts list` fails on an unresolved import, an unlisted folder, or a test, fake or rehearsal file that `IMPORTED_FOREIGN` does not list. So the image holds no test and no fake. It holds three rehearsal files, because a main imports them: `rehearsal/clock.ts`, which `control`'s main imports and the executor's imports when `OFFICE_CLOCK_FILE` is set, and `rehearsal/checks/run.ts` with its `checks.json`, which `control`'s main imports for the synthetic checks.
- **git**, from Azure Linux's own repository, because `control`'s brain publisher runs it on the brain's bare repository (`packages/control/brain/repo.ts`).
- **OS packages** at exact versions: `tar-1.35-3.azl3` in the build stage and `git-2.45.4-4.azl3` in the image, the newest in Azure Linux's repository on 20 December 2026. That repository keeps old versions, so a pin stays installable. `lint` fails a `tdnf install` or `apt-get install` of a package without its exact version, and a `pip install` without `--require-hashes`; `--self-test` takes each real pin off in turn and checks that `lint` fails. The packages' dependencies still come at the repository's versions of the day.
- **User** 65532, never root. The label `org.opencontainers.image.revision` names the commit it was built from.
- **Size**, measured here on 20 December 2026: 317 MB.

Each app runs one main from `/app`:

| App | Command | With no env it refuses with |
|---|---|---|
| `control` | `node packages/control/loop/main.ts` | `control: OFFICE_ENV is unset` |
| the executor | `node packages/executor/main.ts` | `OFFICE_ENV must be one of development, production` |
| the console | `node packages/console/main.ts` | `console: unset: PORT, CONSOLE_HOST, ...` |
| the audit job | `node packages/audit/job.ts <task>` (infra/audit's `jobImage`) | `audit: unset: DATABASE_URL, AUDIT_ENTITY, ...`, every variable of its `NEEDS` that is unset, before it connects anywhere. `starts` runs it with the task `segments`. |

## The runner image

- **Layout.** The office image's base, Node, pins, user and label. `/app` holds the import graph of `packages/runner/main.ts` and of the sandbox hook `packages/control/tools/hook.ts`, with the data `READS` names, `roles/` among it (`images.ts copy --kind runner`).
- **The CLIs.** `npm ci` installs `runner/package-lock.json` into `/opt/clis`: `@anthropic-ai/claude-code` 2.1.353 and `@openai/codex` 0.179.0, each with its linux-x64 package. `lint` fails a version in `runner/package.json` that is not exact, and a lockfile that locks other versions. Claude Code's install script, `install.cjs`, only links its platform package's binary over `bin/claude.exe`; it spawns `sysctl` on macOS only and downloads nothing. Codex has no install script. The build runs neither CLI, and was proven by the installed `package.json` versions. The runner README's Live step 5 confirms the flags on these versions: `RUNNER_CLI` is `/opt/clis/@anthropic-ai/claude-code/bin/claude.exe` or `/opt/clis/@openai/codex/bin/codex.js`.
- **Third-party pins.** `node packages/runner/third-party.ts --install /opt/third-party` fetches each pin of `roles/third-party.json` at its commit during the build. `RUNNER_SETUP`'s `thirdPartyRoot` is `/opt/third-party`.
- **Sandbox hooks.** `node packages/runner/sandbox.ts 'node /app/packages/control/tools/hook.ts'` writes `/etc/claude-code/managed-settings.json`, as the runner README's Live step 6 says.
- **Accounts.** Each plan account's folder is a volume mounted under `/var/lib/runner/accounts`. The image holds none: `inspect` fails any image with a file under that path, a `.credentials.json` or a `.codex/auth.json`.
- **Size**, measured here on 20 December 2026: 1.52 GB, of which Claude Code's binary is 324 MB.

| App | Command | With no env it refuses with |
|---|---|---|
| the runner | `node packages/runner/main.ts` | `main.ts needs OFFICE_ENV` |
| the sandbox hook | `node packages/control/tools/hook.ts`, which Claude Code runs | `denied: ...` |

`images.ts list`, `copy` and `starts` take `--kind runner` for this image; without it they read the office image.

Each main's header lists its env. `packages/db/migrate.ts` is not in the image: it runs `psql`, which the image does not hold, and no app migrates the database.

## Build it

From the repository's root, at the commit it deploys:

```sh
docker build -f images/office.Dockerfile --build-arg REVISION=<40-hex commit> -t <repository>:<commit> .
```

Behind a proxy that intercepts TLS, add `--secret id=ca,src=<the proxy's CA bundle>` and `--build-arg HTTPS_PROXY=<proxy>`, and build with `--network host` where the daemon has no bridge. Each step that downloads mounts the CA as a build secret over the system bundle, for that step only. `HTTPS_PROXY` is Docker's predefined build argument, which no step declares, so Docker keeps it out of the image's history. Neither reaches the image.

## Check it

```sh
node images/images.ts --self-test                 # plants a defect in each check and fails unless each is caught
node images/images.ts lint                        # every *.Dockerfile: FROM by digest, each OS package at its exact version and
                                                  # each pip install by hash, final USER not root, the revision label, no proxy or CA
node images/images.ts list                        # the office image's files, and the problems above
node images/images.ts inspect <image> [--ca <pem>] [--proxy <url>]
                                                  # the built image: not root, no proxy or CA in its env or history, the
                                                  # revision label, and none of <pem>'s certificates in its files
node images/images.ts starts <image>              # each main started with no env and no network refuses with its own message
```

`rehearsal/gate.test.ts` runs the lint on every definition, the self-test, and the import graph's checks, so `pnpm test` covers them. `inspect` and `starts` need Docker. `.github/workflows/images.yml` runs both on every pull request, and `deploy.yml` builds and pushes the image it deploys.
