// The night's composition (build plan PR-17; docs/spec/14-operating-loop.md#nightly-rehearsal): what each scripted
// step expects on the event log and needs from control, when the clock may jump, and the order a restore follows.
// run.ts wires these to the cluster, the mains and the audit job. A step's evidence is always a query on the event log.
// A main's log or answer is never evidence: a failure only quotes how often the logs name the step's ref.
import type { FakeStripe } from "../packages/connectors/processor/fake.ts";
import type { Request, Transport } from "../packages/executor/connector.ts";
import { type Customer, type CustomerId, customer, SCRIPT, type Scripted } from "./customers.ts";
import type { RestoreRecord } from "./drills/restore.ts";
import type { StepDef } from "./run.ts";

export const HOUR = 3_600_000;

// L69: Stripe sends `charge.refunded` to a connector's webhook endpoint once a refund of its charge succeeds. A
// venture's account at the night's fake Stripe answers through this transport, which delivers that event through
// `deliver` for each new refund a call makes there, before the call's answer returns, as a webhook may reach the
// executor before the caller reads its answer. A replay of an earlier refund call, or a lookup, sends nothing.
export function refundWebhooks(account: Pick<FakeStripe, "send" | "refundedDelivery">, deliver: (d: { header: string; body: string }) => Promise<unknown>): Transport {
	const sent = new Set<string>();
	return {
		send: async (r: Request) => {
			const answer = (await account.send(r)) as { object?: unknown; id?: unknown; charge?: unknown } | null;
			if (r.method === "POST" && r.path === "/v1/refunds" && answer?.object === "refund" && typeof answer.id === "string" && typeof answer.charge === "string" && !sent.has(answer.id)) {
				sent.add(answer.id);
				await deliver(account.refundedDelivery(answer.charge));
			}
			return answer;
		},
	};
}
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

// A table of open questions: a question's text by its key, or a group of them by name. Each text asks its question and
// ends with "Recommended: " and the recommended answer.
export type Questions = Readonly<Record<string, string | Readonly<Record<string, string>>>>;

// The owner's and lead's open questions a step waits on: the spec states no path that records the step, so the step
// fails with the question, or is seeded with it, until it is decided. Each is asked in the night's report as written
// here. None is open: the last, deploy-path/connector-rows, went once day 1.67's app and connector passed on the real
// path in lane R3a6's night n5 (L57). The seeded verdict stays for the next question, and its tests pass their own table.
export const QUESTIONS: Questions = {};

// A question's key: the name of a top-level question, or `<group>/<name>` for one in a group.
export type QuestionKey = string;
// A key's text in `questions`. A key the table does not hold throws, so a step that names one fails.
export function questionText(key: QuestionKey, questions: Questions = QUESTIONS): string {
	const [group = "", name] = key.split("/");
	const q = questions[group];
	const text = typeof q === "string" ? q : q?.[name ?? ""];
	if (text === undefined) throw new Error(`no owner question ${key} is open`);
	return text;
}

// What the missing record lacks: a cycle or port control names as a finding, or an open question with its text. A step
// whose needs control all has, and which waits on no question, is a defect.
export function blame(needs: readonly Need[], findings: readonly string[], questions: Questions = QUESTIONS): string {
	const lacking = needs.flatMap((n) => {
		if (n.startsWith("question ")) return [`owner question: ${questionText(n.slice("question ".length), questions)}`];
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

// The customer control recorded for an address a visitor signed up with (customer_contact, spec 07).
export const CONTACT_SQL = `select k.customer, k.state from customer_contact k join business b on b.id = k.business
	where b.entity = $1 and k.address = $2 order by k.customer limit 1`;

// What a customer does at a provider: the executor main's fakes, over its IPC channel.
export type Fakes = {
	// The customer posts the business's checkout form with their address, and pays at the page it sends them to.
	pay(amount_cents: number, email: string): Promise<string>;
	dispute(charge: string, amount_cents: number): Promise<unknown>;
	mail(from: string, subject: string, body: string): Promise<string>;
	signup(email: string): Promise<string>;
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
				// The venture's signup form posts to the executor's public host, which forwards it to control's /signup:
				// control records the first address confirmed and appends contact.recorded naming the customer, never
				// the address (A1, G-25). The night finds the customer by the address it signed up with.
				act("signs up", async () => `signup ${await fakes.signup(c.email)}`);
				check("signs up", async () => {
					const known = (await ctx.q(CONTACT_SQL, [ctx.entity, c.email]))[0];
					if (!known) return { type: "contact.recorded", ref: c.email, needs: ["port signup"], found: "no customer_contact holds the address" };
					return { type: "contact.recorded", ref: String(known.customer), needs: ["port signup"], found: `customer ${String(known.customer)} ${String(known.state)}` };
				});
				break;
			case "pay": {
				const amount = s.act.amount_cents;
				// The customer posts the venture's checkout form with their address to the executor's public host, and control's
				// gated /checkout names the customer it recorded for that address, so the sale names its customer
				// (processor_event.customer). Control mints the order (spec 08, L61 B).
				act(`pays ${amount}`, async () => {
					const charge = await fakes.pay(amount, c.email);
					charges.set(c.id, { charge, amount });
					return `charge ${charge} at the fake Stripe`;
				});
				// Posted, the sale opens its refund holdback as an obligation, keyed by the stored event.
				check(`pays ${amount}`, async () => {
					const { charge } = await chargeOf(c);
					const sale = (await ctx.q(SALE_SQL, [ctx.entity, charge]))[0];
					if (!sale) return { type: "obligation.opened", ref: charge, needs: ["port backfill"], found: `${charge} was never stored as a processor event` };
					return { type: "obligation.opened", ref: `${String(sale.connector)}/${String(sale.id)}/holdback`, needs: ["cycle reconcile.daily"], found: `stored as processor event ${String(sale.id)}` };
				});
				break;
			}
			case "ask":
				act("asks a question", mail("ask", s.act.subject, s.act.body));
				check("asks a question", opensTask("ask"));
				// The GM's mail.inbound run requests the reply, the owner accepts the run, its routed approver decides the
				// request (venture.ts), and control's minute dispatch sends it through the executor (L34, L42).
				check("is answered", async () => ({ type: "provider.called", ref: '"operation": "draft.send"', needs: ["cycle mail.subscriptions"] }));
				break;
			case "refund_request":
				act("asks for a refund", mail("refund", "Refund, please", `Please refund my order of ${s.act.amount_cents} cents.`));
				check("asks for a refund", opensTask("refund"));
				check("is refunded", async () => ({ type: "provider.called", ref: '"operation": "refund",', needs: ["cycle mail.subscriptions"] }));
				break;
			case "dispute":
				act("disputes the charge", async () => {
					const { charge, amount } = await chargeOf(c);
					await fakes.dispute(charge, amount);
					return `dispute of ${charge} at the fake Stripe`;
				});
				check("disputes the charge", async () => ({ type: "case.opened", ref: (await chargeOf(c)).charge, needs: ["cycle reconcile.daily"] }));
				break;
		}
	}
	return steps;
}

// Every cycle control ran completed by its deadline: from cycle.completed and cycle.missed on the event log. Lead
// decision L36: a run a hold refuses completes with the refusal in its output (A6), so a run missed under the owner
// stop or an audit hold is a defect like any other miss. Its failure names the hold, to show where to look, and asks
// no owner question: the step passes only with no missed run.
export const CYCLES_SQL = `select e.payload ->> 'cycle' as cycle, e.type, h.class as held, count(*)::int as n from event e
	left join lateral (select class from hold where class in ('stop', 'audit') and (scope = 'portfolio' or (scope = 'entity' and scope_ref = e.entity))
		and placed_at <= (e.payload ->> 'planned_at')::timestamptz and (released_at is null or released_at > (e.payload ->> 'planned_at')::timestamptz)
		order by class = 'stop' desc limit 1) h on e.type = 'cycle.missed'
	where e.entity = $1 and e.type in ('cycle.completed', 'cycle.missed') group by 1, 2, 3 order by 1, 2, 3`;
const HELD = { stop: "the owner stop", audit: "the audit hold" } as const;
export function cyclesOnTime(rows: readonly { cycle: string; type: string; n: number; held?: string | null }[]): { evidence: string[]; failures: string[] } {
	const missed = new Map<string, { n: number; held: Map<keyof typeof HELD, number> }>();
	for (const r of rows.filter((x) => x.type === "cycle.missed")) {
		const m = missed.get(r.cycle) ?? { n: 0, held: new Map() };
		m.n += r.n;
		if (r.held === "stop" || r.held === "audit") m.held.set(r.held, (m.held.get(r.held) ?? 0) + r.n);
		missed.set(r.cycle, m);
	}
	const failures = [...missed].map(([cycle, m]) => {
		const under = [...m.held].map(([k, n]) => `${n} under ${HELD[k]}`);
		return `${cycle} missed ${m.n}${under.length ? ` (${under.join(", ")})` : ""}`;
	});
	return {
		evidence: rows.filter((r) => r.type === "cycle.completed").map((r) => `${r.cycle} completed ${r.n}`),
		failures,
	};
}

// The clock may jump only when neither control nor the runner has work in flight that the clock started, and Postgres
// runs no statement and holds no transaction. Each main's settled() waits out its work first, then the idle query asks
// Postgres. The runner's sessions run between Postgres statements, so an idle Postgres does not show them (L66).
export const SETTLING = ["control", "runner"] as const;
export const idleOf =
	(o: { settled(main: (typeof SETTLING)[number]): Promise<unknown>; idle(): Promise<boolean> }) =>
	async (): Promise<boolean> => {
		await Promise.all(SETTLING.map((main) => o.settled(main)));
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
