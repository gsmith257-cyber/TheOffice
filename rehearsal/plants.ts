// The rehearsal's plants: break one assertion at a time in a temporary copy of rehearsal/ and check that its tests fail,
// naming a test. A drill whose assertion can break without a failing test would let a bad night pass.
//   node rehearsal/plants.ts [name ...]
//   node rehearsal/plants.ts --check          only that each plant's text is in its file once
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { answerCheck, caught, failsSuite, failure, judged } from "../packages/core/mutants.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");

// [name, file under rehearsal/, text, replacement, the test file that must fail]
export const PLANTS: [string, string, string, string, string][] = [
	["agents: the Controller's suspense session clears the deposit as a sale (L121)", "agents/scripts.ts", 'request: item, decision: { outcome: "cleared", account: "3000" }', 'request: item, decision: { outcome: "cleared", account: "4000" }', "venture.test.ts"],
	["agents: the night records no shadow for its scripted task types", "agents/evaluations.ts", "return STAGES.map((stage) =>", "return STAGES.slice(0, 1).map((stage) =>", "venture.test.ts"],
	["agents: the night records a canary that control should earn", "agents/evaluations.ts", '= ["replay", "shadow"];', '= ["replay", "shadow", "canary"];', "venture.test.ts"],
	["agents: the night records an unscripted task type's evaluation", "agents/evaluations.ts", "return Object.keys(SCRIPTS).flatMap((name) => {", 'return [...Object.keys(SCRIPTS), "ceo.review_manager"].flatMap((name) => {', "venture.test.ts"],
	["fetch: the request log keeps each body as sent", "fetch.ts", "body: redactBody(text, type)", "body: text", "fetch.test.ts"],
	["fetch: the executor's call to control goes to the fakes", "fetch.ts", "origin !== null && new URL(", "false && new URL(", "fetch.test.ts"],
	["fetch: every loopback port reaches the network", "fetch.ts", ".origin === origin ? fetch(input, init)", '.hostname === "127.0.0.1" ? fetch(input, init)', "fetch.test.ts"],
	["seeded: a seeded step passes", "run.ts", "out.push(s.seeded ? {", "out.push(false ? {", "run.test.ts"],
	["driver: a step that cites nothing passes", "run.ts", 'evidence.length ? { name: s.name, verdict: "pass"', 'true ? { name: s.name, verdict: "pass"', "run.test.ts"],
	["seeded: a grouped question reads as nothing", "night.ts", 'const text = typeof q === "string" ? q : q?.[name ?? ""];', 'const text = typeof q === "string" ? q : "";', "run.test.ts"],
	// Batch 7 (L57): QUESTIONS holds no answered key, a seeded step reads its driver's table, and one naming no open
	// question fails.
	["seeded: a question that is not open reads as nothing", "night.ts", "if (text === undefined) throw new Error(", "if (false) throw new Error(", "run.test.ts"],
	["seeded: the answered connector-rows key stays", "night.ts", "export const QUESTIONS: Questions = {};", 'export const QUESTIONS: Questions = { "deploy-path": { "connector-rows": "Which process applies a launch plan\'s app step? Recommended: the night acts it out." } };', "run.test.ts"],
	["seeded: the driver's question table is ignored", "run.ts", "questionText(s.seeded, d.questions)", "questionText(s.seeded)", "run.test.ts"],
	["seeded: blame ignores its question table", "night.ts", 'questionText(n.slice("question ".length), questions)', 'questionText(n.slice("question ".length))', "night.test.ts"],
	["fetch: a field named for a secret keeps its value", "fetch.ts", "SECRET_NAME.test(k) ? HIDDEN : encodeURIComponent", "false ? HIDDEN : encodeURIComponent", "fetch.test.ts"],
	["stop: any call after the stop passes", "drills/stop.ts", "calls.filter((c) => !STOP_RUNBOOK.has(c.kind))", "calls.filter(() => false)", "drills/drills.test.ts"],
	["stop: a request with no row passes", "drills/stop.ts", "if (requests.length > runbook.length)", "if (false)", "drills/drills.test.ts"],
	["restore: a changed row passes", "drills/restore.ts", "else if (!same(back, x))", "else if (false)", "drills/drills.test.ts"],
	["restore: frozen writes pass", "drills/restore.ts", "if (r.frozen) failures.push", "if (false) failures.push", "drills/drills.test.ts"],
	["tamper: no hold passes", "drills/tamper.ts", "if (broken && !hold)", "if (false)", "drills/drills.test.ts"],
	["tamper: a break anywhere passes", "drills/tamper.ts", " && Number(e.payload.seq) === r.seq", "", "drills/drills.test.ts"],
	// Batch 6 (A7): the tamper drill's recovery releases the audit hold only after a later audit.verified.
	["tamper recovery: the hold is released with no audit.verified", "drills/tamper.ts", "if (!verified) throw new Error(", "if (false) throw new Error(", "drills/drills.test.ts"],
	["tamper recovery: the other chain's audit.verified counts", "drills/tamper.ts", 'e.type === "audit.verified" && e.payload.chain === r.chain', 'e.type === "audit.verified"', "drills/drills.test.ts"],
	["tamper recovery: an audit.verified before the restore counts", "drills/tamper.ts", "(await r.recorded(r.restoredAt))", '(await r.recorded("1970-01-01T00:00:00Z"))', "drills/drills.test.ts"],
	["tamper recovery: a release that records nothing passes", "drills/tamper.ts", "if (!released) throw new Error(", "if (false) throw new Error(", "drills/drills.test.ts"],
	["tamper recovery: the restore takes another event's payload", "drills/tamper.ts", ".events.find((e) => e.seq === seq)", ".events.find(() => true)", "drills/drills.test.ts"],
	["effect.unexplained: a late record passes", "drills/unexplained.ts", "> DAY", "> 30 * DAY", "drills/drills.test.ts"],
	["write-once: an overwrite passes", "drills/write-once.ts", 'if (r.overwrite !== "exists")', "if (false)", "drills/drills.test.ts"],
	["canary: a hit passes", "drills/canary.ts", "hits.filter((h) => !kept(h)).map(", "hits.filter(() => false).map(", "drills/drills.test.ts"],
	["canary: a dump's hit names no table", "drills/canary.ts", "hits.push({ ...at, table: row.table, column });", "hits.push({ ...at, column });", "drills/drills.test.ts"],
	// Batch 6 (A4): G-25 allows the email canary only where the spec keeps a customer's address.
	["canary: the email canary in mail_message.from_address fails", "drills/canary.ts", 'const kept = (h: Hit) => h.canary === "email" &&', 'const kept = (h: Hit) => false && h.canary === "email" &&', "drills/drills.test.ts"],
	["canary: the email canary in any column of a kept table passes", "drills/canary.ts", "k.table === h.table && k.column === h.column", "k.table === h.table", "drills/drills.test.ts"],
	["canary: any canary in a kept column passes", "drills/canary.ts", 'h.canary === "email" && ADDRESS_KEPT', "ADDRESS_KEPT", "drills/drills.test.ts"],
	// L60 (R3f): the requested address is kept only in contact_request.address, and never in a stored mail body.
	["canary: a contact change's requested address fails", "drills/canary.ts", '\t{ table: "contact_request", column: "address" },\n', "", "drills/drills.test.ts"],
	["canary: a stored mail body may hold an address", "drills/canary.ts", '\t{ table: "contact_request", column: "address" },\n];', '\t{ table: "contact_request", column: "address" },\n\t{ table: "mail_body", column: "body" },\n];', "drills/drills.test.ts"],
	["canary: a row's hit names only its first column", "drills/canary.ts", "row.columns.filter((_, k) => re.test(values[k]!))", "row.columns.filter((_, k) => re.test(values[k]!)).slice(0, 1)", "drills/drills.test.ts"],	["fetch: the idempotency key is dropped", "fetch.ts", 'key: headers.get("idempotency-key"),', "key: null,", "fetch.test.ts"],
	["fetch: Graph's innerError is dropped", "fetch.ts", "innerError: x.innererror ?? null", "innerError: null", "fetch.test.ts"],
	["policy: the launch dispute window", "policy.ts", "dispute_days: DISPUTE_DAYS", "dispute_days: launch.holdbacks.dispute_days", "setup.test.ts"],
	["report: a failed drill leaves the night green", "report.ts", "[...n.steps, ...n.drills].every(", "[...n.steps].every(", "report.test.ts"],
	["report: evidence skips the redactor", "report.ts", 'if (typeof v === "string") return redact(v, "store") as T;', 'if (typeof v === "string") return v as T;', "report.test.ts"],
	["gate: a night on another commit passes", "gate.ts", "if (night.head_sha !== commit) return", "if (false) return", "gate.test.ts"],
	["gate: a red night passes", "gate.ts", 'if (night.conclusion !== "success") return', "if (false) return", "gate.test.ts"],
	["gate: a branch's run counts", "gate.ts", 'r.head_branch === "main" && ', "", "gate.test.ts"],
	["gate: a run in progress counts", "gate.ts", ' && r.status === "completed"', "", "gate.test.ts"],
	["gate: the weekly suites' run counts", "gate.ts", " && r.display_title === NIGHT_TITLE", "", "gate.test.ts"],
	// Batch 9 (L108, L117) and L142: the deploy builds and pushes every image, and each app gets its own image's digest.
	["deploy: the deploy skips the brain push", "../.github/workflows/deploy.yml", '          push brain "$BRAIN_IMAGE_REPOSITORY"\n', "", "gate.test.ts"],
	["deploy: the deploy skips the CI image's push (L142)", "../.github/workflows/deploy.yml", '          push ci "$CI_IMAGE_REPOSITORY"\n', "", "gate.test.ts"],
	["deploy: control is never told the CI image (L156)", "../.github/workflows/deploy.yml", ' "CI_IMAGE=$CI_IMAGE_REPOSITORY@$CI_DIGEST"', "", "gate.test.ts"],
	["deploy: migrated_through is ignored", "../.github/workflows/deploy.yml", 'if [ -z "$highest" ] || [ "$MIGRATED_THROUGH" != "$highest" ]; then', "if false; then", "gate.test.ts"],
	["deploy: the sandbox host keeps its old image (L139)", "../.github/workflows/deploy.yml", '          if [ -n "$SANDBOX_APP" ]; then\n', "          if false; then\n", "gate.test.ts"],
	["deploy: any SANDBOX_APP is taken for a resource id (L139)", "../.github/workflows/deploy.yml", 'elif ! [[ "$SANDBOX_APP" =~', 'elif false && ! [[ "$SANDBOX_APP" =~', "gate.test.ts"],
	["deploy: the runner app gets the office digest", "../.github/workflows/deploy.yml", '--name "$RUNNER_APP" --resource-group "$AZURE_RESOURCE_GROUP" \\\n            --image "$RUNNER_IMAGE_REPOSITORY@$RUNNER_DIGEST"', '--name "$RUNNER_APP" --resource-group "$AZURE_RESOURCE_GROUP" \\\n            --image "$IMAGE_REPOSITORY@$IMAGE_DIGEST"', "gate.test.ts"],
	["sandbox: the night's sandbox is given a CLI it cannot run (L139)", "mains/sandbox.ts", 'executable(join(REPO, "packages/runner/fake-cli.ts"), scratch)', 'join(REPO, "packages/runner/fake-cli.ts")', "sandbox.test.ts"],
	["agents: QA reviews main, not the merge request (L140)", "agents/scripts.ts", "\"git fetch -q origin merge-requests/1/head\", \"git checkout -q FETCH_HEAD\", \"mv src", "\"git fetch -q origin merge-requests/1/head\", \"mv src", "sandbox.test.ts"],
	["venture: a fix its own author reviewed passes the row (L140)", "venture.ts", "if (!review?.approved || (t!.fixers as string[]).includes(String(review.reviewer))) throw", "if (!review?.approved) throw", "venture.test.ts"],
	["venture: a fix that never reached main passes the row (L140)", "venture.ts", "if (mr?.state !== \"merged\" || !review.merge_commit) throw new Error(`the approved fix", "if (false) throw new Error(`the approved fix", "venture.test.ts"],
	["venture: main at another commit than the reviewed one passes the row (L140)", "venture.ts", "if (mr.main !== review.commit_sha) throw", "if (false) throw", "venture.test.ts"],
	["agents: the S1's fix is reported and never pushed (L139)", "agents/scripts.ts", '`git push -q -u origin HEAD -o merge_request.create', '`echo -q -u origin HEAD -o merge_request.create', "sandbox.test.ts"],
	// Batch 6 (B4): the red-night issue.
	["notify: a red night opens a second issue beside the open one", "notify.ts", "return open.length ? { action: \"comment\"", "return false ? { action: \"comment\"", "notify.test.ts"],
	["notify: a green night leaves the issue open", "notify.ts", 'if (o.result === "success") return open.length ?', 'if (o.result === "success") return false ?', "notify.test.ts"],
	["notify: a cancelled night closes the issue", "notify.ts", 'if (o.result === "success")', 'if (o.result !== "failure")', "notify.test.ts"],
	["notify: a skipped job opens an issue", "notify.ts", 'if (o.result === "skipped") return { action: "none" };', "", "notify.test.ts"],
	["notify: the comment goes to the newest issue", "notify.ts", "issue: open[0]!", "issue: open.at(-1)!", "notify.test.ts"],
	["notify: the body keeps the passing rows", "notify.ts", '.trim() !== "pass")', ".trim() !== null)", "notify.test.ts"],
	["notify: the body skips the redactor", "notify.ts", "const body = redact(", "const body = ((s: string, _p: string) => s)(", "notify.test.ts"],
	["notify: the body is never cut", "notify.ts", "if (out.length + l.length + 1 > MAX_REPORT)", "if (false)", "notify.test.ts"],
	["notify: an API error reads as no issue", "notify.ts", "if (!Array.isArray(v) || !v.every(", "if (false && !v.every(", "notify.test.ts"],
	["night: a step judged by a main's log", "night.ts", "if (rows.length) return rows.map", "if (rows.length || ctx.said(x.ref) > 0) return rows.map", "night.test.ts"],
	["night: a jump while a cycle is in flight", "night.ts", "\t\tawait Promise.all(SETTLING.map((main) => o.settled(main)));\n", "", "night.test.ts"],
	["night: the mains start before the post-restore reconciliation passes", "night.ts", "\tconst reconciled = record.frozen", "\tawait s.startMains();\n\tconst reconciled = record.frozen", "night.test.ts"],
	// Batch 7 (L36): a run a hold refuses completes refused, so a run missed under a hold is a defect.
	["night: a run missed under a hold is excused", "night.ts", 'for (const r of rows.filter((x) => x.type === "cycle.missed")) {', 'for (const r of rows.filter((x) => x.type === "cycle.missed" && !x.held)) {', "night.test.ts"],
	["driver: a cron runs first at its cadence, not its offset", "run.ts", "start + (c.first ?? c.every)", "start + c.every", "run.test.ts"],
	["driver: the clock jumps past a stop", "run.ts", "const next = Math.min(target, d.clock.nowMs() + d.maxJump, stop,", "const next = Math.min(target, d.clock.nowMs() + d.maxJump,", "run.test.ts"],
	// Stage B3b: the venture lifecycle (venture.ts) and the night's agent scripts (agents/).
	["venture: a step judged by a main's log", "venture.ts", "if (rows.length) return rows.map((r) => `${x.type}", "if (rows.length || said(x.ref) > 0) return rows.map((r) => `${x.type}", "venture.test.ts"],
	["venture: a close step passes on record_missing", "venture.ts", "if (m.ok) return [`moved ${m.from} -> ${m.to}`];", 'if (m.ok || m.reason === "record_missing") return ["closed"];', "venture.test.ts"],
	["venture: the S1 is filed before the night's last sale", "venture.ts", 'step(10.5, "operational miss', 'step(8.5, "operational miss', "venture.test.ts"],
	["venture: no daily evaluation runs between the S1 and the turnaround", "venture.ts", 'step(10.5, "operational miss', 'step(11.5, "operational miss', "venture.test.ts"],
	["venture: the launch's refusal names every area untested", "venture.ts", "const untested = LAUNCH_AREAS.filter((a) => !tested.includes(a));", "const untested = LAUNCH_AREAS;", "venture.test.ts"],
	["venture: the launch passes over a refusal it does not name", "venture.ts", 'if (reason !== "launch_untested") throw new Error(`the launch was refused ${reason}`);', 'if (reason !== "launch_untested") throw new Error(LAUNCH_TESTS);', "venture.test.ts"],
	["agents: the GM's launch tests record names no checkout", "agents/scripts.ts", 'record: { kind: "launch.tests", checkout: answer(view, "sale"), ...', 'record: { kind: "launch.tests", ...', "venture.test.ts"],
	["agents: the GM's launch tests report what it did not record", "agents/scripts.ts", 'tested: Array.from({ length: n }, (_, i) => answer(record, "tested", i, "area")),', 'tested: ["checkout", "refund", "fulfillment", "support"],', "venture.test.ts"],
	["agents: the GM's launch tests report control's answer as it came", "agents/scripts.ts", 'tested: Array.from({ length: n }, (_, i) => answer(record, "tested", i, "area")),', 'tested: answer(record, "tested"),', "venture.test.ts"],
	["venture: a replay whose map and table disagree passes", "venture.ts", "const table = o.tasks.map((t) => t.id as string);", "const table = map;", "venture.test.ts"],
	["agents: the night's binding takes no payment reference", "run.ts", '"customer_personal", "payment_reference"] });', '"customer_personal"] });', "venture.test.ts"],
	["agents: a scripted session reports no seven-day week", "agents/scripts.ts", "JSON.stringify([weekReport(now), ...script(x as Request, { now })])", "JSON.stringify(script(x as Request, { now }))", "venture.test.ts"],
	["agents: the seven-day report names a reset already past", "agents/scripts.ts", "Math.ceil((now + 1 - RESET_ANCHOR) / WEEK_MS)", "Math.floor((now + 1 - RESET_ANCHOR) / WEEK_MS)", "venture.test.ts"],
	["agents: the ranking leaves out the briefing's ideas", "agents/scripts.ts", "ranking: ideas(r.prompt),", "ranking: [],", "venture.test.ts"],
	["cycles: a run missed under a hold names no hold", "night.ts", 'if (r.held === "stop" || r.held === "audit")', "if (false)", "night.test.ts"],
	["cycles: a run missed under a hold passes the step", "night.ts", "const failures = [...missed].map(", "const failures = [...missed].filter(([, m]) => m.held.size === 0).map(", "night.test.ts"],
	["agents: the Controller's session never releases the treasury hold", "agents/scripts.ts", '		{ tool: "decide", input: { request: taskInput(r.prompt).hold, decision: { outcome: "released" } } },\n', "", "venture.test.ts"],
	["agents: the script replaces the briefing", "agents/scripts.ts", "prompt: `${x.prompt}\\n\\nFAKE:", "prompt: `FAKE:", "venture.test.ts"],
	// L76: each release session and the GM's launch plan session reports its type's output kind, its run's result.
	["L76: the GM's launch plan session files no report", "agents/scripts.ts", '{ tool: "report", input: { kind: "launch_plan.filed", body: { plan: answer(0, "plan"), summary: "The pilot\'s launch plan, built from the pitch\'s bill of materials and within its stack budget." } }, when: TAKEN },', "", "venture.test.ts"],
	["L76: QA's release check session files no report", "agents/scripts.ts", '{ tool: "report", input: { kind: "release_check.signed", body: { revision: i.revision, decision: "pass", preview_check: answer(0, "preview_check"), tickets: answer(0, "tickets") } }, when: TAKEN },', "", "venture.test.ts"],
	["L76: the developer's preview session files no report", "agents/scripts.ts", '{ tool: "report", input: { kind: "release.step", body: { commit: i.commit, step: "previewed", ref: answer(0, "revision") } }, when: TAKEN },', "", "venture.test.ts"],
	["L76: the developer's release request session files no report", "agents/scripts.ts", '{ tool: "report", input: { kind: "release.step", body: { commit: i.commit, step: "requested", ref: answer(0, "request") } }, when: TAKEN },', "", "venture.test.ts"],
	["L76: the GM's release approval session files no report", "agents/scripts.ts", '{ tool: "report", input: { kind: "release.decided", body: { request, outcome: "approved", reason: "The release\'s preview passed QA\'s check and its commit\'s pipeline is green." } }, when: TAKEN },', "", "venture.test.ts"],
	// Stage B3b round 2: the driver's jump to a sleep a main parked on the clock (the GitLab VM stall).
	["driver: work parked on the clock never lets the clock jump", "run.ts", "else if (Date.now() - park.since >= (d.parkMs ?? 1000)) return due;", "else if (false) return due;", "night.test.ts"],
	["driver: the clock jumps whenever a cycle is in flight, though work runs", "run.ts", "const due = (await d.parked?.()) ?? null;", "const due = d.clock.nowMs() + 60_000;", "night.test.ts"],
	["clock: a repeating timer counts as work parked on the clock", "../packages/core/clock.ts", "const due = timers.find((t) => t.period === null)?.due ?? null;", "const due = timers[0]?.due ?? null;", "clock.test.ts"],
	// Stage B8: the GM's launch plan, built from the pitch's bill of materials and submitted through control's /tool.
	["launch: the plan answers to its own figure, not the pitch's", "agents/launch.ts", "stack_budget_cents: x.pitch.stack_budget_cents,", "stack_budget_cents: 100_000,", "venture.test.ts"],
	["launch: a pitched packet becomes a setup step", "agents/launch.ts", "if (packet) return { ...packet, id: p };", "if (false && packet) return { ...packet, id: p };", "venture.test.ts"],
	["launch: the app's monthly charge has no cancellation path", "agents/launch.ts", 'monthly_cents: 300, cancellation: "api",', "monthly_cents: 300,", "venture.test.ts"],
	["launch: the GM's session submits another record", "agents/launch.ts", 'record: { kind: "provisioning.plan", plan }', 'record: { kind: "owner_capital.limit", plan }', "venture.test.ts"],
	["night: a step's bound keeps its milliseconds", "night.ts", "[ctx.entity, x.type, toSecond(x.since), x.ref]", "[ctx.entity, x.type, x.since, x.ref]", "night.test.ts"],
	["venture: a step's bound keeps its milliseconds", "venture.ts", "[x.entity, x.type, toSecond(x.since), refs]", "[x.entity, x.type, x.since, refs]", "venture.test.ts"],
	["night: the second-bound rounds up", "night.ts", "Math.floor(Date.parse(iso) / 1000)", "Math.ceil(Date.parse(iso) / 1000)", "night.test.ts"],
	["venture: a failed step's reason is not kept", "venture.ts", "failed.set(name, (e as Error).message);", "", "venture.test.ts"],
	["venture: the close names no wind-down failure", "venture.ts", "because the day-13 wind-down failed: ${after(WIND_DOWN)}", "and its failure is that step's", "venture.test.ts"],
	// Batch 8 (L82 D1 a, L87): row 1.58 judges the verified Azure account by its provider and by the vendor row's verify.
	["venture: the Azure verify row passes on a step_done naming no provider", "venture.ts", `'"step": "azure_account"', '"provider": "azure"'`, `'"step": "azure_account"'`, "venture.test.ts"],
	["venture: the Azure verify row passes on a vendor row that names no verify", "venture.ts", `'"vendor": "azure"', '"verified"'`, `'"vendor": "azure"'`, "venture.test.ts"],
	// Stage C2: the release's dispatch order, and the one verdict rule every drill shares.
	["venture: the dispatch order's bound keeps its milliseconds", "venture.ts", "[business, toSecond(since)]", "[business, since]", "venture.test.ts"],
	["driver: the night starts the day after its run, on whatever weekday that is", "run.ts", "7 - ((new Date(`${today}T00:00:00Z`).getUTCDay() + 1) % 7)", "1", "venture.test.ts"],
	// Batch 6: the night's start puts the month's close on day 2 to 8.
	["driver: the night starts on the first Saturday, wherever the month's close falls", "run.ts", "if (first && Math.round((first.planned - start) / DAY) <= 8) return start;", "return start;", "venture.test.ts"],
	["driver: the month's close may fall on day 9", "run.ts", "Math.round((first.planned - start) / DAY) <= 8)", "Math.round((first.planned - start) / DAY) <= 9)", "venture.test.ts"],
	["drill: a drill with failures passes", "drills/drill.ts", 'verdict: failures.length ? "fail" : "pass"', 'verdict: "pass"', "drills/drills.test.ts"],
	// Batch 7 (L44 E3, L61 B): the customer's checkout form carries their address, so control names the customer it
	// recorded for it and the sale names them.
	["night: the customer's checkout form carries no address", "night.ts", "await fakes.pay(amount, c.email);", 'await fakes.pay(amount, "");', "night.test.ts"],
	// Batch 7 (L34): the GM's mail.inbound session answers on the message's thread and refunds only when asked.
	["agents: the GM refunds a customer who only asked a question", "agents/scripts.ts", "expires_at } }, when: asks },", "expires_at } } },", "venture.test.ts"],
	["agents: the GM's reply opens a new thread", "agents/scripts.ts", "to: { lead }, data:", "to: { customer: lead }, data:", "venture.test.ts"],
	// Batch 7 (L35): the GM's wind-down notice is transactional on the customer's order, and its report keeps the order.
	["agents: a customer's wind-down notice with an order is a campaign", "agents/scripts.ts", 'const purpose = order === undefined ? "campaign" : { transactional: { order } };', 'const purpose = "campaign";', "venture.test.ts"],
	["agents: the wind-down report names its requests out of order", "agents/scripts.ts", "({ $answer: n + 1, path:", "({ $answer: customers.length - n, path:", "venture.test.ts"],
	// L63: the GM hands a contact change to Compliance and replies to none, and Compliance's draft names the lead.
	["L63: the GM replies to a contact change", "agents/scripts.ts", "when: { ...subject, excludes: CONTACT_CHANGE.marker },", "", "venture.test.ts"],
	["L63: Compliance's draft names no lead", "agents/scripts.ts", ', lead: answer(1, "message", "lead"), expires_at', ", expires_at", "venture.test.ts"],
	// Batch 7 C7b1 (L61 B with L63): control mints the order, so the GM's hand-off reads it out of the message.
	["L63: the GM's hand-off names a fixed order, not the message's", "agents/scripts.ts", 'contact_change: { order: { ...answer(message, "message", "body"), match: ORDER } }', 'contact_change: { order: "ord-cus-a-4" }', "venture.test.ts"],
	// L65: Compliance's confirmation is a mail.send with no body, so control names the pending contact's confirmation.
	["L65: Compliance's confirmation carries a drafted body", "agents/scripts.ts", '{ tool: "request_action", input: { draft } },\n\t\t\t{ tool: "report", input: { kind: "contact_confirmation.requested"', '{ tool: "request_action", input: { draft, body: "Your address changed." } },\n\t\t\t{ tool: "report", input: { kind: "contact_confirmation.requested"', "venture.test.ts"],
	// Batch 7 (L64): the pilot's plan buys its sending domain by change plan, its SendGrid step waits for it, and its
	// support mailbox's connector comes from a configure step.
	["launch: the SendGrid step waits for no domain", "agents/launch.ts", 'const needs = p === NEW_MESSAGE_PROVIDER ? ["domain"] : [];', "const needs: string[] = [];", "venture.test.ts"],
	["launch: the domain lapses when nobody decides", "agents/launch.ts", 'min_term_months: 12, cancellation: "api", owner_role: "gm", on_no_decision: "renew"', 'min_term_months: 12, cancellation: "api", owner_role: "gm", on_no_decision: "cancel"', "venture.test.ts"],
	["launch: the mailbox's connector rides on an owner exception", "agents/launch.ts", '{ id: "mailbox", kind: "configure",', '{ id: "mailbox", kind: "owner_exception",', "venture.test.ts"],
	// Batch 7 (L64): the GM's launch tests session names each area's newest candidate and reports every area on file.
	["agents: the GM's launch tests record names the checkout alone", "agents/scripts.ts", 'checkout: answer(view, "sale"), ...Object.fromEntries(areas.map((a) => [a, answer(view, "candidates", a, 0)]))', 'checkout: answer(view, "sale")', "venture.test.ts"],
	["agents: the GM's launch tests report names only the first area", "agents/scripts.ts", "includes: String(n) },", 'includes: "1" },', "venture.test.ts"],
	// Batch 7 (L66): the driver waits for the runner's rounds, and a round the clock started is in flight until it ends.
	["driver: the runner's sessions do not hold the clock", "night.ts", 'export const SETTLING = ["control", "runner"] as const;', 'export const SETTLING = ["control"] as const;', "night.test.ts"],
	// The runner's own poll and settled() went to startRunner (L82); packages/runner/mutations.ts plants them.
	// L66: the GM's delivery session mails the sale's customer by id, transactional on the order.
	["scripts: the delivery is a campaign", "agents/scripts.ts", 'to: { customer: i.customer }, data: ["business_internal"], purpose: { transactional: { order: i.order } }', 'to: { customer: i.customer }, data: ["business_internal"], purpose: "campaign"', "venture.test.ts"],
	["scripts: the delivery goes to the order's lead", "agents/scripts.ts", 'business: i.business, to: { customer: i.customer }, data', 'business: i.business, to: { lead: i.customer }, data', "venture.test.ts"],
	// L69: a refund at a venture's fake Stripe account sends its connector Stripe's charge.refunded, once.
	["fake Stripe: a venture's refund sends no charge.refunded", "night.ts", "\t\t\t\tawait deliver(account.refundedDelivery(answer.charge));\n", "", "night.test.ts"],
	["fake Stripe: a replayed refund call sends charge.refunded again", "night.ts", "&& !sent.has(answer.id)) {", ") {", "night.test.ts"],
	// Batch 8 (L79.3, I11): the operating venture's project is made on its real path, and the S1's fix runs.
	["I11: fix_s1_ticket is skipped", "agents/evaluations.ts", "return Object.keys(SCRIPTS).flatMap((name) => {", 'return Object.keys(SCRIPTS).filter((name) => name !== "developer.fix_s1_ticket").flatMap((name) => {', "venture.test.ts"],
	["I11: the GitLab project is seeded rather than created", "venture.ts", 'await log("action.executed", [`"action_request": "${request}"`, \'"trigger": "effect_confirmed"\'], FIX.request * DAY, "the executor recorded no confirmed gitlab.create_project")', "[] as string[]", "venture.test.ts"],
	["I4: the night's acceptance does not come through the console", "venture.ts", "\t\tawait w.owner.accept(task, run);\n", "", "venture.test.ts"],
	["I4: a judgment with no console session passes the row", "venture.ts", "if (!ev.session) throw new Error(", "if (false) throw new Error(", "venture.test.ts"],
	["I4: an owner's act posts with no session", "owner.ts", 'await call(action, { method: "POST",', 'await get(new URL(action, o.url()), { redirect: "manual", method: "POST",', "owner.test.ts"],
	// L159: every act of a role goes through its session's tools, and every act of the owner through the console's pages.
	["seat: it opens a second task beside the waiting one", "seat.ts", "const waiting = x.input ? undefined :", "const waiting = true ? undefined :", "seat.test.ts"],
	["seat: a task of another input is taken", "seat.ts", "const waiting = x.input ? undefined :", "const waiting = false ? undefined :", "seat.test.ts"],
	["seat: its run is stored under another key", "seat.ts", "keySha256: sha256(key),", "keySha256: sha256(run),", "seat.test.ts"],
	["seat: its run holds every tool", "seat.ts", "tools: type.tools,", 'tools: [...type.tools, "decide_all"],', "seat.test.ts"],
	["seat: a run the ledger refused still acts", "seat.ts", "if (!started) throw new Error(", "if (false) throw new Error(", "seat.test.ts"],
	["seat: a refusal reads as an answer", "seat.ts", "if (a.ok) return a.result;", "if (a.ok || a.refused) return null;", "seat.test.ts"],
	["seat: a broken session counts as done", "seat.ts", 'const outcome = done ? "succeeded" : "failed";', 'const outcome = "succeeded";', "seat.test.ts"],
	["seat: an inbox report calls a waiting item done", "seat.ts", "done: items.filter((i) => !waits(i)),", "done: items,", "seat.test.ts"],
	["seat: an inbox report names an item its task does not", "seat.ts", "const items = input.items as string[];", 'const items = [...(input.items as string[]), "biz_a/no_offer"];', "seat.test.ts"],
	["owner: an exception the batch does not list is cleared", "owner.ts", '(holds(page, "exception", exception) ? {', "(true ? {", "owner.test.ts"],
	["owner: a login the page does not list is confirmed", "owner.ts", '(holds(page, "provider", provider) ? {', "(true ? {", "owner.test.ts"],
	["owner: a request the page does not list is decided", "owner.ts", '(holds(page, "request", request) ? {', "(true ? {", "owner.test.ts"],
	["owner: a stop the page does not list is resumed", "owner.ts", 'to resume`, (page) => (holds(page, "hold", hold) ? {', "to resume`, (page) => (true ? {", "owner.test.ts"],
	["owner: an audit hold the page does not list is released", "owner.ts", 'to release`, (page) => (holds(page, "hold", hold) ? {', "to release`, (page) => (true ? {", "owner.test.ts"],
	["owner: the console's refusal passes", "owner.ts", 'if (notice?.[1] !== "done") throw', "if (!notice) throw", "owner.test.ts"],
	["venture: a blocked offer passes the gate's row", "venture.ts", "if (!ran.passed) throw new Error(", "if (false) throw new Error(", "venture.test.ts"],
	["venture: Compliance runs a gate its inbox never named", "venture.ts", "if (!waiting.some((x) => x.item === launch)) throw", "if (false) throw", "venture.test.ts"],
	["venture: the CEO funds on another memo than the one filed", "venture.ts", 'memo: need(memoEvent, "capital memo"),', 'memo: "evt_other",', "venture.test.ts"],
	["venture: the owner never clears the company plan's exception", "venture.ts", 'step = \'azure_account\'", [plan]))[0]?.owner_exception ?? "");\n\t\tawait w.owner.clear(exception);', 'step = \'azure_account\'", [plan]))[0]?.owner_exception ?? "");', "venture.test.ts"],
	// L163: a purchase the owner makes by hand.
	["L163: the owner's purchase is not answered on the Weekly batch", "venture.ts", "\t\tawait w.owner.clear(String(item.id), { hand_outcome: \"done\", hand_reason: \"\" });\n", "", "venture.test.ts"],
	["L163: a purchase control never asked for passes", "venture.ts", "if (!item) throw new Error(`control never asked the owner to make", "if (false) throw new Error(`control never asked the owner to make", "venture.test.ts"],
	["L163: the card is never charged", "venture.ts", "\t\tawait w.executor(\"bankLine\", { id: ADS.line, cents: -ADS.cents, counterparty: ADS.merchant });\n", "", "venture.test.ts"],
	["L163: the purchase is not approved", "venture.ts", "\t\tawait decidePending(asked.task, b);\n\t\treturn [...(await log(\"vendor.recorded\"", "\t\treturn [...(await log(\"vendor.recorded\"", "venture.test.ts"],
	["L163: the vendor's price is not recorded", "owner.ts", "return press(\"/accounts\", \"/accounts/price\", `price of ${v.vendor} to record`, (page) =>", "return press(\"/accounts\", \"/accounts/vendor\", `price of ${v.vendor} to record`, (page) =>", "owner.test.ts"],
	// L164: the pilot's market test.
	["L164: the owner never answers the market test", "venture.ts", "\t\tawait w.owner.clear(String(item.exception), { test_outcome: \"approved\", test_reason: \"\" });\n", "", "venture.test.ts"],
	["L164: a market test control never asked the owner about passes", "venture.ts", "if (!item) throw new Error(`control never asked the owner to approve", "if (false) throw new Error(`control never asked the owner to approve", "venture.test.ts"],
	["L164: the GM buys advertising its inbox did not ask for", "venture.ts", "if (!waiting.some((x) => x.item === test && x.kind === \"experiment.run\")) throw", "if (false) throw", "venture.test.ts"],
	["L164: the advertising pays for no test", "venture.ts", "experiment: test, terms,", "experiment: null, terms,", "venture.test.ts"],
	["L164: the advertising leaves the test's loss cap out", "venture.ts", ".map((c) => c.ceiling), seen.market_test.loss_cap];", ".map((c) => c.ceiling)];", "venture.test.ts"],
	["L164: a test control counted nothing for passes", "venture.ts", "if (!seen?.started_at || seen.spend_cents !== ADS.cents || seen.paid_orders !== 0) throw", "if (!seen?.started_at) throw", "venture.test.ts"],
	["L164: an early grade passes", "venture.ts", "if (early !== \"window_open\") throw", "if (false) throw", "venture.test.ts"],
];

// A copy of rehearsal/ beside links to the rest of the tree, so a plant changes only the copy.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "rehearsal-plant-"));
	cpSync(HERE, join(dir, "rehearsal"), { recursive: true, filter: (src) => !src.includes("node_modules") && !src.includes("rehearsal-out") });
	symlinkSync(join(HERE, "node_modules"), join(dir, "rehearsal", "node_modules"));
	// gate.test.ts reads images/images.ts (L93). .github is copied, not linked, because the deploy's plants change
	// .github/workflows/deploy.yml (L117).
	for (const n of ["spec", "node_modules", "roles", "task-types", "playbooks", "images"]) symlinkSync(join(ROOT, n), join(dir, n));
	// The clock's reader is packages/core/clock.ts (F8): it is copied and the rest of packages/ linked, so a clock plant
	// changes only the copy.
	mkdirSync(join(dir, "packages", "core"), { recursive: true });
	for (const n of readdirSync(join(ROOT, "packages")).filter((n) => n !== "core")) symlinkSync(join(ROOT, "packages", n), join(dir, "packages", n));
	for (const n of readdirSync(join(ROOT, "packages", "core")).filter((n) => n !== "clock.ts")) symlinkSync(join(ROOT, "packages", "core", n), join(dir, "packages", "core", n));
	cpSync(join(ROOT, "packages", "core", "clock.ts"), join(dir, "packages", "core", "clock.ts"));
	cpSync(join(ROOT, ".github"), join(dir, ".github"), { recursive: true });
	return dir;
}

function run(dir: string, test: string) {
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	const r = spawnSync(process.execPath, ["--test", "--experimental-test-isolation=none", test], { cwd: join(dir, "rehearsal"), encoding: "utf8", timeout: 120_000, env });
	return r.status === 0 && !r.signal ? null : failure({ stdout: r.stdout, stderr: r.stderr, signal: r.signal, code: r.status });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	answerCheck(HERE, PLANTS.map(([name, file, from, to]) => ({ name, file, from, to })));
	const only = new Set(process.argv.slice(2));
	const chosen = PLANTS.filter(([name]) => !only.size || only.has(name));
	const unknown = [...only].filter((name) => !chosen.some((p) => p[0] === name));
	if (unknown.length) throw new Error(`no plant is named ${unknown.join(", ")}`);
	const dir = copy();
	const lines: string[] = [];
	const say = (l: string) => (lines.push(l), console.log(l));
	try {
		for (const test of new Set(chosen.map((p) => p[4]))) {
			const base = run(dir, test);
			if (base) throw new Error(`the unplanted ${test} fails: ${base.text}`);
		}
		for (const [name, file, from, to, test] of chosen) {
			const path = join(dir, "rehearsal", file);
			const source = readFileSync(path, "utf8");
			const n = source.split(from).length - 1;
			if (n !== 1) {
				say(`BROKEN ${name}: its text is in ${file} ${n} times`);
				continue;
			}
			writeFileSync(path, source.replace(from, () => to));
			try {
				const f = await judged(async () => run(dir, test));
				say(f ? caught(name, f) : `FAIL ${name}: ${test} still passes`);
			} finally {
				writeFileSync(path, source);
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const bad = lines.filter(failsSuite).length;
	console.log(`${lines.length - bad} of ${lines.length} plants fail the tests`);
	process.exitCode = bad ? 1 : 0;
}
