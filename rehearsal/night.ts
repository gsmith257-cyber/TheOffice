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
export type Need = `cycle ${string}` | `port ${string}` | `route ${string}` | `operation ${string}`;
// The step's record: an event of `type` whose payload's text contains `ref`, recorded at or after `since`.
export type Expect = { type: string; ref: string; since: string; needs: readonly Need[] };
export type Ctx = { q: Query; entity: string; findings: () => readonly string[]; said: (ref: string) => number };

export const EVIDENCE_SQL = `select chain || ':' || seq || ' ' || id as ev from event
	where entity = $1 and type = $2 and at >= $3::timestamptz and strpos(payload::text, $4) > 0 order by chain, seq`;

// Needs that no control finding names, with what is missing.
export const OUTSIDE: Readonly<Record<string, string>> = {
	"route signup": "no public route records a signup or its confirmation; only the agent tool packages/control/tools/contact.ts records a contact",
	"operation cancel": "the processor manifest has no subscription cancel operation, only pause",
};

// What the missing record lacks: each need control names as a finding is stage B1's; a need outside control is named
// with its reason; and a step whose needs control all has is a defect.
export function blame(needs: readonly Need[], findings: readonly string[]): string {
	const lacking = needs.flatMap((n) => {
		const f = findings.find((x) => x.startsWith(`${n}:`));
		return f ? [`B1 ${f}`] : OUTSIDE[n] ? [`not B1's, ${n}: ${OUTSIDE[n]}`] : [];
	});
	return lacking.length ? lacking.join("; ") : `a defect: control lacks none of ${needs.join(", ")}`;
}

export async function evidence(ctx: Ctx, x: Expect): Promise<string[]> {
	const rows = await ctx.q(EVIDENCE_SQL, [ctx.entity, x.type, x.since, x.ref]);
	if (rows.length) return rows.map((r) => String(r.ev));
	throw new Error(`no ${x.type} naming ${x.ref} since ${x.since} (the mains' logs name it ${ctx.said(x.ref)} times, which is not evidence): ${blame(x.needs, ctx.findings())}`);
}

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
		const mail = (subject: string, body: string) => () => fakes.mail(c.email, subject, body).then((m) => `mail ${m} at the fake Graph`);
		switch (s.act.kind) {
			case "signup":
			case "confirm":
				check(s.act.kind === "signup" ? "signs up" : "confirms", async () => ({ type: "agent.tool_called", ref: "contact", needs: ["route signup", "cycle venture.daily_review"] }));
				break;
			case "pay": {
				const amount = s.act.amount_cents;
				act(`pays ${amount}`, async () => {
					const charge = await fakes.pay(amount, `ord-${c.id}-${s.day}`);
					charges.set(c.id, { charge, amount });
					return `charge ${charge} at the fake Stripe`;
				});
				check(`pays ${amount}`, async () => ({ type: "obligation.opened", ref: (await chargeOf(c)).charge, needs: ["cycle reconcile.daily"] }));
				break;
			}
			case "ask":
				act("asks a question", mail(s.act.subject, s.act.body));
				check("is answered", async () => ({ type: "provider.called", ref: '"operation": "draft.send"', needs: ["cycle mail.subscriptions", "cycle venture.daily_review"] }));
				break;
			case "refund_request":
				act("asks for a refund", mail("Refund, please", `Please refund my order of ${s.act.amount_cents} cents.`));
				check("is refunded", async () => ({ type: "provider.called", ref: '"operation": "refund",', needs: ["cycle mail.subscriptions", "cycle venture.daily_review"] }));
				break;
			case "dispute":
				act("disputes the charge", async () => {
					const { charge, amount } = await chargeOf(c);
					await fakes.dispute(charge, amount);
					return `dispute of ${charge} at the fake Stripe`;
				});
				check("dispute opens a case", async () => ({ type: "case.opened", ref: (await chargeOf(c)).charge, needs: ["cycle reconcile.daily"] }));
				break;
			case "cancel":
				act("cancels", mail("Cancel", "Please cancel my subscription."));
				check("is cancelled", async () => ({ type: "provider.called", ref: '"operation": "pause",', needs: ["operation cancel", "cycle mail.subscriptions", "cycle venture.daily_review"] }));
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
