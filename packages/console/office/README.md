# Office

The live office, build plan [PR-16](../../../docs/spec/13-build-plan.md#pr-16-office-view): the [live office](../../../docs/spec/12-metrics-and-office.md#the-live-office) as a page of the owner's console. It is a projection of the `event` table that the console reads as `office_console`. It writes nothing and calls no control. Like every console page it is rendered on the server with the console's escaping `h` template, and the browser never builds markup from data.

## Data shape

`project.ts` is pure. `read.ts` feeds it from Postgres. `page.ts` renders it.

| Part | Shape |
|---|---|
| `OfficeEvent` | the envelope `{ id, chain, seq, at, business, role, task }` and, per type, only the payload fields in `READS`. `role` is the actor's role id, the part of `actor` before `@`. `task` is the event's `correlation`, else `payload.task`, else the task of the `action_request` the payload names |
| `State` | the per-chain cursor `{ general, accounting }`; each task with its latest lifecycle event, its claims in order, its runs started and finished, its pending requests and its latest event; the tasks that ended; the holds in force with their reach, and the holds released; each venture's latest cycle event; the last 50 handoffs |
| `Facts` | from the `task`, `role` and `business` rows: each task's type, owner role, deadline and parent, the role names, and the entity's businesses |
| `Office` | `view(state, facts)`: the rooms with their desks, the open tasks latest change first, the handoffs with both desks, and the cursor |

A room is a venture of the entity, or one of the four shared rooms: Research, Executive review, Compliance and Finance. A task with a business sits in that venture's room. The entity's research business is no venture ([domain model](../../../docs/spec/03-domain-model.md#venture-lifecycle)): it gets no floor, and its tasks sit in Research. A task without one sits in a shared room by its role's name: research and analyst roles in Research, the compliance and law roles in Compliance, the controller, clerk and procurement in Finance, and every other role in Executive review. A desk is a room and a role. A task's role is its last claimant, else the task row's owner role, else the role that created it.

## Which events drive which state

| Event | Payload read | Effect |
|---|---|---|
| `task.created` | none | the task appears, `idle` |
| `task.claimed` | none | the task is claimed by the event's role. A claim by a role other than the previous claimant is a handoff |
| `task.waiting` | none | the task is `waiting` |
| `task.done`, `task.failed`, `task.cancelled` | none | the task leaves the office |
| `agent_run.started`, `agent_run.finished` | none | a run started, or finished, on the task. The task has a run in flight while it has more starts than finishes |
| `owner.stop`, `hold.placed` | `hold`, `scope` | a hold is active over its scope |
| `owner.resume`, `hold.released` | `hold` | the hold ends, even when its release is read first |
| `cycle.started`, `cycle.completed`, `cycle.missed` | none | a venture's latest cycle event was, or was not, `cycle.missed`. Cycles of the whole entity are ignored |
| `action.requested`, `approval.requested`, `approval.decided` | `action_request` and `kind`, `approvers`, `outcome` | the request pending on its task, for the desk panel |

The avatar shows the strongest state of its tasks, in this order:

1. `held`: an active stop or hold over the portfolio, the entity, or the task's venture. A hold on one action class or one connector does not stop a desk.
2. `working`: claimed, with a run in flight.
3. `waiting`: the last lifecycle event is `task.waiting`.
4. `offline`: the venture's latest cycle event is `cycle.missed`.
5. `idle`: anything else.

A task appears only when a lifecycle event (`task.created`, `task.claimed` or `task.waiting`) is in the log. The task row alone does not place it. A terminal event ends the task: a later event does not bring it back, and a claim after the end is not a handoff.

## What a handoff is

A handoff is a `task.claimed` event whose role differs from the role of the task's previous `task.claimed` event. Both roles come from the events. This is the narrowest reading of "a handoff animates only when the event log records one". The first claim, a task's creation, a wait, a run, a child task and a second claim by the same role are not handoffs. The office invents no event type for one.

The page animates a handoff only when the live endpoint returns it, and it returns only handoffs whose event is after the page's cursor. A baton carrying the task type travels from the old desk to the new one, and the new desk is outlined. Under `prefers-reduced-motion: reduce` nothing travels: the new desk is outlined and a polite live region announces the handoff.

## What the page shows

- The building: a floor per venture, sorted by name, over a ground floor of the shared rooms. Each desk shows its avatar, role, state and tasks. The avatar's shape differs by state as well as its colour.
- The desk panel, for the desk in `?desk=`: each task's state and last change, the requested decision, the evidence, the current spend, the remaining authority, the dependency, the next deadline and the last heartbeat. The owner controls are links to the console pages that hold them: Approvals, the stops on Cash, the weekly batch and Policy.
- The timeline: one row per open task, the same tasks as the map, latest change first, by the office's order of events, since an event's time is to the second and tasks changed in one second would tie. A time from another day shows its date. Below 760 pixels wide the header row is hidden, and each cell names its column.
- The handoffs, oldest first.

Arrow keys, Home and End move between desks. Tab reaches every desk and every row. Enter on either opens the panel and moves focus to its heading. A desk's accessible name gives its role, its state and its first five task types.

A page that was hidden comes back to every handoff it missed. It moves the batons of the last three, and the live region says how many there were and names the latest.

### Not available

The panel says "Not available" for each fact that no event carries:

- Evidence: no event names an artifact or receipt for a task. An owner-routed request links to Approvals.
- Current spend: no event ties a reservation to its task, and no entry yet names one.
- Remaining authority: no event carries a role's remaining authority, and no entry yet names one.
- Last heartbeat: no event records a run heartbeat. [PR-09a](../../../docs/spec/13-build-plan.md#pr-09a-loop-cycles-watchdog-and-dead-mans-switch) adds the loop's heartbeats. No entry yet names a heartbeat event type for a run.

Revoking a connector and the vault page are not in the console yet, so the panel names them and links nothing.

## What it never shows

`parseEvent` copies only the payload fields `READS` lists for each type, so a reasoning trace, a credential, a session or any other field never reaches the page. Events of another entity are dropped. Task facts come only for tasks of the entity. The unit and database tests put reasoning, a key and an owner session into payloads and check that none of them is rendered.

## Live updates

`read.ts` keeps one projection per console process. Each request first applies the events after its cursor. Each chain's `seq` commits in order, because `append_event` holds the chain's head row until commit, so a cursor per chain misses nothing. The cursor passes every event it reads, including those the office ignores.

`static/office.js` polls `GET /office/live?since=g<seq>.a<seq>&desk=<key>&counts=<hash>&building=<hash>&panel=<hash>&timeline=<hash>&handoffs=<hash>` every 500 milliseconds. The page is five regions: the counts, the building, the desk panel, the timeline and the handoffs. Each carries a hash of its markup, and the poll sends back the hashes the page shows. The answer is JSON with the cursor, the regions whose markup differs, and the handoffs after `since`. An idle poll gets the cursor alone. The "Updated" time is the browser's own clock at its last answer.

The timeline's rows, each room's desks, each desk's chips and the panel's tasks are keyed lists: a container with `data-list` whose items carry `data-key`, a task id or a desk key. A region is sent whole when the server no longer remembers the hash the page sent (it keeps the latest 128 rendered regions) or when the markup outside its lists changed. Otherwise it is sent as its changed lists: each with its keys in order when the order changed, and the markup of each item whose hash differs from what the page shows. The script replaces each item it gets by key, keeps a replaced desk's chips, moves items into the new order, and drops items no longer listed. Every other element stays as it is, and focus returns by element id to an element that was replaced. At 2,000 open tasks a new task sends its row, its chip and its desk's head, not the whole timeline and building. It also sends the full key order of the timeline and of its desk's chips. So does any event that moves a task up either list, because both show the latest change first. An order costs about 34 bytes a key, so the timeline's order is about 68 kB at 2,000 keys.

The server redraws only what changed, too. The feed's version moves only when a refresh moves the cursor or the entity's ventures change. The office is projected once per version, and its regions are rendered once per version, desk and minute, however many pages poll. The minute keeps a deadline's hours and a row's day current. The page polls because nothing on main sends `NOTIFY` for events, and this entry adds no migration.

When the owner's session ends, `/office/live` answers like any console page without a session: a redirect to sign in. The script does not follow redirects. On a redirect, a 401 or an answer that is not JSON, it stops polling for good and says "Signed out. Reload to sign in." in the status line and the live region. A desk link then loads its page, which leads to sign-in.

The office is the same however the two chains' events interleave, in one request or across polls:

- `replay()` folds each chain in `seq` order and skips what the cursor has passed, so reading an event again changes nothing.
- Runs are counted as starts and finishes apart, and a release is kept even when it is read before its hold.
- Where the state keeps the latest of something, such as a task's lifecycle, its claimant, its latest event or a venture's latest cycle, it compares positions: the event's second, then the general chain before the accounting chain, then `seq`. A task's claims are kept in that order too, and its handoffs are derived from them.

Within one chain, position is commit order. The schema records no order between the two chains within one second, so if one task's events land on both chains in the same second, the office takes the accounting event as the later one. One case still depends on arrival: an event that names a task, arrives in a later poll than the task's terminal event, and comes before it by position. A live page ignores it, which matches commit order, while the replay after a console restart counts it. So when that event is a claim by another role, a console restart can list a handoff the live page never showed.

## Open items

- A portfolio stop shows only in the office of the entity that placed it, because the office reads one entity's events. There is one entity at launch.
- The first `/office` after a console starts replays the entity's whole history with a sequential scan of `event`: 16 ms at 100,000 rows in office v1's probe. No index on `(entity, type)` exists, and `packages/db` is not this entry's.
- The feed's memory grows linearly with open tasks. `seen`, the keys and hashes of the latest 128 rendered regions, holds about 9 kB per open task with no desk open and 11 kB with an open desk that holds every task: 18 to 23 MB at 2,000 open tasks. The render memo keeps the renders of the current version and minute, one per desk polled in that minute and at most 32, and an office event or a new minute empties it. At 2,000 open tasks a render holds up to about 7.8 MB, with an open desk that holds every task, so pages polling 8 desks hold up to about 62 MB. Only 32 desks polled within one minute fill the memo, to about 250 MB; `office.unit.test.ts` checks that no render outlives its minute.
- The facts cache and the set of ended task ids grow for the life of the console process, by about 360 bytes per ended task. Each released hold's id is kept too.
- The console has no skip link, so the first desk is ten Tabs from the top of the page. That is the console's whole layout, not the office's.
- Revoking a connector and the vault page are not in the office. Spec 12 says they join when the console has them, and no build-plan entry yet builds either.

## Run and test

| Command | Does |
|---|---|
| `pnpm --filter @theoffice/console test` | runs `office.unit.test.ts`: the handoffs in order, a handoff animates only when its event exists, the map and the table show the same tasks, each avatar state, a portfolio stop and its resume, a venture's next cycle, a desk's strongest state, the timeline's order, the same office for every interleaving of the two chains, an event read again, a run's finish read again before the next run, an ended task staying ended, entity scoping, the allow-list and escaping, and the desk panel |
| `DATABASE_URL=... pnpm --filter @theoffice/console test:db` | runs `office.db.test.ts`: the same Result on Postgres through `append_event`, the live endpoint, an idle poll that gets the cursor alone, a change that sends only its row, desk and chip, an ended task leaving the order, a poll keeping its desk, a poll after the clock moves on and after a venture is renamed with no event, the console role, entity scoping, the allow-list with a real owner stop, and a stop holding desks |
| `DATABASE_URL=... node packages/console/office/live.ts [folder]` | the Live item. Playwright replays events while Chromium shows the office at 1280 and 390 pixels wide, writes screenshots and `walkthrough.log`, walks every desk and row by keyboard, checks the baton and the reduced-motion announcement, checks that a patch keeps untouched rows and desks, keeps focus on a replaced row and matches a fresh load, checks that a hostile task type handed over reaches the baton and the announcement as text, checks that a long task type never scrolls the page sideways and splits no word outside its own cell, that five handoffs in one answer move three batons and announce all five, and that each cell shows its column's name at 390, routes `/office/live` to a 401, an HTML page, a 503, a 502, a network error and a broken JSON body to check which stop polling and which keep it, and expires the session with the harness clock to check that the page says it is signed out and stops polling |
| `DATABASE_URL=... node packages/console/office/perf.ts [events]` | the Perf item. It commits `task.created` at 10 a second and measures each event's lag from commit to its row in Chromium. It fails if any lag reaches 2 seconds |

`live.ts` and `perf.ts` need Playwright and Chromium on the machine (`npm install -g playwright`, then `npx playwright install chromium`). Both use the console's harness, with a throwaway database and the fake Entra tenant.
