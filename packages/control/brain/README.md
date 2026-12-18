# The brain publisher

control's side of [the brain](../../../docs/spec/09-memory.md), build plan [PR-13](../../../docs/spec/13-build-plan.md#pr-13-the-brain), gates [G-29, G-45 and G-46](../../../docs/spec/15-gates.md). control is the brain's only writer. The [`brain` worker](../../brain/README.md) indexes and searches; control decides who may read what.

| File | Holds |
|---|---|
| `claim.ts` | pure rules: the claim file and its parser, claim paths, the scope table, the lifecycle, review windows, the pre-commit scan, the README generator |
| `repo.ts` | the bare git repository through git's plumbing |
| `brain.ts` | the publisher, the replay, and the reads: browse, read, search, and authority's claim source |
| `worker.ts` | the worker port, its HTTP client, which sends control's token, `managedIdentityToken`, which asks Container Apps' managed identity endpoint for that token and caches it until five minutes before it expires, and the fake CI uses |
| `crash.ts` | a test helper that kills control between a commit and its event |
| `cycles.ts` | the scheduled work, each a function of the run's `at` alone: `expire` daily (G-45), `reverify` weekly, `sweep` monthly, `rebuild` and `bundle` nightly, and `restoreBrain`, the brain half of the restore drill |
| `lint.ts` | G-26 for the brain: which templates under `infra/` may reach the brain share, the worker's caller check, and the storage account's network and key rules, as [`infra/brain`](../../../infra/brain/README.md) describes |

## Contract

`brain({ pool, entity, dir, worker })` returns these calls. Each refusal is `{ ok: false, reason }`.

| Call | What a caller may rely on |
|---|---|
| `open(at)` | Creates the bare repository with the layout's `README.md` files when it does not exist, then replays. |
| `propose({ role, draft, at })` | The role must author in the path's scope (`not_author`), and the draft's `scope` must name the path's scope (`scope_mismatch`). The draft's `owner`, when given, is a role that may write in the scope, and the file parses into a typed claim (both `invalid_claim`), its `review_by` falls inside its kind's window (`review_by_window`), and the path is new (`path_taken`). Then the scan, the commit, the event `claim.proposed`. |
| `transition({ role, claim, act, at, review_by?, by? })` | One row of [03's lifecycle](../../../docs/spec/03-domain-model.md#memory-claim-lifecycle): `verify`, `reject`, `contest`, `revalidate` (with a new `review_by`), `supersede` (naming the current claim in the same scope whose `supersedes` names this one, else `not_superseded`) or `withdraw`. Any other act is `invalid_act`. A claim the caller does not see, because it may not read the claim or the claim is another role's proposal it may not verify, is `unknown_claim`, as a missing id is, so a caller learns neither its existence nor its state. A move from another state is `wrong_state`. Only a designated verifier of the scope moves a claim (`not_verifier`), never its author (`author_verifies`); control's own moves are `expire` and the sweep's `contest`, which carry no actor. Verifying sets `verifier` and `verified_at` and checks the window again from that day. The event is `claim.transitioned`. |
| `expire(at)` | control's daily job (G-45): each verified claim whose `review_by` day has passed moves to `expired`, one commit each. A second run moves nothing. |
| `replay()` | Appends the event of every commit that lacks one, in commit order, with the id its message names. A commit whose trailers do not parse into one write is skipped, and gets one `brain.commit_malformed` event that names the commit and what is wrong, never the values. So is a commit whose `Event` names an event id that an earlier commit names, or whose appended event names another commit. That event's id is a hash of the entity and the commit, so replays in two `control` instances append it once. An append that finds its event id already taken, because another instance's replay appended it first, counts as done, and the write that made the commit still returns ok. Returns `{ events, malformed }`, what this call appended. |
| `browse({ role, dir, at })` | A scope directory's or a venture subdirectory's `README.md`, for a reader of the scope (`forbidden_scope`). It is rendered from the head at read time and lists only the claims current at `at`, so a claim past its `review_by` day is gone before `expire` runs. A directory outside the layout is `unknown_dir` unless it, or a directory below it, holds a claim the caller sees, and a `README.md` lists only such subdirectories: a directory whose only claims are another role's proposals the caller may not verify answers as one never written. |
| `read({ role, path, mode, at })` | One claim. `historical` reads every state; any other mode reads as current and refuses a claim that is not current (`not_current`). A proposed claim shows only to its author and the scope's verifiers. A claim the caller may not see is refused as a missing one is, after the same steps: the path is looked up in the head's claim index, parsed once per head, and the author's business is queried either way, so the refusal's timing does not tell them apart either. `cited_by` comes from `decision_citation`. |
| `search({ role, scopes, query, limit, mode, at })` | A `limit` that is not a whole number from 1 to 100, the worker's own bounds, is `invalid_limit`. Only the named scopes the caller may read reach the worker; the others come back in `refused`. With them go `proposed`, the scopes the caller verifies, and `author`, the caller: the worker returns a proposed claim only from those scopes or by that author, in every mode, so a hidden proposal is never a hit and costs no file read. Each hit's file is read again at the head and checked again: its scope, and in any mode but `historical` core's `isCurrentClaim`. A hit whose passage is not text of that claim's body, or whose score is not a number, is dropped, and each claim comes back once. |
| `claims(ids)` | authority's `ClaimSource` (G-29): the claims with those ids at the head, with `review_by` as the instant it passes. |
| `sweep(at)` | The monthly sweep. A current claim that a current claim of its scope `supersedes` is contradicted: control moves it to `contested`, one commit each, and returns it with the claim that supersedes it and the decisions that cite it. Then each link in a current claim's body to a claim path that holds no current claim is listed as stale. Whether two claims' texts contradict stays a reviewer's judgment, through `transition`. |

`read` and `search` in current mode count each claim they return in `claim_retrieval`, per claim and UTC day of `at`; historical reads are reviews and count nothing.

## The cycles

`cycles.ts` takes `BrainCycleConfig`: the process's one `brain()`, its pool, entity, repository and worker, the bundle store and the sample size. control's main runs each function on its period with the run's time, and only when `BRAIN_DIR` (the bare repository), `BRAIN_WORKER_URL` and `BRAIN_BUNDLES` (the bundle directory) are all set; otherwise the brain cycles are not scheduled. With `BRAIN_WORKER_APP_ID`, the worker's application client id, control's managed identity mints the worker's Entra token for that app. Without it control sends no token, which only a worker started with `--no-auth` answers.

| Cycle | Does |
|---|---|
| `expire(cfg)(at)` | `brain.expire(at)`, as `{ expired }`. |
| `reverify(cfg)(at)` | Expire first, then the `sample` (10 by default) current claims that current retrieval returned most in the 7 UTC days up to `at`'s, most first and then by id; a claim with no retrieval that week is not sampled. Returns `{ sampled, expired }`. |
| `sweep(cfg)(at)` | `brain.sweep(at)`, as `{ contested, stale }`. |
| `rebuild(cfg)(at)` | Calls `worker.rebuild()` and inserts one `brain_rebuild` row per scope with `at`, the commit, the chunk count and the build seconds, which G-47's check reads. The worker reports no p95 yet. |
| `bundle(cfg)(at)` | A `git bundle` of the branch, created once as `brain/<entity>/<at>-<commit>.bundle` in the bundle store, a write-once port shaped like one container of `packages/audit/store.ts`. A head already bundled writes nothing and names its blob. Returns `{ blob, commit }`. |
| `restoreBrain(o, at)` | The named or latest bundle into a new bare repository, then `open(at)`, whose replay appends every commit's missing event. |

## The rules, and where each is enforced

- A claim file is `---`, the keys `id, title, description, kind, scope, status, data_class, owner, author, verifier, source, observed_at, confidence, jurisdiction, verified_at, review_by, supersedes` in that order, `---`, a blank line and the body. `parseClaim(serialize(c))` returns `c`. `cited_by` is not in the file: control computes it from `decision_citation`.
- A claim is current through its `review_by` day in UTC: `deadlineOf` maps the day to the next midnight, and `isCurrent` runs core's `isCurrentClaim` on it. The worker filters with the same rule first; [`current.vectors.json`](../../brain/current.vectors.json) holds the cases both sides must pass.
- The scope table is `ruleOf(scope)` in `claim.ts`: portfolio is written by the CEO and directors, verified by the independent reviewer, and read by the CEO, directors, the owner and the independent reviewer. A venture is written by its roles, verified by its director or the CEO, and read by its roles and the CEO. A department is written by its lead and its staff, the workers that hold no business, read by them and the CEO, and verified by its lead or the CEO. `roles/<role>/` is written by the role's members, verified by their supervisors, and read by both: directors and the CEO for `roles/gm/`, the research lead and the CEO for `roles/research/`, and a business's GM for its own workers' claims in `roles/worker/`. A worker's supervisor is its own business's GM: the grant `["gm", "author"]` holds for one claim whose author is of the GM's business, and never for the whole scope, so a GM reads and verifies such a claim by its path, cannot browse or search `roles/worker/`, and gets `forbidden_scope` for any other worker's claim, whether or not it exists. `tasks/` and `library/` are refused here: task scratch and library items (PR-13a) are not claims.
- Each write is one commit on a bare repository: a temporary index, `commit-tree`, and `update-ref` from the head it read, so a concurrent writer fails rather than overwrites. `repo.write` returns null when the branch moved, decided by reading the head again; the commit is then refused as `conflict` inside `propose` and `transition`, which run it once more on the new head before they return that refusal. A branch lock file over a minute old is refused as `locked`, with no retry: a writer died mid-move, or stalled there and may still finish, and [`infra/brain`](../../../infra/brain/README.md)'s runbook clears it once every control replica is stopped. The lock's age is this replica's clock minus the lock file's modified time as the share reports it, so the minute holds only while the two clocks agree to well within a minute: a replica whose clock runs over a minute ahead of the share's refuses a live writer's lock as `locked`, and one that runs behind says `conflict` for that much longer. git runs with `LC_ALL=C`. `expire` skips a claim it still loses, and its next run looks again. Its message ends in trailers (`Event`, `Type`, `Actor`, `Claim`, `Path`, `Scope`, `Business`, `Act`, `From`, `To`). `writeOf` parses them into a typed write: each key once, ids and the path well formed, `Scope` and `Business` those of the path, and `Type`, `Act`, `From`, `To` and `Actor` one row of the lifecycle. Only the layout commit carries no trailers. The event's payload is `payloadOf(write, commit)`, so the replay writes the event the publisher would have. Writes and the replay run one at a time in the process.
- The scan is core's redactor (G-25) with the `store` profile: a file any secret, card or personal rule would change is refused, and the refusal names the file and the rule. It runs on the claim's path, the commit message, the claim and every `README.md` the write regenerates, before the commit, so nothing it refuses reaches git history.
- The publisher never renames or deletes: a transition rewrites the claim's own path. G-46's rename and delete rule holds because no call does either.

## Tests

```sh
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-brain test:db
BRAIN_PYTHON=.venv/bin/python DATABASE_URL=... pnpm --filter @theoffice/control-brain test:db   # with the real worker
```

`brain.unit.test.ts` runs in `pnpm test`. `brain.db.test.ts` holds PR-13's Result and Unit tests and the G-29, G-45 and G-46 tests. `cycles.db.test.ts` runs each cycle on a fixture brain, with the audit store's `fileStore` as the bundle store. Without `BRAIN_PYTHON` it uses the fake worker, which reads only the scopes it is given. A wrapper records the scopes control passed to the worker, so the isolation test holds for either.

## Not here yet

- The agent tools: `query` has no brain view, so no agent reads a claim through `browse`, `read` or `search` yet. `propose_claim` calls `propose` since [PR-17](../../../docs/spec/13-build-plan.md#pr-17-nightly-rehearsal) ([the tools README](../tools/README.md)).
- authority's `start.ts` still passes an empty claim source. It takes `claims` from here once control opens the brain at start.
- The watchdog's G-47 check over `brain_rebuild` (PR-15a), and each scope's p95, which the worker's rebuild does not report.
- A task that assigns each sampled or contested claim's revalidation to its scope's verifier, and the notice to the GMs whose decisions cite a contested claim: both need a task type. The cycles' outputs list the claims and the citing decisions.
- Task scratch with its 7-day deletion.
- The bundle store's production adapter: `packages/audit/store.ts`'s Azure adapter has no `bundles` container on `infra/brain`'s account yet. Control's process writes bundles to the `BRAIN_BUNDLES` directory.
- Department members other than the lead, and `roles/research/` workers: the role table holds a title and a business, not a department, so every worker with no business reads and proposes in every department, as 09 says for launch. Adding a department to roles is a domain-model change that no build plan entry makes yet, an owner question beside a role's entity.
