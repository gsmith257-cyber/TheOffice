// The launch gate (docs/spec/11-legal-compliance.md#launch-gate, G-49). Each offer digest has one launch case. A gate
// run in rehearsal evaluates every check that applies to the offer under its playbook and decides the case: allow
// when every check passes, block otherwise, recording the digest, the rehearsal run and each playbook at its version.
// That decision is the pass, and only a gate run makes one: a decision without the run's record of the digest, or
// whose record shows a failure, is none. control opens a checkout only while the launch case of the offer's current
// digest stands decided allow with a pass under every playbook that applies, at its current version; in production,
// counsel must also have confirmed every source and template the passing playbooks rest on. The environment is the
// processor connector's own. Campaigns are meant to ask launchBlockers too; no sender does yet (spec 11, "What is not
// wired").
import type pg from "pg";
import { openCheckout as stripeCheckout, type Receiver } from "../../connectors/processor/receive.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { CHECKS } from "./checks.ts";
import { type Ctx, dayAfter, decideCase, openCase, reopenCase, tx } from "./cases.ts";
import { loadLibrary, sourceConfirmed, templateConfirmed } from "./library.ts";
import { evaluate, type Failure, gateOutcome, IN_FORCE, LAUNCH, type Playbooks, ref } from "./playbook.ts";
import { type Offer, offerDigest, type Venture } from "./venture.ts";

const LIB = loadLibrary();
// A pass stands for this long before the launch case's review date reopens it; the nightly rehearsal runs the gate
// again well inside it.
export const LAUNCH_REVIEW_DAYS = 30;

type Pass = { case: string; state: string; outcome: string | null; playbooks: string[]; launch: unknown };
async function launchCase(c: pg.Pool | pg.PoolClient, o: Offer, digest: string): Promise<Pass | null> {
	const r = (
		await c.query(
			`select c.id, c.state, d.payload ->> 'outcome' as outcome, coalesce(d.payload -> 'playbooks', '[]') as playbooks, d.payload -> 'launch' as launch
			from event e join compliance_case c on c.id = e.payload ->> 'case'
			left join lateral (select x.payload from event x where x.type = 'case.decided' and x.payload ->> 'case' = c.id order by x.seq desc limit 1) d on true
			where e.type = 'case.opened' and e.business = $1 and e.payload ->> 'reason' = $2 and e.payload ->> 'offer_digest' = $3`,
			[o.business, LAUNCH, digest],
		)
	).rows[0];
	return r ? { case: String(r.id), state: String(r.state), outcome: r.outcome ?? null, playbooks: r.playbooks as string[], launch: r.launch } : null;
}

export type LaunchRun = { case: string; digest: string; passed: boolean; failures: Failure[] };

// One gate run, named `rehearsal`, in the rehearsal environment: the processor connector in test mode. The case for the
// digest opens on the first run and reopens for each later one, so every run is its own decision.
export async function runLaunchGate(pool: pg.Pool, ctx: Ctx, r: Receiver, v: Venture, rehearsal: string, at: Instant): Promise<LaunchRun> {
	if (r.environment !== "development") throw new Error(`not_rehearsal: a gate run passes only in the rehearsal environment, not ${r.environment}`);
	const digest = offerDigest(LIB, v.offer);
	const { applied, failures } = evaluate(v, LIB, IN_FORCE);
	const cites = [...new Set(applied.flatMap((a) => IN_FORCE.launch.find((p) => p.id === a.playbook)?.cites ?? []))].sort();
	const review_on = dayAfter(at, LAUNCH_REVIEW_DAYS);
	return tx(pool, async (c) => {
		const found = await launchCase(c, v.offer, digest);
		const id = found?.case ?? (await openCase(c, ctx, v.offer.business, { reason: LAUNCH, activity: "launch", product: v.offer.name, kind: v.offer.kind, offer_digest: digest, jurisdictions: ["US"], authorities: cites, affected: null, review_on }, at)).case;
		if (found?.state === "decided") await reopenCase(c, ctx, id, "gate_run", at);
		const passed = failures.length === 0;
		const playbooks = applied.map((a) => ref({ id: a.playbook, version: a.version }));
		await decideCase(c, ctx, id, { outcome: passed ? "allow" : "block", playbooks, conditions: [], review_on, launch: { offer_digest: digest, rehearsal, checks: applied, failures } }, at);
		return { case: id, digest, passed, failures };
	});
}

// Why checkout and campaigns for this offer are refused now under the playbooks in force; empty when they may run.
export async function launchBlockers(pool: pg.Pool, o: Offer, environment: Receiver["environment"], pbs: Playbooks = IN_FORCE): Promise<string[]> {
	const digest = offerDigest(LIB, o);
	const pass = await launchCase(pool, o, digest);
	const allowed = pass?.state === "decided" && pass.outcome === "allow" && gateOutcome(pass.launch, digest) === "allow";
	const due = pbs.launch.filter((p) => CHECKS[p.check].applies(o));
	const out = due.filter((p) => !allowed || !pass.playbooks.includes(ref(p))).map((p) => `no_pass:${p.check}`);
	if (environment === "production") {
		for (const id of [...new Set(due.flatMap((p) => p.cites))].sort()) if (!sourceConfirmed(LIB.sources.get(id)!)) out.push(`unconfirmed_source:${id}`);
		for (const id of [...new Set(Object.values(o.documents).map((d) => d.template))].sort()) if (!templateConfirmed(LIB.templates.get(id)!)) out.push(`unconfirmed_template:${id}`);
	}
	return out;
}

export type Checkout = { ok: true; url: string } | { ok: false; reason: "launch_gate"; blockers: string[] } | { ok: false; reason: "no_subscription_checkout" };

// A hosted checkout for the offer, at the price and name that were checked, through the executor's processor
// connector, in that connector's environment. Refused while any launch blocker stands. Refused for a renewal offer
// too: the connector opens only Stripe's one-time payment session, which can neither show the renewal consent the
// gate checked nor bill the renewal.
export async function openCheckout(pool: pg.Pool, r: Receiver, o: Offer, order: { order: string; success_url: string; cancel_url: string }): Promise<Checkout> {
	const blockers = await launchBlockers(pool, o, r.environment);
	if (blockers.length) return { ok: false, reason: "launch_gate", blockers };
	if (o.renewal) return { ok: false, reason: "no_subscription_checkout" };
	return { ok: true, url: await stripeCheckout(r, { ...order, name: o.name, amount_cents: o.price_cents }) };
}
