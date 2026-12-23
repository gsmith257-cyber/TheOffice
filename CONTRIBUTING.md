# Contributing to TheOffice

Thank you for helping. A typo fix, a bug report and a new connector are all welcome.

## Find something to do

- [Issues](https://github.com/gsmith257-cyber/TheOffice/issues) labeled `good first issue` are small and explained.
- The [status page](docs/spec/13-status.md#what-is-not-built) lists what is not built.
- Every provider here has been tested only against a fake. If you have a sandbox account at Stripe, SendGrid, Microsoft 365, Mercury or GitLab, trying a connector against it and reporting what differs is one of the most useful things you can do.

For anything bigger than a fix, open an issue first, so nobody builds the same thing twice.

## Set up

You need [Node.js](https://nodejs.org) 22.18 or later, and [Docker](https://docs.docker.com/get-docker/) or a Postgres 16 server of your own.

```sh
git clone https://github.com/<you>/TheOffice
cd TheOffice
corepack enable
pnpm install
git config core.hooksPath tools/hooks    # scans each commit for secrets
docker compose up -d --wait db           # Postgres 16 on localhost:5432
pnpm demo                                # the console with sample data
```

If you use a Postgres of your own, set `DATABASE_URL` to a superuser on it. Each test creates its own database and drops it.

The secret scan downloads its scanner on Linux. On macOS, install gitleaks 8.30.1 and set `GITLEAKS` to its path.

## Find your way around

The [README](README.md#whats-in-the-repository) maps the folders. Each package has a README of its own that says what each file does and how to test it. The [spec](docs/spec/README.md) says what the system must do and why.

The code follows a few habits:

- TypeScript runs straight from source on Node. There is no build step, and there are few dependencies.
- `packages/core` is pure: no database, clock or network. A rule goes there, and the package that enforces it calls it.
- An operation that can be refused returns its reason, and throws only on a bug.
- A comment says what the code can't: a rule, a limit, or a reason.

## Make a change

Some rules are easy to miss, and CI checks each of them:

- **Spec and code change together.** If you change a rule, change its page in `docs/spec/` in the same pull request.
- **Never edit a migration that is on main.** Add a new file in `packages/db/migrations/` with the next free number.
- **Dependencies have exact versions**, such as `8.23.1`, not `^8.23.1`.
- **No secrets, real email addresses or phone numbers**, even in a test. Use `example.com` and 555-01xx.
- **No AI model names in files.** Roles name a tier, and the operator maps tiers to models.
- **A new operation needs a caller.** `tools/check-wired.ts` fails on something built that production never reaches.

Test what you changed, and write the test first for a bug. Many packages have a `mutations.ts` that breaks one rule at a time and checks that a test fails. If you add a rule, add its line there.

## Check your work

| Command | What it does | Time |
|---|---|---|
| `pnpm check` | every check that needs no database, container or browser | 30 seconds |
| `pnpm test` | type-checks every package and runs its unit tests | 3 minutes |
| `pnpm --filter @theoffice/<package> test:db` | one package's database tests | seconds to 3 minutes |
| `pnpm test:db` | every package's database tests | 15 minutes |

You don't need to run everything. Run `pnpm check` and the tests of the package you changed, and let CI run the rest.

The simulation sandbox is built on Linux namespaces, so its tests in `packages/runner` pass only on Linux. On macOS or Windows, use WSL or a container, or leave them to CI. The brain worker is Python: its [README](packages/brain/README.md) says how to test it.

[`AGENTS.md`](AGENTS.md#commands) lists every other command.

## Open a pull request

Title it `type: subject` or `type(scope): subject`. The type is one of `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style` or `test`.

The description needs two sections. The template has them ready:

```markdown
## Why

A refund for a sale in another currency was refused as `amount_mismatch`, so support had to make it by hand.

## Verification

Added a test to processor.db.test.ts that fails on main. `pnpm check` and that package's `test:db` pass.
```

If you change a folder that has a spec page, but the page stays true, add a line that says why, such as `Spec-unchanged: renames a local variable`. CI tells you when it needs one.

### What happens next

- **CI runs as you, not as the maintainers.** A pull request from a fork gets a read-only token and no secrets, and `tools/lint-workflows.ts` checks that no workflow can change that.
- **A maintainer starts it.** GitHub asks a maintainer to approve each outside contributor's run. That is about safety, not about you.
- **You can run CI first, in your own fork.** Open your fork's Actions tab, turn workflows on, choose `ci`, then "Run workflow" on your branch. `images` works the same way and builds the container images.
- **A maintainer reviews and merges.** Push fixes to the same branch. You don't need to squash.

## If you use an AI coding tool

You may. You are responsible for every line, so read it, understand it and test it. [`AGENTS.md`](AGENTS.md) has the instructions your tool needs. Opening this folder in Claude Code offers you a plugin called pstack, which you can decline.

## License

TheOffice is under the [MIT License](LICENSE). By contributing, you agree that your work is under it too. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

Found a security problem? Don't open an issue. [Report it in private](SECURITY.md).
