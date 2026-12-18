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
			"Which task types carry the release acts? roles/qa signs a release check with `decide`, roles/developer requests `deploy.release` with `request_action`, and spec 16 has the GM approve it, but no registered task type grants those tools to those roles, so the runner can start no session for them. Recommended: register qa.release_check (decide), developer.release (request_action) and gm.release_approval (decide), each with its evaluation set, opened when a preview is recorded, when QA passes it, and when the request waits on the GM.",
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

export async function evidence(ctx: Ctx, x: Expect): Promise<string[]> {
	const rows = await ctx.q(EVIDENCE_SQL, [ctx.entity, x.type, x.since, x.ref]);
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

// Every cycle control ran completed by its deadline: from cycle.completed and cycle.missed on the event log.
export const CYCLES_SQL = `select payload ->> 'cycle' as cycle, type, count(*)::int as n from event
	where entity = $1 and type in ('cycle.completed', 'cycle.missed') group by 1, 2 order by 1, 2`;
export function cyclesOnTime(rows: readonly { cycle: string; type: string; n: number }[]): { evidence: string[]; failures: string[] } {
	return {
		evidence: rows.filter((r) => r.type === "cycle.completed").map((r) => `${r.cycle} completed ${r.n}`),
		failures: rows.filter((r) => r.type === "cycle.missed").map((r) => `${r.cycle} missed ${r.n}`),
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
