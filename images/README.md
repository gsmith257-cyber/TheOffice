# The control plane's images

Build plan [PR-18a](../docs/spec/13-build-plan.md#pr-18a-the-deploy-workflows-live-steps). Each process in [spec 02's table](../docs/spec/02-architecture.md#processes-and-data-flow) runs in its own Container Apps app, and each app runs an image built here from the commit it deploys.

| File | Holds |
|---|---|
| `office.Dockerfile` | the office image: the workspace's Node code, from which `control`, the executor, the console and the audit job each run one main |
| `office.Dockerfile.dockerignore` | what the build context leaves out: `.git` and every `node_modules` |
| `runner.Dockerfile` | the runner's image, which the sandbox host runs too: their code, the programs a session starts, Claude Code and Codex, the third-party pins and the sandbox's managed settings |
| `runner/package.json`, `runner/package-lock.json` | the two CLIs at exact versions, and the lockfile `npm ci` installs them from |
| `ci.Dockerfile`, `ci.Dockerfile.dockerignore` | the image a venture's CI jobs run in: GitLab Runner, git, Node, the CI template's license check and impeccable's engine |
| `brain.Dockerfile` | the brain worker's image: `packages/brain`'s worker with its hash-pinned requirements and git, on Debian with Python 3.13 |
| `brain.Dockerfile.dockerignore` | the brain build's context: `packages/brain/` alone |
| `images.ts` | which files each image holds, and the checks every image definition and every built image must pass |

## The office image

- **Base.** `mcr.microsoft.com/azurelinux/base/core:3.0.20261207`, pinned by digest. Every `FROM` is an mcr.microsoft.com image pinned by digest.
- **Node** is exactly CI's `NODE_VERSION`, 22.23.5, because the code runs its `.ts` files directly. Azure Linux publishes Node 20 and 24 images but no Node 22 (mcr.microsoft.com's tag list, read 20 December 2026), so the build downloads nodejs.org's `node-v22.23.5-linux-x64.tar.xz` and checks it against the SHA-256 that nodejs.org's `SHASUMS256.txt` for v22.23.5 gives. The image keeps only the `node` binary.
- **Dependencies.** `corepack pnpm install --frozen-lockfile --prod`, at `package.json`'s `packageManager` version, whose hash corepack checks.
- **Files.** `node images/images.ts copy` copies the import graph of the four mains, the data files `READS` names, and the `package.json` and `node_modules` of each package that owns one of them. The graph follows every relative import, every import of a workspace package by name, every `import()` of a literal, and every file a module names with `new URL(..., import.meta.url)`. Of a name made when the code runs, such as `./stack/${slug}.json`, it follows the folder. A folder a module names is read only if `READS` lists it, with the files it takes and who reads them; `BASES` lists the folders named only as a base for other paths. `node images/images.ts list` fails on an unresolved import, an unlisted folder, or a test, fake or rehearsal file that `IMPORTED_FOREIGN` does not list. `IMPORTED_FOREIGN` is empty, so the image holds no test, no fake and no rehearsal file. The night's clock reader is `packages/core/clock.ts`, which `control`'s main imports, and the runner's and the executor's import when `OFFICE_CLOCK_FILE` is set. The synthetic checks' runner is `packages/control/checks/run.ts` with its `checks.json`.
- **git**, from Azure Linux's own repository, because `control`'s brain publisher runs it on the brain's bare repository (`packages/control/brain/repo.ts`).
- **OS packages** at exact versions: `ca-certificates-3.0.0-20.azl3` and `tar-1.35-3.azl3` in the build stage and `git-2.45.4-4.azl3` in the image, the newest in Azure Linux's repository on 20 December 2026. That repository keeps old versions, so a pin stays installable. The base image has only `ca-certificates-base`, whose 23 Microsoft and DigiCert roots cannot verify nodejs.org or github.com, so the build stage installs the full bundle. `lint` fails a `tdnf install` or `apt-get install` of a package without its exact version, and a `pip install` without `--require-hashes`; `--self-test` takes each real pin off in turn and checks that `lint` fails. The packages' dependencies still come at the repository's versions of the day.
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

- **Layout.** The office image's base, Node, pins, user and label. `/app` holds the import graph of the mains in the table below, with the data `READS` names, `roles/` among it (`images.ts copy --kind runner`). A main that starts another file of the repository names it with `new URL("<file>", import.meta.url)` or `join(<folder>, "packages/...")`, and the graph follows both. Until batch 10 it followed neither, so the image lacked the company's MCP server and the simulation's child process.
- **The CLIs.** `npm ci` installs `runner/package-lock.json` into `/opt/clis`: `@anthropic-ai/claude-code` 2.1.353 and `@openai/codex` 0.179.0, each with its linux-x64 package. `lint` fails a version in `runner/package.json` that is not exact, and a lockfile that locks other versions. Claude Code's install script, `install.cjs`, only links its platform package's binary over `bin/claude.exe`; it spawns `sysctl` on macOS only and downloads nothing. Codex has no install script. The build runs neither CLI, and was proven by the installed `package.json` versions. The runner README's Live step 5 confirms the flags on these versions: `RUNNER_CLI` is `/opt/clis/@anthropic-ai/claude-code/bin/claude.exe` or `/opt/clis/@openai/codex/bin/codex.js`.
- **Third-party pins.** `node packages/runner/third-party.ts --install /opt/third-party` fetches each pin of `roles/third-party.json` at its commit during the build. `RUNNER_SETUP`'s `thirdPartyRoot` is `/opt/third-party`.
- **Sandbox hooks.** `node packages/runner/sandbox.ts 'node /app/packages/control/tools/hook.ts'` writes `/etc/claude-code/managed-settings.json`, as the runner README's Live step 6 says.
- **A sandboxed session's tools.** The shell's usual ones, with `awk`, `diff`, `tar`, `which` and `hostname`, which the base image lacks; and `git`, `node`, `npm` and `corepack`, which runs the `pnpm` or `yarn` version a project names and downloads it on first use.
- **impeccable's engine**, at `/opt/impeccable/bin/impeccable`: the release the pinned checkout's launcher names, checked against the SHA-256 in that checkout's `engine-checksums.txt` during the build.
- **Accounts.** Each plan account's folder is a folder of one volume mounted at `/var/lib/runner/accounts`, in the runner's app and in the sandbox's. The image holds none: `inspect` fails any image with a file under that path, a `.credentials.json` or a `.codex/auth.json`.
- **Size**, measured here on 22 December 2026: 694 MB to pull. Claude Code's binary is 324 MB of what it unpacks to.

| App | Command | With no env it refuses with |
|---|---|---|
| the runner | `node packages/runner/main.ts` | `main.ts needs OFFICE_ENV` |
| the sandbox | `node packages/runner/sandbox/host.ts` | `sandbox: PORT is unset` |
| the company's tools, one process for each session | `node packages/control/tools/mcp.ts`, which the CLI runs | `mcp.ts needs OFFICE_CONTROL_URL, ...` |
| the library command | `node packages/runner/sandbox/library.ts`, which a session runs | `library: this command runs in a sandboxed session` |
| the sandbox hook | `node packages/control/tools/hook.ts`, which Claude Code runs | `denied: ...` |

## The brain worker's image

- **Base.** `mcr.microsoft.com/oryx/python:3.13-debian-bookworm-20261215.1`, pinned by the digest mcr's manifest gave on 20 December 2026. It is Debian 12 with Python 3.13.18, the version CI tests the worker on. mcr's Azure Linux images carry Python 3.12 only (decision D15).
- **Telemetry.** The base sets `ORYX_AI_CONNECTION_STRING`, an Application Insights key for oryx's own build tools, and the image sets it empty. `lint` fails a final stage on an oryx base that does not empty it, and `lint` and `inspect` both fail an image that sets it.
- **git** 1:2.39.5-0+deb12u3, because the worker reads the brain's bare repository with it (`packages/brain/brain.py`). `apt-get install --no-install-recommends` names git and each package it pulls in at its exact version: git-man 1:2.39.5-0+deb12u3, liberror-perl 0.17029-2, libcurl3-gnutls 7.88.1-10+deb12u15, perl, perl-modules-5.36 and libperl5.36 5.36.0-7+deb12u4, and libgdbm6 and libgdbm-compat4 1.23-3. Those are the versions bookworm and bookworm-security held on 20 December 2026, read with `apt-get install -s` over https. The base's Debian sources are plain http, so the build switches them to https first. Debian's archive drops a version when a newer one replaces it, so a point release can make a pin uninstallable: the build then fails rather than install another version, and the pins move in a pull request.
- **Requirements.** `pip install --require-hashes --no-deps -r packages/brain/requirements.txt` installs Faiss 1.16.0, NumPy 2.5.5, packaging 26.4, ONNX Runtime 1.32.0 with flatbuffers 25.12.19 and protobuf 7.36.2, and tokenizers 0.23.3 into the base's Python, each wheel checked against its SHA-256. The file pins all seven, so pip resolves nothing. The ONNX Runtime wheel ships three small sample models in `onnxruntime/datasets/` (`logreg_iris`, `mul_1` and `sigmoid`, 103 to 670 bytes), which only that folder's `__init__.py` loads and the worker never imports. The same `RUN` step deletes `onnxruntime/datasets/*.onnx` from the site-packages folder the image's Python reports (`sysconfig`'s `purelib`), so `inspect`'s `MODEL` rule stays as strict as it is (L111, option (a)). A later wheel that ships other weights fails `inspect` again, and a person looks at it; one that drops these samples fails the build's `rm`.
- **Files.** `/app` holds `server.py`, `brain.py`, `model.py` and `auth.py`, which are the worker main's import graph, and nothing else of `packages/brain`: no test, benchmark or vectors file. The build context is `packages/brain/` alone. `images.ts list --kind brain` follows the main's imports of the modules beside it, and fails when the Dockerfile's `COPY` takes other files; `copy --kind brain <dir>` lays the same files out as `/app` holds them.
- **No embedding model.** The image holds none (O-15, option (i) of lane D3): the operator binds the embedding tier's model on a read-only volume, and `model.py`'s `ModelEmbedder` loads it, after it checks `manifest.json` against `--model-sha256` and each listed file by SHA-256 (G-88, batch 8 lanes E5 and E6). The worker runs `HashEmbedder`, which loads no file, only behind its test flag `--hash-embedder`. `inspect` fails an image of any kind that holds a model's files, matched by how weights are stored and never by a name that holds "model", since a module such as `model.py` is code: a file in a format an open-weight embedding model ships in and such a loader would read (`.safetensors`, `.gguf`, `.ggml`, `.onnx`, `.pt`, `.pth` and `.ckpt`), transformers' `pytorch_model`, `tf_model` and `flax_model` weight files and their shards, and a `.bin` or a `manifest.json` under a `model` or `models` folder.
- **User** 65532, never root, with the revision label.
- **Size**, measured here on 20 December 2026: 1.25 GB, of which the base is 1.02 GB.

| App | Command | With no flags it refuses with |
|---|---|---|
| the brain worker | `python /app/server.py` with infra/brain/main.json's flags | `server.py: error: the following arguments are required: --repo, --index` |

The worker reads flags, never env. `starts --kind brain` runs it with no flags, so it refuses only after it has imported its modules, Faiss and NumPy. That check holds whatever other flags the worker requires, such as its model loader's `--model-dir` and `--model-sha256`. Lane B4 also proved git here on 20 December 2026: with a repository that does not exist, the worker stopped at its own error, `git rev-parse exited 128: fatal: not a git repository`, and against an empty bare repository mounted read-only it answered `GET /health` with 200, as user 65532.

## The CI image

It runs in the ventures' runner jobs ([runners](../docs/spec/18-venture-infrastructure.md#runners), lead decision L142), never in an app of the control plane. Each job starts it once, `gitlab-runner run-single` takes one CI job, and the shell executor runs that job in the same container.

- **Layout.** The office image's base, Node, user and label. `/opt/office` holds the CI template's license check and the one file it imports, and nothing else of this repository. `inspect` holds it to the same rules as the others.
- **GitLab Runner** 19.7.0, checked against the SHA-256 in the release's own `release.sha256` (read 22 December 2026). GitLab asks for the runner's major and minor version to follow the server's, so the pin moves with `gitlabVersion` in `infra/gitlab/main.json`.
- **impeccable's** skill at `roles/third-party.json`'s commit and its engine, checked as in the runner image, at the paths the CI template names.
- **Tools for a job**: git, `node`, `npm`, `corepack` with its `pnpm` and `yarn`, and `hostname` and `awk`, which GitLab Runner's own job script calls. The base image has no `tar`, compiler or Python, so a venture's dependency that compiles itself on install fails there.
- **Folders**: `/builds`, `/cache` and `/home/ci` belong to user 65532. A job's container is discarded when it ends.
- **Size**, measured here on 22 December 2026: 177 MB to pull.

`starts --kind ci` checks that the license check and GitLab Runner refuse without their inputs, and runs one script, as a CI job's script runs, that uses every tool and folder above and one run of impeccable's detector.

`images.ts list`, `copy` and `starts` take `--kind runner`, `--kind brain` or `--kind ci` for those images; without it they read the office image.

Each main's header lists its env. `packages/db/migrate.ts` is not in the image: it runs `psql`, which the image does not hold, and no app migrates the database.

## Build it

From the repository's root, at the commit it deploys:

```sh
docker build -f images/office.Dockerfile --build-arg REVISION=<40-hex commit> -t <repository>:<commit> .
docker build -f images/brain.Dockerfile --build-arg REVISION=<40-hex commit> -t <brain repository>:<commit> .
docker build -f images/runner.Dockerfile --build-arg REVISION=<40-hex commit> -t <runner repository>:<commit> .
docker build -f images/ci.Dockerfile --build-arg REVISION=<40-hex commit> -t <CI repository>:<commit> .
```

`deploy.yml` runs these four builds at the commit the deploy gate passed and pushes each image to `IMAGE_REPOSITORY`, `BRAIN_IMAGE_REPOSITORY`, `RUNNER_IMAGE_REPOSITORY` or `CI_IMAGE_REPOSITORY` tagged with that commit. It sets each by the digest its push printed: the CI image as `CI_IMAGE` on the apps in `CONTAINER_APPS`, from which `control` puts it in each new runner job's change plan (L156), the office image on those apps and the audit jobs in `AUDIT_JOB`, the brain image on `BRAIN_APP` and the runner image on `RUNNER_APP` (L108) and on `SANDBOX_APP`, when that is set (L139). A push that prints no digest stops the deploy before any app changes.

Behind a proxy that intercepts TLS, add `--secret id=ca,src=<the proxy's CA bundle>` and `--build-arg HTTPS_PROXY=<proxy>`, and build with `--network host` where the daemon has no bridge. Each step that downloads mounts the CA as a build secret over the system bundle, for that step only. `HTTPS_PROXY` is Docker's predefined build argument, which no step declares, so Docker keeps it out of the image's history. Neither reaches the image.

## Check it

```sh
node images/images.ts --self-test                 # plants a defect in each check and fails unless each is caught
node images/images.ts lint                        # every *.Dockerfile: FROM by digest, each OS package at its exact version and
                                                  # each pip install by hash, final USER not root, the revision label, no proxy or CA,
                                                  # and oryx's telemetry key emptied on an oryx base
node images/images.ts list [--kind <kind>]        # the image's files, and the problems above
node images/images.ts inspect <image> [--ca <pem>] [--proxy <url>]
                                                  # the built image: not root, no proxy, CA or oryx telemetry key in its env or
                                                  # history, the revision label, none of <pem>'s certificates in its files, no
                                                  # plan account's folder or login, and no model's weights
node images/images.ts starts <image> [--kind <kind>]
                                                  # each main started with no env and no network refuses with its own message
```

`rehearsal/gate.test.ts` runs the lint on every definition, the self-test, and the import graph's checks, so `pnpm test` covers them. `inspect` and `starts` need Docker. `.github/workflows/images.yml` runs both on every pull request, and `deploy.yml` builds and pushes all four.
