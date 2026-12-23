// How a venture of the company passes the launch gate before it sells
// (docs/spec/11-legal-compliance.md#a-ventures-own-offer, L133). The GM files the offer's terms. control writes every
// published document from counsel's templates and those terms, and takes the sender and the postal address from its own
// records, so what the gate checks is what the venture may publish and send. Compliance then runs the gate, naming the
// release check in which QA passed the venture's site on its preview revision, where checkout is in the processor's test
// mode, and any place where the site and the filed terms differ. No role declares a pass.
import type pg from "pg";
import type { BusinessId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { VENTURE_STATES, type VentureState } from "../../core/ventures/lifecycle.ts";
import { append, CaseRefused, type Ctx, type Db } from "./cases.ts";
import { decideLaunch, digestOf, type LaunchRun, openLaunch } from "./gate.ts";
import { type Doc, loadLibrary, render } from "./library.ts";
import { IN_FORCE } from "./playbook.ts";
import type { Offer, Venture } from "./venture.ts";

type Q = pg.Pool | pg.ClientBase;

// What a GM files. A physical offer has no path yet: no record holds its sales tax setup or its delivery times. An offer
// that renews has none either, since the hosted checkout cannot bill a renewal.
export type Terms = {
	offer_kind: "digital" | "service";
	name: string;
	price_cents: number;
	refund_window_days: number;
	// The address a customer writes to.
	contact: string;
	// The data the venture collects, which its privacy notice lists.
	collects: readonly string[];
	// The opening text of each message and chat a customer sees.
	messages: Venture["messages"];
	reviews?: Venture["reviews"];
	// A service's own terms.
	service?: { deliverable: string; deadline_days: number; remedy: string };
};

const TEMPLATE: Record<keyof Offer["documents"], string> = {
	terms: "terms-of-service",
	refund_policy: "refund-policy",
	privacy_notice: "privacy-notice",
	ai_disclosure: "ai-disclosure",
	renewal_terms: "renewal-terms",
	shipping_policy: "shipping-policy",
	service_terms: "service-terms",
};
const TRANSCRIPT_DAYS = String(IN_FORCE.launch.find((p) => p.check === "privacy")!.params.transcript_days);
const LIB = loadLibrary();
// A venture that winds down or closed sells nothing new.
const SELLS: readonly VentureState[] = VENTURE_STATES.slice(0, VENTURE_STATES.indexOf("winding_down"));

function offerOf(b: { id: string; name: string }, t: Terms): Offer {
	const doc = (role: keyof Offer["documents"], vars: Doc["vars"]): Doc => ({ template: TEMPLATE[role], vars });
	const who = { business_name: b.name, contact: t.contact };
	return {
		business: b.id as BusinessId,
		kind: t.offer_kind,
		name: t.name,
		price_cents: t.price_cents,
		renewal: null,
		refund_window_days: t.refund_window_days,
		shipping_days: null,
		documents: {
			terms: doc("terms", { ...who, offer_name: t.name }),
			refund_policy: doc("refund_policy", { ...who, refund_window_days: String(t.refund_window_days) }),
			privacy_notice: doc("privacy_notice", { ...who, data_categories: t.collects.join(", "), transcript_days: TRANSCRIPT_DAYS }),
			ai_disclosure: doc("ai_disclosure", { business_name: b.name }),
			...(t.service ? { service_terms: doc("service_terms", { business_name: b.name, deliverable: t.service.deliverable, deadline_days: String(t.service.deadline_days), remedy: t.service.remedy }) } : {}),
		},
	};
}

// The venture's configuration as the gate reads it. The sender's disclosure and the postal address are control's records,
// empty while neither is set, which the gate refuses. The mail adapter itself gives every message a one-page opt-out on
// the executor's https host and refuses a suppressed address (G-50). The owner completes the mailbox's registration
// before control holds its address (O-11). Stripe keeps no refund window of its own, and treasury holds a sale's refunds
// back for the window of the offer it names, so both are the offer's.
async function ventureOf(q: Q, offer: Offer, t: Terms): Promise<Venture> {
	const sent = (
		await q.query(
			`select (select disclosure from mail_identity where business = b.id order by id desc limit 1) as disclosure,
				(select postal_address from entity_postal_address where entity = b.entity order by id desc limit 1) as postal from business b where b.id = $1`,
			[offer.business],
		)
	).rows[0];
	return {
		offer,
		checkout: { renewal_terms_before_billing: false, consent: "terms_link_only", cancellation: "online_one_session", notices: [] },
		messages: t.messages,
		email: {
			footer: { disclosure: sent.disclosure ?? "", postal_address: sent.postal ?? "" },
			postal: "cmra_mailbox",
			opt_out: "reply_or_one_page",
			suppression: true,
			unsubscribe_url: "https://executor.invalid/unsubscribe/sample",
			sample_body: t.messages.find((m) => m.channel === "email")?.text ?? offer.name,
		},
		reviews: t.reviews ?? { shown: [], incentive: "none", suppression: "none" },
		privacy: { collects: t.collects },
		processor: { refund_window_days: offer.refund_window_days },
		holdback: { refund_window_days: offer.refund_window_days },
		fulfillment: null,
		safety: null,
		sales_tax: null,
	};
}

// The GM files the terms its venture sells on. The offer's launch case opens, or keeps its pass if it had one, until
// Compliance runs the gate on what was filed.
export async function fileOffer(c: Db, ctx: Ctx, business: BusinessId, t: Terms, at: Instant): Promise<{ case: string; digest: string }> {
	const b = (await c.query("select id, name, state from business where id = $1 and entity = $2 and not research", [business, ctx.entity])).rows[0];
	if (!b) throw new CaseRefused("unknown_business", business);
	if (!SELLS.includes(b.state)) throw new CaseRefused("venture_closing", business);
	if ((t.offer_kind === "service") !== !!t.service) throw new CaseRefused("service_terms_mismatch", business);
	const offer = offerOf(b, t);
	const { digest } = await digestOf(c, offer);
	// Checkout sells the offer registered last, so an earlier one filed again would pass and never be sold.
	const registered = (await c.query("select digest from offer where business = $1 order by registered_at desc, id desc", [business])).rows.map((r) => r.digest);
	if (registered.indexOf(digest) > 0) throw new CaseRefused("offer_replaced", business);
	const id = await openLaunch(c, ctx, offer, digest, at);
	await append(c, ctx, "offer.filed", business, { case: id, digest, terms: t });
	return { case: id, digest };
}

type Filed = { seq: number; case: string; digest: string; terms: Terms; at: Date; business: string; name: string };
const FILED = `select e.seq::float8 as seq, e.payload ->> 'case' as case, e.payload ->> 'digest' as digest, e.payload -> 'terms' as terms, e.at, e.business, b.name
	from event e join business b on b.id = e.business and b.entity = e.entity where e.type = 'offer.filed' and e.entity = $1`;
// The revision the venture's site serves now: the one its latest release or rollback put live.
const LIVE = "(select coalesce(e.payload ->> 'to', e.payload ->> 'revision') from event e where e.business = $1 and e.type in ('release.deployed', 'release.rolled_back') order by e.seq desc limit 1)";

// Compliance runs the gate on what a launch case's GM filed last. `differs` names each place where the site does not say
// or do what was filed, and any of them blocks.
export async function checkOffer(c: Db, ctx: Ctx, x: { case: string; preview_check: string; differs?: readonly string[] }, at: Instant): Promise<LaunchRun> {
	const f = (await c.query(`${FILED} and e.payload ->> 'case' = $2 order by e.seq desc limit 1`, [ctx.entity, x.case])).rows[0] as Filed | undefined;
	if (!f) throw new CaseRefused("no_offer_filed", x.case);
	const p = (await c.query(`select k.passed, k.id = (select max(id) from preview_check where business = $1) as latest, k.revision = ${LIVE} as live from preview_check k where k.business = $1 and k.id::text = $2`, [f.business, x.preview_check])).rows[0];
	if (!p) throw new CaseRefused("unknown_preview_check", x.preview_check);
	if (!p.passed) throw new CaseRefused("preview_not_passed", x.preview_check);
	if (!p.latest && !p.live) throw new CaseRefused("preview_replaced", x.preview_check);
	const offer = offerOf({ id: f.business, name: f.name }, f.terms);
	const now = await digestOf(c, offer);
	// Another version of a legal item, or another name for the venture, changed what the offer publishes.
	if (now.digest !== f.digest) throw new CaseRefused("terms_outdated", x.case);
	return decideLaunch(c, ctx, await ventureOf(c, offer, f.terms), now, x.preview_check, at, x.differs);
}

// What waits, and on whom, in each venture that sells: its latest filing, and the offer it sells now when that is
// another one. Compliance runs the gate on a case that is open, on terms filed since its last run, and on the site a later
// release put live. The GM files the first offer once its launch plan runs, and again when the gate blocked the latest or
// its documents changed.
export type Launch = { business: string; case: string | null; digest: string | null; terms: Terms | null; filed_at: Date | null; state: string | null; outcome: string | null; decided: Record<string, unknown> | null; waits_on: "gm" | "compliance" | null; why: string | null };
export async function launches(q: Q, entity: LegalEntityId, only: string | null = null): Promise<Launch[]> {
	const ventures = (
		await q.query(
			`select b.id, b.name, (select o.digest from offer o where o.business = b.id order by o.registered_at desc, o.id desc limit 1) as sells,
				exists (select from provisioning_plan p where p.business = b.id and p.state = 'running') as planned from business b
			where b.entity = $1 and not b.research and b.state = any ($2) and ($3::text is null or b.id = $3) order by b.id`,
			[entity, SELLS, only],
		)
	).rows;
	const out: Launch[] = [];
	for (const b of ventures) {
		const filings = (await q.query(`${FILED} and e.business = $2 order by e.seq desc`, [entity, b.id])).rows as Filed[];
		const latest = filings[0];
		if (!latest) {
			out.push({ business: b.id, case: null, digest: null, terms: null, filed_at: null, state: null, outcome: null, decided: null, waits_on: b.planned ? "gm" : null, why: b.planned ? "no_offer" : null });
			continue;
		}
		const selling = filings.find((f) => f.digest === b.sells);
		for (const f of [latest, ...(selling && selling.case !== latest.case ? [selling] : [])]) {
			const k = (
				await q.query(
					`select c.state, d.seq::float8 as seq, d.payload ->> 'outcome' as outcome, d.payload -> 'launch' as launch, ${LIVE} as live,
						(select k.revision from preview_check k where k.business = $1 and k.id::text = d.payload -> 'launch' ->> 'rehearsal') as checked,
						(select case when k.passed then k.revision end from preview_check k where k.business = $1 order by k.id desc limit 1) as passed
					from compliance_case c left join lateral (select x.seq, x.payload from event x where x.type = 'case.decided' and x.payload ->> 'case' = c.id order by x.seq desc limit 1) d on true where c.id = $2`,
					[b.id, f.case],
				)
			).rows[0];
			const stale = f === latest && (await digestOf(q, offerOf(b, f.terms))).digest !== f.digest;
			const fresh = k.state === "decided" && k.seq > f.seq;
			// The site a run may name: the revision QA passed last, or the live one. A pass is run again once another revision
			// is live, and a block once QA passed another.
			const site = k.passed ?? k.live;
			const again = fresh && (k.outcome === "block" ? site !== null && site !== k.checked : k.live !== null && k.live !== k.checked);
			const [waits_on, why]: [Launch["waits_on"], string | null] = stale
				? ["gm", "terms_outdated"]
				: again
					? ["compliance", "site_changed"]
					: !fresh
						? site === null ? [null, "no_release_check"] : ["compliance", "not_run"]
						: k.outcome === "block" && f === latest ? ["gm", "blocked"] : [null, null];
			out.push({ business: b.id, case: f.case, digest: f.digest, terms: f.terms, filed_at: f.at, state: k.state, outcome: k.outcome, decided: k.launch, waits_on, why });
		}
	}
	return out;
}

// The documents an offer publishes, word for word.
export const documentsOf = (b: { id: string; name: string }, t: Terms): Record<string, string> => Object.fromEntries(Object.entries(offerOf(b, t).documents).map(([role, d]) => [role, render(LIB, d)]));
// The offer a filing describes, for the blockers that remain.
export const filedOffer = offerOf;
