// The launch gate (docs/spec/11-legal-compliance.md#launch-gate, G-49). Each offer digest has one launch case, on the
// business's own entity. A gate run evaluates every check that applies to the offer under its playbook and decides the
// case: allow when every check passes, block otherwise, recording the digest, what it ran on and each check with its
// playbook and version. It runs in rehearsal here, and on a venture's previewed site in launch.ts. That decision is the
// pass, and only a gate run writes one: decideCase and referCase refuse a launch case. control opens a checkout only while the launch case of the offer's current digest
// stands decided allow, with a record of that digest that shows no failure and names every playbook that applies at
// its current version; in production, counsel must also have confirmed every source and template the passing
// playbooks rest on. The environment is the processor connector's own. A campaign asks launchBlockers too, on the
// business's latest registered offer, through launchOf (L41).
import type pg from "pg";
import { type Receiver, openCheckout as stripeCheckout, Unsent } from "../../connectors/processor/receive.ts";
import type { BusinessId, CustomerId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { registerOffer } from "./offers.ts";
import { type LegalInstance, legalInstances, withdrawnLegal } from "../library/library.ts";
import { CHECKS } from "./checks.ts";
import { append, caseState, type Ctx, type Db, dayAfter, openCase, reopenCase, tx } from "./cases.ts";
import { loadLibrary, sha256 as templateSha, sourceConfirmed, templateConfirmed } from "./library.ts";
import { evaluate, type Failure, IN_FORCE, LAUNCH, type Playbooks, passedUnder, ref } from "./playbook.ts";
import { type Offer, offerDigest, type Venture } from "./venture.ts";

const LIB = loadLibrary();
// A pass stands for this long before the launch case's review date reopens it; the nightly rehearsal runs the gate
// again well inside it.
export const LAUNCH_REVIEW_DAYS = 30;

// The digest's launch case, with its latest decision: the first opened for it on the business's own entity, so a case
// that another entity's chain holds for the business is none of its.
type Pass = { case: string; state: string; outcome: string | null; launch: unknown };
async function launchCase(c: pg.Pool | pg.ClientBase, o: Offer, digest: string): Promise<Pass | null> {
	const r = (
		await c.query(
			`select c.id, c.state, d.payload ->> 'outcome' as outcome, d.payload -> 'launch' as launch
			from event e join business b on b.id = e.business and b.entity = e.entity join compliance_case c on c.id = e.payload ->> 'case'
			left join lateral (select x.payload from event x where x.type = 'case.decided' and x.payload ->> 'case' = c.id order by x.seq desc limit 1) d on true
			where e.type = 'case.opened' and e.business = $1 and e.payload ->> 'reason' = $2 and e.payload ->> 'offer_digest' = $3
			order by e.seq limit 1`,
			[o.business, LAUNCH, digest],
		)
	).rows[0];
	return r ? { case: String(r.id), state: String(r.state), outcome: r.outcome ?? null, launch: r.launch } : null;
}

export type LaunchRun = { case: string; digest: string; passed: boolean; failures: Failure[] };

// The offer's digest, which also covers the business's legal library instances, each item, version and file SHA-256
// (docs/spec/19-company-library.md#versions-and-instances), so recording another version is another launch. With no
// instance it is the offer's own digest.
export async function digestOf(q: pg.Pool | pg.ClientBase, o: Offer): Promise<{ digest: string; legal: LegalInstance[] }> {
	const legal = await legalInstances(q, o.business);
	const library = legal.map((x) => ({ item: x.item, version: x.version, files: x.files }));
	return { digest: offerDigest(LIB, legal.length ? ({ ...o, library } as Offer) : o), legal };
}

// The digest's launch case, opened if none is. openCase refuses a business of another entity.
export async function openLaunch(c: Db, ctx: Ctx, o: Offer, digest: string, at: Instant): Promise<string> {
	const have = await launchCase(c, o, digest);
	if (have) return have.case;
	const cites = [...new Set(IN_FORCE.launch.filter((p) => CHECKS[p.check].applies(o)).flatMap((p) => p.cites))].sort();
	return (await openCase(c, ctx, o.business, { reason: LAUNCH, activity: "launch", product: o.name, kind: o.kind, offer_digest: digest, jurisdictions: ["US"], authorities: cites, affected: null, review_on: dayAfter(at, LAUNCH_REVIEW_DAYS, ctx.tz) }, at)).case;
}

// One gate run in the rehearsal environment, named `rehearsal`: the processor connector in test mode.
export async function runLaunchGate(pool: pg.Pool, ctx: Ctx, r: Receiver, v: Venture, rehearsal: string, at: Instant): Promise<LaunchRun> {
	if (r.environment !== "development") throw new Error(`not_rehearsal: a gate run passes only in the rehearsal environment, not ${r.environment}`);
	return tx(pool, async (c) => decideLaunch(c, ctx, v, await digestOf(c, v.offer), rehearsal, at));
}

// The run's decision, named by what it ran on: the rehearsal, or the release check whose preview Compliance judged
// (launch.ts), with each place where that site differs from what the offer filed. The case for the digest opens on the
// first run and reopens for each later one, so every run is its own decision.
export async function decideLaunch(c: Db, ctx: Ctx, v: Venture, { digest, legal }: Awaited<ReturnType<typeof digestOf>>, rehearsal: string, at: Instant, differs: readonly string[] = []): Promise<LaunchRun> {
	const { applied, failures } = evaluate(v, LIB, IN_FORCE);
	for (const what of differs) failures.push({ check: "site" as Failure["check"], playbook: "compliance", reason: `site_differs: ${what}` });
	// A recorded library version names the template file it renders by path: its SHA-256 must be the text rendered.
	for (const id of [...new Set(Object.values(v.offer.documents).map((d) => d.template))].sort()) {
		const t = LIB.templates.get(id)!;
		for (const x of legal)
			for (const f of x.files)
				if (f.path === `playbooks/${t.file}` && f.sha256 !== templateSha(t.text)) failures.push({ check: t.check as Failure["check"], playbook: "library", reason: `library_template_mismatch: ${x.item}@${x.version} pins ${f.path} at ${f.sha256}` });
	}
	const review_on = dayAfter(at, LAUNCH_REVIEW_DAYS, ctx.tz);
	// openLaunch refuses a business of another entity and caseState a case of one, so another entity's run neither opens,
	// reopens nor decides this offer's case.
	const id = await openLaunch(c, ctx, v.offer, digest, at);
	if ((await caseState(c, ctx.entity, id)) === "decided") await reopenCase(c, ctx, id, "gate_run", at);
	// The decision is written here and nowhere else: decideCase and referCase refuse a launch case.
	const passed = failures.length === 0;
	await c.query("update compliance_case set state = 'decided', review_on = $2 where id = $1", [id, review_on]);
	await append(c, ctx, "case.decided", v.offer.business, { case: id, outcome: passed ? "allow" : "block", conditions: [], review_on, launch: { offer_digest: digest, rehearsal, checks: applied, failures } });
	// G-49: the pass registers the offer under its digest, so a sale that names it posts with its refund window.
	if (passed) await registerOffer(c, ctx, v.offer, { digest, case: id, at });
	return { case: id, digest, passed, failures };
}

// Why checkout and campaigns for this offer are refused now under the playbooks in force; empty when they may run.
export async function launchBlockers(pool: pg.Pool | pg.ClientBase, o: Offer, environment: Receiver["environment"], pbs: Playbooks = IN_FORCE): Promise<string[]> {
	const { digest, legal } = await digestOf(pool, o);
	const pass = await launchCase(pool, o, digest);
	const ran = pass?.state === "decided" && pass.outcome === "allow" ? passedUnder(pass.launch, digest) : [];
	const due = pbs.launch.filter((p) => CHECKS[p.check].applies(o));
	const out = due.filter((p) => !ran.includes(ref(p))).map((p) => `no_pass:${p.check}`);
	// G-83: a legal document the venture uses on a withdrawn library version holds checkout and campaigns until it moves.
	for (const x of withdrawnLegal(legal)) out.push(`library_withdrawn:${x}`);
	if (environment === "production") {
		for (const id of [...new Set(due.flatMap((p) => p.cites))].sort()) if (!sourceConfirmed(LIB.sources.get(id)!)) out.push(`unconfirmed_source:${id}`);
		for (const id of [...new Set(Object.values(o.documents).map((d) => d.template))].sort()) if (!templateConfirmed(LIB.templates.get(id)!)) out.push(`unconfirmed_template:${id}`);
	}
	return out;
}

// L41: the authority's launch source, which a campaign asks before it sends (spec 11, "How the gate runs"). It is
// launchBlockers on the business's offer: the one its latest passing gate run registered, rebuilt from the row. A
// business with no registered offer has nothing a campaign may send under.
export function launchOf(pool: pg.Pool, environment: Receiver["environment"]): (business: BusinessId) => Promise<string[]> {
	return async (business) => {
		const o = await latestOffer(pool, business);
		return o ? launchBlockers(pool, o, environment) : ["no_offer"];
	};
}

// The business's latest registered offer, rebuilt whole from its row, or null when no gate run passed one.
export async function latestOffer(pool: pg.Pool, business: BusinessId): Promise<Offer | null> {
	const r = (await pool.query("select kind, name, price_cents, refund_window_days, delivery_days, terms from offer where business = $1 order by registered_at desc, id desc limit 1", [business])).rows[0];
	// The terms hold the renewal only when the offer named one, as the digest covered it.
	return r ? ({ business, kind: r.kind, name: r.name, price_cents: Number(r.price_cents), refund_window_days: r.refund_window_days, shipping_days: r.delivery_days, ...r.terms } as Offer) : null;
}

export type Checkout =
	| { ok: true; url: string }
	| { ok: false; reason: "launch_gate"; blockers: string[] }
	| { ok: false; reason: "no_subscription_checkout" }
	| { ok: false; reason: "checkout_held" };

// A hosted checkout for the offer, at the price and name that were checked, through the executor's processor
// connector, in that connector's environment. Refused while any launch blocker stands. Refused for a renewal offer
// too: the connector opens only Stripe's one-time payment session, which can neither show the renewal consent the
// gate checked nor bill the renewal. Refused while an S1 holds the business's checkout
// (docs/spec/16-objectives-and-delivery.md#qa-and-tickets): read before the call, and, for a hold filed after that
// read, from the executor's blocked answer, which the hold's trigger gives before the call leaves.
// The checkout names the offer's digest, and the customer when the venture knows them, so the sale posts with the
// registered offer's refund window.
export async function openCheckout(pool: pg.Pool, r: Receiver, o: Offer, order: { order: string; customer?: CustomerId; success_url: string; cancel_url: string }): Promise<Checkout> {
	const blockers = await launchBlockers(pool, o, r.environment);
	if (blockers.length) return { ok: false, reason: "launch_gate", blockers };
	if (o.renewal) return { ok: false, reason: "no_subscription_checkout" };
	const held = async () => (await pool.query("select checkout_held($1) as held", [o.business])).rows[0].held === true;
	if (await held()) return { ok: false, reason: "checkout_held" };
	try {
		const { digest } = await digestOf(pool, o);
		return { ok: true, url: await stripeCheckout(r, { ...order, offer: digest, customer: order.customer ?? null, name: o.name, amount_cents: o.price_cents }) };
	} catch (e) {
		if (e instanceof Unsent && e.message === "blocked" && (await held())) return { ok: false, reason: "checkout_held" };
		throw e;
	}
}
