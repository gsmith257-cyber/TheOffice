// The launch gate (docs/spec/11-legal-compliance.md#launch-gate, G-49). Each offer digest has one launch case. A gate
// run in rehearsal evaluates every check that applies to the offer under its playbook and decides the case: allow
// when every check passes, block otherwise, recording the digest, the rehearsal run and each check. That decision is
// the pass. control opens a checkout, and a campaign, only while the launch case of the offer's current digest stands
// decided allow with a pass for every check that applies; in production, counsel must also have confirmed every
// source and template the passing playbooks rest on.
import type pg from "pg";
import { openCheckout as stripeCheckout, type Receiver } from "../../connectors/processor/receive.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { CHECKS } from "./checks.ts";
import { type Ctx, decideCase, openCase, reopenCase, tx } from "./cases.ts";
import { loadLibrary, sourceConfirmed, templateConfirmed } from "./library.ts";
import { evaluate, type Failure, loadPlaybooks } from "./playbook.ts";
import { type Offer, offerDigest, type Venture } from "./venture.ts";

const LIB = loadLibrary();
const PLAYBOOKS = loadPlaybooks();
// A pass stands for this long before the launch case's review date reopens it; the nightly rehearsal runs the gate
// again well inside it.
export const LAUNCH_REVIEW_DAYS = 30;
const LAUNCH = "launch";

const dayAfter = (at: Instant, days: number) => new Date(Date.parse(at) + days * 86_400_000).toISOString().slice(0, 10);

type Pass = { case: string; state: string; outcome: string | null; checks: string[] };
async function launchCase(c: pg.Pool | pg.PoolClient, o: Offer, digest: string): Promise<Pass | null> {
	const r = (
		await c.query(
			`select c.id, c.state, d.payload ->> 'outcome' as outcome, coalesce(d.payload -> 'launch' -> 'checks', '[]') as checks
			from event e join compliance_case c on c.id = e.payload ->> 'case'
			left join lateral (select x.payload from event x where x.type = 'case.decided' and x.payload ->> 'case' = c.id order by x.seq desc limit 1) d on true
			where e.type = 'case.opened' and e.business = $1 and e.payload ->> 'reason' = $2 and e.payload ->> 'offer_digest' = $3`,
			[o.business, LAUNCH, digest],
		)
	).rows[0];
	return r ? { case: String(r.id), state: String(r.state), outcome: r.outcome ?? null, checks: (r.checks as { check: string }[]).map((x) => x.check) } : null;
}

export type LaunchRun = { case: string; digest: string; passed: boolean; failures: Failure[] };

// One gate run, in the rehearsal environment named by `rehearsal`. The case for the digest opens on the first run
// and reopens for each later one, so every run is its own decision.
export async function runLaunchGate(pool: pg.Pool, ctx: Ctx, v: Venture, rehearsal: string, at: Instant): Promise<LaunchRun> {
	const digest = offerDigest(LIB, v.offer);
	const { applied, failures } = evaluate(v, LIB, PLAYBOOKS);
	const cites = [...new Set(applied.flatMap((a) => PLAYBOOKS.launch.find((p) => p.id === a.playbook)?.cites ?? []))].sort();
	const review_on = dayAfter(at, LAUNCH_REVIEW_DAYS);
	return tx(pool, async (c) => {
		const found = await launchCase(c, v.offer, digest);
		let id = found?.case;
		if (!id) id = (await openCase(c, ctx, v.offer.business, { reason: LAUNCH, activity: "launch", product: v.offer.name, kind: v.offer.kind, offer_digest: digest, jurisdictions: ["US"], authorities: cites, affected: null, review_on }, at)).case;
		else if (found?.state === "decided") await reopenCase(c, ctx, id, "gate_run", at);
		const passed = failures.length === 0;
		await decideCase(c, ctx, id, { outcome: passed ? "allow" : "block", playbook: null, conditions: [], review_on, launch: { offer_digest: digest, rehearsal, checks: applied, failures } }, at);
		return { case: id, digest, passed, failures };
	});
}

// Why checkout and campaigns for this offer are refused now; empty when they may run.
export async function launchBlockers(pool: pg.Pool, o: Offer, environment: "development" | "production"): Promise<string[]> {
	const pass = await launchCase(pool, o, offerDigest(LIB, o));
	const allowed = pass?.state === "decided" && pass.outcome === "allow";
	const due = PLAYBOOKS.launch.filter((p) => CHECKS[p.check].applies(o));
	const out = due.filter((p) => !allowed || !pass.checks.includes(p.check)).map((p) => `no_pass:${p.check}`);
	if (environment === "production") {
		for (const id of [...new Set(due.flatMap((p) => p.cites))].sort()) if (!sourceConfirmed(LIB.sources.get(id)!)) out.push(`unconfirmed_source:${id}`);
		for (const id of [...new Set(Object.values(o.documents).map((d) => d.template))].sort()) if (!templateConfirmed(LIB.templates.get(id)!)) out.push(`unconfirmed_template:${id}`);
	}
	return out;
}

export type Checkout = { ok: true; url: string } | { ok: false; reason: "launch_gate"; blockers: string[] };

// A hosted checkout for the offer, at the price and name that were checked, through the executor's processor
// connector. Refused while any launch blocker stands.
export async function openCheckout(pool: pg.Pool, r: Receiver, o: Offer, order: { order: string; success_url: string; cancel_url: string }, environment: "development" | "production"): Promise<Checkout> {
	const blockers = await launchBlockers(pool, o, environment);
	if (blockers.length) return { ok: false, reason: "launch_gate", blockers };
	return { ok: true, url: await stripeCheckout(r, { ...order, name: o.name, amount_cents: o.price_cents }) };
}
