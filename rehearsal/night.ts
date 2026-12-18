// The night's composition (build plan PR-17; docs/spec/14-operating-loop.md#nightly-rehearsal): what each scripted
// step expects on the event log and needs from control, when the clock may jump, and the order a restore follows.
// run.ts wires these to the cluster, the mains and the audit job. A step's evidence is always a query on the event log.
// A main's log or answer is never evidence: a failure only quotes how often the logs name the step's ref.
import { type Customer, type CustomerId, customer, SCRIPT, type Scripted } from "./customers.ts";
import type { RestoreRecord } from "./drills/restore.ts";
import type { StepDef } from "./run.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export type Query = (sql: string, args: unknown[]) => Promise<Record<string, unknown>[]>;
// A producer a step's record needs: one of control's cycles or ports, as control's findings name them, or a route or
// operation outside control.
export type Need = `cycle ${string}` | `port ${string}` | `question ${QuestionKey}`;
// The step's record: an event of `type` whose payload's text contains `ref`, recorded at or after `since`. `found` is
// what the path got to on its way, quoted when the record is missing.
export type Expect = { type: string; ref: string; since: string; needs: readonly Need[]; found?: string };
export type Ctx = { q: Query; entity: string; findings: () => readonly string[]; said: (ref: string) => number };

export const EVIDENCE_SQL = `select chain || ':' || seq || ' ' || id as ev from event
	where entity = $1 and type = $2 and at >= $3::timestamptz and strpos(payload::text, $4) > 0 order by chain, seq`;

// The owner's and lead's open questions a step waits on: the spec states no path that records the step, so the step
// fails with the question until it is decided. Each is asked in the night's report as written here.
export const QUESTIONS = {
	"first-contact":
		"Which route or agent tool records a customer's first contact? Spec 07 has control record the first address a customer gives as confirmed (customer_contact), but nothing calls recordContact for one: its only caller is G-23's contact change, and a confirmation link exists only for a changed address. So a signup records nothing. Recommended: the venture's signup form posts to a control route on the executor's public host, which records the address confirmed through recordContact.",
	"offer-refund-window":
		"Where does a sale's refund window come from until the offer registry (G-49, PR-14) stores offers? The daily reconcile reads processor events (spec 14), and postProcessorEvents opens each sale's holdbacks as obligations, but it needs the offer's refund window and delivery date, which no record holds, so no process posts a sale. Its G-14 check would also refuse the rehearsal policy's 7-day dispute window (L10) against the Stripe manifest's 120 days. Recommended: PR-14's offer registry stores each offer's refund window and delivery date under its G-49 digest, the checkout names the offer, and the reconcile reads the window from it; until then the night holds this step open.",
	"customer-mail":
		"Who answers a customer's mail and files the refund it asks for? An inbound message opens a P0 mail.inbound task (spec 14, task types), but no task-type file describes that work, no agent tool reads a message, and no registered task type grants request_action, so no agent can draft the reply or request the refund. The spec has the owner accept the task. Recommended: add a mail.inbound task-type file for the venture's GM with a read_message tool over the stored message and request_action for refund and draft.send, so the owner accepts only what the GM requests.",
	"mail-sender":
		"Does G-25 allow a customer's own address where the spec stores it? Spec 08 stores an inbound mail's sender so a reply can name it (a sender that is not one mail address is stored as none, so no reply can name it), and spec 07 has the executor write mail_message from a mail connector's delta answers. G-25 says customer data never reaches storage, and the canary drill sends its email canary as a mail's sender. The subject and body go through core's store redactor, so only the sender lands, in mail_message.from_address. Recommended: G-25 counts an address the spec keeps to reach a customer, a mail's sender in mail_message.from_address and a customer_contact row, as allowed storage, as it counts the vault; the drill keeps sending its email canary as a sender and passes a hit only in that column.",
	"wind-down-task":
		"From which task does the CEO request a venture's wind-down? Authority takes a request only from a task in the request's business (each request carries the business and the task, spec 04), and every task type the CEO runs is the entity's: ceo.capital_review and ceo.review_manager open with no business. roles/ceo has the CEO decide wind-downs, and the director's lifecycle work for a venture in watch while no director exists, but no task type puts the CEO, or a director, in a venture's business. Recommended: authority takes venture.wind_down from the CEO's weekly ceo.capital_review task for any venture of its entity, since the capital review makes the allocation decisions (spec 14's cycle table) and already grants submit; the independent challenge still comes first.",
	"stop-cycles":
		"Is a cycle run that an owner stop refuses a missed run? Spec 03 has the owner stop freeze everything, reads included, and spec 14 records a run that does not end by its deadline as missed; only the processor backfill (spec 14) says that a backfill a stop refuses is in the run's output and runs again next time. So the stop drill's day fails mail.subscriptions and self_hosted.version_check, whose Graph and GitLab calls the stop refuses. Recommended: a cycle whose provider call an owner stop refuses ends with that refusal in its output, as the backfill does, and runs again after owner.resume; the watchdog does not count it missed.",
	"tamper-recovery":
		"What ends the tamper drill's audit hold? Spec 04 and spec 17 say only the owner releases an audit hold, and spec 17 keeps a break open until a later audit.verified, but neither the build plan's drill nor the runbook has a step that restores the edited event or releases the hold. So the hold freezes the entity's external writes, such as Graph subscription renewals, for the rest of the night. Recommended: once the drill is judged, the night acts as the owner: it restores the event's payload from its segment copy as the table's owner, waits for the next audit.verified, and releases the audit hold through the console's release route.",
	"month-close":
		"What closes a month? Spec 07 has control write closed_period \"when the Controller closes a month\", and spec 05 has closing a month record period.closed, which nothing reopens. But controller.monthly_close grants only query, report and propose_improvement, its output is a close.package report the independent reviewer accepts, and control's report tool stores the report and closes nothing; ledger's closePeriod has no caller. So the package lands, close.monthly completes, and no period closes. Recommended: when control accepts a controller.monthly_close run, after the reviewer, it closes the month the task's input names through ledger's closePeriod, in the acceptance's transaction, and never a month the report names that the input does not.",
	dispute:
		"What does a customer's dispute record? Spec 08 has the Stripe connector receive webhooks for sales, refunds and payouts only, and spec 11 names no dispute trigger for a case, so the executor answers charge.dispute.created and stores nothing. Recommended: the Stripe connector stores charge.dispute.created as a processor event, and the reconcile opens a case for the Controller with the dispute holdback spec 05 names.",
	// A new venture's deploy path (stage B5's spec questions 1 to 5, and release-tasks from stage B6). Until each is
	// decided the night creates the state it waits for in setup, and shows that state as a seeded row, never a pass.
	"deploy-path": {
		"venture-apps":
			"Which apps are a venture's? Spec 16 names the release revision `<app>--<the commit's first 12 digits>` and says a pass on another app's preview does not count, but nothing binds an app to its venture: the deployer acts on any app the caller names in VENTURE_APPS's resource group. Recommended: the launch plan's apply tags each app `office-business=<id>`, and the deployer refuses an app tagged for another business as `not_venture_app`.",
		preview:
			"Who asks for a preview? Spec 16 says only a commit with green CI gets a preview and that a preview takes no capability, but names no requester, so the executor's /deploy/preview has no caller. Recommended: the developer's run asks with `submit`, record kind `release.preview`, and spec 16 says so.",
		"install-ci":
			"When does installCi run? The executor's /deploy/install puts the CI template and the license exceptions into the venture's project, and the spec names no trigger. Recommended: the launch plan's GitLab project step runs it, with control's open license exceptions, which control sends because the executor cannot read the license_exception case events.",
		"connector-rows":
			"Who creates a venture's connector rows? Spec 03's connector lifecycle runs proposed, approved, tested, live, with the owner recording manual bootstrap steps, and spec 18 says hosting and runners come by change plan, but no process writes a connector row, so the night's pilot has no azure-containerapps connector. Recommended: spec 03 says the apply of a hosting or runner step writes the connector `approved`, the first successful call makes it `tested`, and a company-internal provider with no owner bootstrap goes `live`.",
		"gitlab-project":
			"How is a venture's GitLab project created? Spec 18 gives the source host through 'a typed action for anything else' and names no kind, so no process creates the project, its runner or its Container Apps app. Recommended: name the action kind `gitlab.create_project`, approved by the GM within the venture, or make the project, runner and app change-plan steps of the launch plan.",
		"release-tasks":
			"Which task types carry the release acts and the GM's launch plan? roles/qa signs a release check with `decide`, roles/developer requests `deploy.release` with `request_action`, spec 16 has the GM approve it, and roles/gm has the GM turn the bill of materials into a provisioning plan at Incubate and `submit` it, but no registered task type grants those tools to those roles (the GM's are gm.daily_review and gm.library_update, which grant neither), so the runner can start no session for them. Recommended: register gm.launch_plan (submit), opened when the venture enters Incubate, and qa.release_check (decide), developer.release (request_action) and gm.release_approval (decide), opened when a preview is recorded, when QA passes it, and when the request waits on the GM, each with its evaluation set.",
	},
} as const;

// A question's key: the name of a top-level question, or `<group>/<name>` for one in a group.
type Questions = typeof QUESTIONS;
export type QuestionKey = { [K in keyof Questions]: Questions[K] extends string ? K : `${K}/${keyof Questions[K] & string}` }[keyof Questions];
export function questionText(key: QuestionKey): string {
	const [group, name] = key.split("/") as [keyof Questions, string | undefined];
	const q: string | Readonly<Record<string, string>> = QUESTIONS[group];
	return typeof q === "string" ? q : q[name ?? ""]!;
}

// What the missing record lacks: a cycle or port control names as a finding, or an open question with its text. A step
// whose needs control all has, and which waits on no question, is a defect.
export function blame(needs: readonly Need[], findings: readonly string[]): string {
	const lacking = needs.flatMap((n) => {
		if (n.startsWith("question ")) return [`owner question: ${questionText(n.slice("question ".length) as QuestionKey)}`];
		const f = findings.find((x) => x.startsWith(`${n}:`));
		return f ? [`control lacks ${f}`] : [];
	});
	return lacking.length ? lacking.join("; ") : `a defect: control lacks none of ${needs.join(", ")}`;
}

// append_event stamps an event's `at` to the whole second (date_trunc('second', clock_timestamp())), so an event recorded
// in the same second as a bound carries an earlier stamp than the bound itself: a bound on `at` is its whole second.
export const toSecond = (iso: string) => new Date(Math.floor(Date.parse(iso) / 1000) * 1000).toISOString();

export async function evidence(ctx: Ctx, x: Expect): Promise<string[]> {
	const rows = await ctx.q(EVIDENCE_SQL, [ctx.entity, x.type, toSecond(x.since), x.ref]);
	if (rows.length) return rows.map((r) => String(r.ev));
	throw new Error(`no ${x.type} naming ${x.ref} since ${x.since}${x.found ? `; ${x.found}` : ""} (the mains' logs name it ${ctx.said(x.ref)} times, which is not evidence): ${blame(x.needs, ctx.findings())}`);
}

// A sale's charge as the executor stored it (processor_event, from the webhook or the daily backfill), and the event
// key its holdbacks open under: `<connector>/<event>/holdback.<kind>` (packages/control/ledger/processor.ts).
export const SALE_SQL = `select connector, id from processor_event where entity = $1 and type = 'charge.succeeded' and charge = $2`;

// What a customer does at a provider: the executor main's fakes, over its IPC channel.
export type Fakes = {
	pay(amount_cents: number, order: string): Promise<string>;
	dispute(charge: string, amount_cents: number): Promise<unknown>;
	mail(from: string, subject: string, body: string): Promise<string>;
};

const CHECK_AFTER = DAY + 10 * HOUR;

// customers.ts's script as steps: each act at its virtual day, at the fake the customer uses, and its check a day and
// ten hours later, past the daily cycles' deadlines, on the event log.
export function scriptSteps(ctx: Ctx, fakes: Fakes, iso: (at: number) => string, script: readonly Scripted[] = SCRIPT): StepDef[] {
	const charges = new Map<CustomerId, { charge: string; amount: number }>();
	const chargeOf = (c: Customer) => charges.get(c.id) ?? Promise.reject(new Error(`${c.id} has no charge to act on`));
	const steps: StepDef[] = [];
	for (const s of script) {
		const c = customer(s.customer);
		const at = s.day * DAY;
		const check = (what: string, expect: () => Promise<Omit<Expect, "since">>) =>
			steps.push({ name: `day ${s.day}: ${c.id} ${what}, recorded`, at: at + CHECK_AFTER, act: async () => evidence(ctx, { ...(await expect()), since: iso(at) }) });
		const act = (what: string, run: () => Promise<string>) => steps.push({ name: `day ${s.day}: ${c.id} ${what}`, at, act: async () => [await run()] });
		// The message's Graph id, which its mail.inbound task's task.created names.
		const messages = new Map<string, string>();
		const mail = (key: string, subject: string, body: string) => async () => {
			const m = await fakes.mail(c.email, subject, body);
			messages.set(key, m.split(",")[0]!);
			return `mail ${m} at the fake Graph`;
		};
		const messageOf = (key: string) => messages.get(key) ?? Promise.reject(new Error(`${c.id}'s ${key} mail was never delivered`));
		// The inbound message opens its mail.inbound task (spec 08 and 14): the executor stores it from Graph's
		// notification, and control opens the task.
		const opensTask = (key: string) => async () => ({ type: "task.created", ref: await messageOf(key), needs: ["cycle mail.subscriptions"] as Need[] });
		switch (s.act.kind) {
			case "signup":
				check("signs up", async () => ({ type: "task.created", ref: c.email, needs: ["question first-contact"] }));
				break;
			case "pay": {
				const amount = s.act.amount_cents;
				act(`pays ${amount}`, async () => {
					const charge = await fakes.pay(amount, `ord-${c.id}-${s.day}`);
					charges.set(c.id, { charge, amount });
					return `charge ${charge} at the fake Stripe`;
				});
				// Posted, the sale opens its refund holdback as an obligation, keyed by the stored event.
				check(`pays ${amount}`, async () => {
					const { charge } = await chargeOf(c);
					const sale = (await ctx.q(SALE_SQL, [ctx.entity, charge]))[0];
					if (!sale) return { type: "obligation.opened", ref: charge, needs: ["port backfill"], found: `${charge} was never stored as a processor event` };
					return { type: "obligation.opened", ref: `${String(sale.connector)}/${String(sale.id)}/holdback`, needs: ["question offer-refund-window"], found: `stored as processor event ${String(sale.id)}` };
				});
				break;
			}
			case "ask":
				act("asks a question", mail("ask", s.act.subject, s.act.body));
				check("asks a question", opensTask("ask"));
				check("is answered", async () => ({ type: "provider.called", ref: '"operation": "draft.send"', needs: ["question customer-mail"] }));
				break;
			case "refund_request":
				act("asks for a refund", mail("refund", "Refund, please", `Please refund my order of ${s.act.amount_cents} cents.`));
				check("asks for a refund", opensTask("refund"));
				check("is refunded", async () => ({ type: "provider.called", ref: '"operation": "refund",', needs: ["question customer-mail"] }));
				break;
			case "dispute":
				act("disputes the charge", async () => {
					const { charge, amount } = await chargeOf(c);
					await fakes.dispute(charge, amount);
					return `dispute of ${charge} at the fake Stripe`;
				});
				check("disputes the charge", async () => ({ type: "case.opened", ref: (await chargeOf(c)).charge, needs: ["question dispute"] }));
				break;
		}
	}
	return steps;
}

// Every cycle control ran completed by its deadline: from cycle.completed and cycle.missed on the event log. A missed
// run planned while the owner stop or an audit hold was in force names that hold, and its owner question, and still
// fails: the step passes only with no missed run.
export const CYCLES_SQL = `select e.payload ->> 'cycle' as cycle, e.type, h.class as held, count(*)::int as n from event e
	left join lateral (select class from hold where class in ('stop', 'audit') and (scope = 'portfolio' or (scope = 'entity' and scope_ref = e.entity))
		and placed_at <= (e.payload ->> 'planned_at')::timestamptz and (released_at is null or released_at > (e.payload ->> 'planned_at')::timestamptz)
		order by class = 'stop' desc limit 1) h on e.type = 'cycle.missed'
	where e.entity = $1 and e.type in ('cycle.completed', 'cycle.missed') group by 1, 2, 3 order by 1, 2, 3`;
const HELD = { stop: ["the owner stop", "stop-cycles"], audit: ["the audit hold", "tamper-recovery"] } as const;
export function cyclesOnTime(rows: readonly { cycle: string; type: string; n: number; held?: string | null }[]): { evidence: string[]; failures: string[] } {
	const missed = new Map<string, { n: number; held: Map<keyof typeof HELD, number> }>();
	for (const r of rows.filter((x) => x.type === "cycle.missed")) {
		const m = missed.get(r.cycle) ?? { n: 0, held: new Map() };
		m.n += r.n;
		if (r.held === "stop" || r.held === "audit") m.held.set(r.held, (m.held.get(r.held) ?? 0) + r.n);
		missed.set(r.cycle, m);
	}
	const named = new Set<keyof typeof HELD>();
	const failures = [...missed].map(([cycle, m]) => {
		const under = [...m.held].map(([k, n]) => (named.add(k), `${n} under ${HELD[k][0]}`));
		return `${cycle} missed ${m.n}${under.length ? ` (${under.join(", ")})` : ""}`;
	});
	return {
		evidence: rows.filter((r) => r.type === "cycle.completed").map((r) => `${r.cycle} completed ${r.n}`),
		failures: failures.length ? [...failures, ...[...named].map((k) => `owner question: ${QUESTIONS[HELD[k][1]]}`)] : [],
	};
}

// The clock may jump only when control has no cycle in flight and Postgres runs no statement and holds no transaction.
// control's settled() waits out its cycles first, then the idle query asks Postgres.
export const idleOf =
	(o: { settled(): Promise<unknown>; idle(): Promise<boolean> }) =>
	async (): Promise<boolean> => {
		await o.settled();
		return o.idle();
	};

export type RestoreSteps = {
	stopMains(): Promise<void>;
	// The recovery to a point in time and the audit job's restore (drills/restore.ts pitr).
	recover(): Promise<RestoreRecord>;
	// The audit job's reconcile, its JSON lines.
	reconcile(): Promise<Record<string, unknown>[]>;
	startMains(): Promise<void>;
};
export type Restored = { record: RestoreRecord; reconciled: Record<string, unknown>[]; restarted: boolean };

// Lead decision L21: the mains stay stopped through the recovery, the audit job's restore and the reconciliation that
// follows it, and start again, so external writes resume, only when that reconciliation recorded no unexplained effect.
export async function restoreInOrder(s: RestoreSteps): Promise<Restored> {
	await s.stopMains();
	const record = await s.recover();
	const reconciled = record.frozen ? [] : await s.reconcile();
	const clean = reconciled.some((l) => l.type === "audit.reconciled") && !reconciled.some((l) => l.type === "effect.unexplained");
	if (clean) await s.startMains();
	return { record, reconciled, restarted: clean };
}

export function restartFailures(r: Restored): string[] {
	if (r.restarted) return [];
	const found = r.reconciled.filter((l) => l.type !== "audit.reconciled").map((l) => JSON.stringify(l));
	return [`the mains stay stopped: the reconciliation after the restore ${r.record.frozen ? "could not run under the freeze" : `did not pass: ${found.join("; ") || "no audit.reconciled line"}`}`];
}
