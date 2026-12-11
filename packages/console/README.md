# Console

`@theoffice/console` is the owner's web console, build plan [PR-09](../../docs/spec/13-build-plan.md#pr-09-console-v0). It reads as `office_console`, which may only `SELECT`, and writes nothing itself. Each owner command goes to `control`, which records the change and its event in one transaction ([G-70](../../docs/spec/15-gates.md)). Money comes from treasury's own state loader and core's `derive()`, so the console computes no money rule.

## Contract

### Read models: `read.ts`

`reads(pool, entity)` returns these. Each runs on the `office_console` pool.

| Read | Shape | Source |
|---|---|---|
| `cash(now)` | `Cash`: policy id and version, `derive()` of the treasury state, bank-feed time, open suspense count, each business with its active stop | `treasury(pool, entity).snapshot()`, `business`, `hold` |
| `inbox()` | `InboxRow[]`: requests in `pending_approval` whose latest hop names the owner, soonest `expires_at` first | `action_request`, `approval_hop`, `role`, `business` |
| `batch(now)` | `BatchItem[]`: open owner exceptions, those older than 7 days first, then by the `amount_cents` each blocks, each with its deep link into Approvals and the task that resumes once it is done | `owner_exception`, `action_request`, `role`, `task`, `task_type`, `business` |
| `stops()` | `StopRow[]`: unreleased holds of class `stop` | `hold` |
| `standing(now)` | `StandingRow[]`: every standing authorization, live or lapsed | `standing_authorization` |
| `policy()`, `state(now)` | the latest policy version, and the treasury state with its policy | `policy_version`, treasury's loader |
| `kept()` | the open reservations the owner cannot release by hand, and why: an executor claimed its capability, `capability_claimed`, or it is a subscription's month, `subscription_month`. The Policy page shows neither with a Release | `reservation`, `capability`, `business` |
| `loop()` | `LoopView`: each cycle's last recorded run, with its planned time, its owner from the cycle registry, completed or missed, and a missed run's reason; and the open watchdog alerts, oldest first, each with whom it went to. The Operating loop page shows both, missed runs first, for [PR-09a](../../docs/spec/13-build-plan.md#pr-09a-loop-cycles-watchdog-and-dead-mans-switch)'s Result | control's [`loopStatus(pool, entity)`](../control/loop/store.ts), which carries each run's reason and its owner from `CYCLES` in [`cycles.ts`](../control/loop/cycles.ts); `business` |
| `office` | the live office's projection, `officeFeed(pool, entity)`: `refresh()` applies the events after its cursor, and `office(desk, now)` returns the rooms, desks, open tasks and handoffs with the page's regions rendered once per version of the office. See [office/README.md](office/README.md) | `event`, `action_request`, `task`, `task_type`, `role`, `business` |
| `decisions()` | the latest owner decision record's version and decisions. Whether it is in force is control's own `startCheck`, which the page shows: a signature that no longer verifies, or a decision missing or past its review date, with the version to sign again | `owner_decision_record` |
| `taskTypes()` | `TaskTypeRow[]`: each task type's state in each business, from [PR-12a](../../docs/spec/13-build-plan.md#pr-12a-task-type-registry-and-the-automation-ladder): its level, whether an incident holds it, its runs, accepted runs and usage, and its runs at its level. The Task types page shows the acceptance rate, the usage per accepted run, and what moves it next, with the ladder's numbers from `ConsoleConfig.operating`'s `loop.ladder`, the operating policy file, never from the policy in force, which holds treasury keys only. The tests are in [`tasks.db.test.ts`](../control/tasks/tasks.db.test.ts) and [`tasktypes.db.test.ts`](tasktypes.db.test.ts) | `task_type_state`, `task_type`, `business` |
| control's `passkeys()` | the credential ids of the passkeys whose enrollment the owner key or an enrolled passkey signed and that no signed removal withdrew, oldest first: the passkey page's list, its Create and Remove, and the browser's allowed credentials. A row nobody signed adds or hides nothing | control's `passkeysOf` over `owner_passkey` |
| `staffing(now)` | `StaffingView`, from [PR-12c](../../docs/spec/13-build-plan.md#pr-12c-staffing): each route's allowances from the CEO pool down, with what each holder assigned and has left; the workers and their state, retired ones for 30 days; and the open staffing requests with where each is routed and whether the Controller answered. The Staffing page offers no command, and states the Workers share and the limits from `ConsoleConfig.operating`, the operating policy file, since the policy in force holds treasury keys only. `staffing.db.test.ts` tests the page, its entity scoping and its escaping, and `staffing.unit.test.ts` its empty states, a policy with no staffing section, and the column label each stacked cell shows at phone width | `staffing_allowance`, `worker`, `staffing_request`, `staffing_input`, `action_request`, `approval_hop`, `business` |
| `ventures(at, policy)` and `board(business, at, policy)` | the portfolio view and a venture's board, from [PR-12d](../../docs/spec/13-build-plan.md#pr-12d-objectives-and-tickets), in [`board/board.ts`](board/board.ts): each venture's objectives by state and how many are at risk by [accountability](../../docs/spec/14-operating-loop.md#accountability)'s `objective_at_risk` rule, with the grace and pace tolerance of the operating policy's `accountability` section, which the server's config carries as `operating`, its open S1 and S2 tickets and whether checkout is held; and one venture's draft, active and recently decided objectives with each key result's latest reading, progress and pace line, its open tickets by status and severity with age and due time, its tasks in flight, each held by the role whose run is open on it, with the run named, or else by its owner, and marked P0 while it is an open S1 ticket's P0 task, and its open holds. A business of another entity is not found. The board shows these parts of the [venture board](../../docs/spec/16-objectives-and-delivery.md#the-venture-board) list; releases, staffing, provisioning, spend and follow-ups join it with the entries that record them | `objective`, `key_result`, `metric_reading`, `ticket`, `task`, `task_type`, `agent_run`, `role`, `hold`, `business`, `checkout_held()` |

### Commands: `server.ts`

`Control` is the part of [`authority(config)`](../control/authority/README.md) the console calls. Every command names the signed-in owner's role and carries the owner's session: its public id, the owner's Entra object id and the sign-in time, which control puts on the command's event ([audit](../../docs/spec/17-audit-and-transcripts.md#what-the-trail-records)).

| Page action | Command | Refused when |
|---|---|---|
| Approve or reject in the inbox | `decide` with the request's own `expires_at` | the request left `pending_approval`, or its hop no longer names the owner |
| Done in the weekly batch | `clearException` with the owner minutes on the item, counted as below | the exception is already cleared |
| Stop one action class of a business, one business, the entity or the whole portfolio | `stop` | the scope names no business, entity or kind that exists here: `unknown_target`; or a stop-runbook kind, which no stop blocks: `not_stoppable` |
| Resume | `releaseHold` | an open reconciliation difference (G-10) |
| Release a one-off reservation the Policy page flags under the policy in force | `releaseReservation`, which calls treasury's `releaseByHand` with the owner's session on `reservation.released` | an executor claimed its capability: `capability_claimed`; a subscription's month, which only cancelling the subscription ends: `subscription_month`; the policy in force still approves it: `not_flagged`; or treasury holds no such open reservation |
| Sign a policy version | `publishPolicy` with the document the owner's key signed | the signature does not verify, `parsePolicy` refuses it (G-08), or its effective time is not after the latest version's: `stale_policy`. A version with a key the policy does not define: `unknown_policy_key`. The console refuses a policy that fails `parsePolicy`, or holds such a key, before it offers a signature. |
| Sign a standing authorization | `signStanding` | `parseStanding` refuses it: an excluded act, over 90 days, bad caps |
| Add a passkey, or paste the operator's signed record for the first | `enrollPasskey` | neither the owner key nor an enrolled passkey signed the record, or the passkey was removed: `passkey_removed`; the record names another entity: `wrong_entity` |
| Remove a passkey with another passkey, or paste the removal the operator signed with the owner key | `removePasskey` | the signature does not verify, or the passkey is not enrolled: `wrong_state`; the removal names another entity: `wrong_entity` |
| Sign the owner decision record (G-31) | `signOwnerDecisions` | the signature does not verify, `parseOwnerDecisions` refuses it, or its effective time is not after the latest record's: `stale_record`. The console refuses a record that fails it before it offers a signature. |

### Pure parts

| Export | What it does |
|---|---|
| `previewPolicy(state, current, raw, at)` in `preview.ts` | `parsePolicy(raw)`, then `derive()` under the current and the proposed policy, and under the proposed one after the next `treasury.reviewed`, or the review's rejection; and each open reservation whose approver's limit would no longer cover it ([treasury](../../docs/spec/05-treasury.md#recheck-before-execution)) |
| `itemClock`, `clocks`, `minutesOf` in `static/timer.js` | the owner-minute count the batch page runs, below |
| `enrollmentRecord(form, origin, rawId, publicKey)` in `static/passkey.js` | the passkey record `{ credential_id, entity, origin, public_key, rp_id }` the Passkey page's browser code builds from its enroll form, as canonical JSON. `passkey.unit.test.ts` builds one from the rendered page and checks that `parsePasskey` reads it with the console's entity. |
| `verifyIdToken(token, keys, want)` in `entra.ts` | an RS256 ID token's signature, then `iss`, `aud`, `tid`, `nonce`, `exp`, `nbf` and `iat` |

## Sign-in and signatures

The owner signs in with Microsoft Entra ID: the authorization code flow with PKCE, as a confidential web app. `entra.ts` checks the ID token and admits only the configured owner object id. A sign-in's state works once and lapses after 10 minutes, and at most 32 wait at a time. The session cookie is `HttpOnly` and `SameSite=Lax` and lasts 8 hours, every form carries a per-session CSRF token, and the pages send a strict content security policy. A command's outcome shows once, from the session; nothing in a URL becomes a banner.

A policy version, a standing authorization or the owner decision record carries the owner's passkey signature. The browser calls `navigator.credentials.get` with the SHA-256 digest of the canonical body as the challenge, any enrolled passkey allowed and user verification required, and posts the assertion. `control` checks it with [`owner-key.ts`](../core/authority/owner-key.ts): the client data's type, challenge and origin, the RP ID hash, user presence and verification, and the ES256 or Ed25519 signature under one of the owner's passkeys. Records signed before the passkey keep their raw Ed25519 signatures, which still verify under the owner key. No page takes a private key.

Passkeys follow [the owner's signature](../../docs/spec/07-security.md#the-owners-signature). On the Passkey page the browser creates a passkey for the console's host and builds its record `{ credential_id, entity, origin, public_key, rp_id }` for the console's entity. The first one is the operator's step: the page shows the record, the operator signs it with the owner key (`packages/control/authority/passkey.ts`), and the owner pastes the signed record back, which `enrollPasskey` checks. Once one is enrolled, Add a passkey has an enrolled passkey sign the new record, so it takes effect at once. Each enrolled passkey has a Remove that the owner signs with a passkey; removing one withdraws it from every record it signed, so the owner signs the owner decision record again with another passkey first, or production will not start. An owner who lost a passkey, or the only one, recovers on the same page: it shows each passkey's removal record `{ credential_id, entity, removed_at }`, the operator signs it with the owner key offline, the same step, and the owner pastes the signed removal back. With none left, the page creates a new passkey, which the operator signs the same way. The page never asks for a private key.

### Owner minutes

[Owner minutes](../../docs/spec/14-operating-loop.md#owner-minutes-are-a-cost) are the owner's active time on an item. Each batch item opens on its own, and opening one closes the others. Its clock counts a second while the item is open, the tab is visible, and the owner clicked, typed, scrolled or moved the pointer within the last minute. A tick credits at most one second, so a sleeping machine or a throttled tab adds nothing. The count lives in the tab's `sessionStorage` by exception, so a reload keeps it and adds nothing. Done sends the seconds; the console records `ceil(seconds / 60)`, at least 1 and at most the session's age in minutes.

## Run and test

| Command | Does |
|---|---|
| `pnpm --filter @theoffice/console test` | `tsc`, then `entra.unit.test.ts`, `preview.unit.test.ts`, `timer.unit.test.ts`, `board/board.unit.test.ts` and `office/office.unit.test.ts` |
| `DATABASE_URL=... pnpm --filter @theoffice/console test:db` | `console.db.test.ts`: the Result, the Operating loop page with PR-09a's Result for this entity only, the preview against a real state, G-08, G-10, G-70, the weekly batch, the standing editor, and the Perf item. `owner.db.test.ts`: the four stop scopes, the owner's session on events, the owner decision record and what the start check refuses of it, the reservation flag and the release by hand, enrolling, adding and removing passkeys, recovery with the owner key, and the session, cookie, sign-in and banner rules. `office/office.db.test.ts`: the office on Postgres, as [office/README.md](office/README.md) lists |
| `DATABASE_URL=... pnpm --filter @theoffice/console test:db`, continued | `board/board.db.test.ts`: PR-12d's Result through `/ventures` and `/ventures/<business>`, entity scoping, escaping, one tab stop and the table view. `board/board.unit.test.ts`, in `test`, drives `static/board.js`'s keys on a stand-in document |
| `DATABASE_URL=... node packages/console/board/perf.ts` | a board with 500 open tickets: the HTTP load of the board and table views, the reads alone, the render alone and the portfolio, with the load average, as seeded and again after 50,000 `task.created` events of another business. It fails when a p95 passes 1 s or the reads slow down with the event log |
| `DATABASE_URL=... node packages/console/perf.ts` | the inbox load at 500, 2,000 and 5,000 open requests, split into the HTTP load, the query and the render |
| `DATABASE_URL=... node packages/console/office/live.ts`, `office/perf.ts` | the office's Live and Perf items, as [office/README.md](office/README.md) describes |
| `DATABASE_URL=... node packages/console/live/console.live.ts` | the Live item: Playwright drives the console in Chromium with its virtual authenticator through sign-in, passkey enrollment, approve, the batch's owner minutes, each stop scope and resume, a passkey-signed policy change, and recovery from a lost only passkey with the owner key, and writes `live/screenshots/` |

`harness.ts` builds a whole console on a throwaway database with a fake Entra tenant (`fake-entra.ts`) and a software passkey (`packages/core/authority/soft-passkey.ts`). No real tenant or credential is used.

## Left to later pull requests

- `control` has no network API yet, so the harness runs `authority(config)` in the console's process. The console reaches it only through the `Control` port, and every command already carries the owner's session to its event. No later entry yet owns a production console process; whichever adds `control`'s network API must have `control` authenticate the console's calls.
- `control` keeps no passkey signature counter, so it cannot tell a cloned authenticator. Each assertion is bound to its body's digest, and a replayed document adds nothing: a policy version or an owner decision record must take effect after the latest one (`stale_policy`, `stale_record`), and a standing authorization's or delegation's replay returns the record it already made.
- A batch item that names no request has no deep link: no code opens one yet. The stop runbook's exceptions, which 07-security gives a deep link, add a column for it.
- The weekly batch lists owner exceptions. The CEO's proposed standing authorizations and onboarding packets join it when their records exist.
- The metric views: PR-15b. The office's facts that no event carries yet, as [office/README.md](office/README.md#not-available) lists.
