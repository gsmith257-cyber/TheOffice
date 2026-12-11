// The launch-gate checks (docs/spec/11-legal-compliance.md#launch-gate), each a pure function of the venture's
// configuration that names every reason it fails. playbooks/launch.json holds the playbook each one runs under, with
// its sources and its tests.
import { missingParts, render as renderMail } from "../../connectors/m365-mail/mail.ts";
import { type Library, render } from "./library.ts";
import { dollars, type Offer, type Venture } from "./venture.ts";

export type Params = Readonly<Record<string, unknown>>;
type Check<R extends string> = { applies: (o: Offer) => boolean; reasons: readonly R[]; run: (v: Venture, lib: Library, p: Params) => R[] };
const check = <const R extends string>(c: Check<R>): Check<string> => c as unknown as Check<string>;
const always = () => true;
const physical = (o: Offer) => o.kind === "physical";
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);
const when = <R extends string>(fails: boolean, reason: R): R[] => (fails ? [reason] : []);
const positiveInteger = (s: string | undefined) => /^[1-9][0-9]*$/.test(s ?? "");

export const CHECKS = {
	// Every customer-facing message opens with the disclosure, before any pitch, and mail carries the same words.
	ai_disclosure: check({
		applies: always,
		reasons: ["message_without_disclosure", "disclosure_after_pitch", "email_disclosure_differs"],
		run: (v, lib) => {
			const disclosure = render(lib, v.offer.documents.ai_disclosure).trim();
			return [
				...v.messages.flatMap((m) => (m.text.startsWith(disclosure) ? [] : [m.text.includes(disclosure) ? ("disclosure_after_pitch" as const) : ("message_without_disclosure" as const)])),
				...when(v.email.footer.disclosure !== disclosure, "email_disclosure_differs"),
			];
		},
	}),
	// The renewal terms, as published, match the offer and show before billing; consent is an unticked box; each
	// notice the playbook requires is sent; cancellation works online in one session.
	automatic_renewal: check({
		applies: (o) => !!o.renewal,
		reasons: ["no_renewal_terms", "renewal_terms_differ", "terms_after_billing", "no_express_consent", "notice_missing", "no_online_cancellation"],
		run: (v, _lib, p) => {
			const { offer: o, checkout: c } = v;
			const t = o.documents.renewal_terms?.vars;
			const r = o.renewal;
			return [
				...when(!t, "no_renewal_terms"),
				...when(!!t && !!r && (t.offer_name !== o.name || t.period !== r.period || t.renewal_price !== dollars(r.price_cents)), "renewal_terms_differ"),
				...when(!c.renewal_terms_before_billing, "terms_after_billing"),
				...when(c.consent !== "unchecked_box", "no_express_consent"),
				...when(strings(p.required_notices).some((n) => !c.notices.includes(n)), "notice_missing"),
				...when(c.cancellation !== "online_one_session", "no_online_cancellation"),
			];
		},
	}),
	// The mail adapter's own footer, rendered on a sample, carries the postal address and an https unsubscribe link; the
	// address is one 16 C.F.R. § 316.2(p) accepts; opting out takes a reply or one page; the adapter honors it.
	commercial_email: check({
		applies: always,
		reasons: ["postal_address_missing", "postal_address_invalid", "opt_out_too_hard", "opt_out_not_honored", "unsubscribe_missing"],
		run: (v) => {
			const footer = { ...v.email.footer, unsubscribe_url: v.email.unsubscribe_url };
			const missing = missingParts(renderMail(v.email.sample_body, footer), footer);
			return [
				...when(missing.includes("postal_address"), "postal_address_missing"),
				...when(missing.includes("unsubscribe_url"), "unsubscribe_missing"),
				...when(v.email.postal === "unregistered_box", "postal_address_invalid"),
				...when(v.email.opt_out !== "reply_or_one_page", "opt_out_too_hard"),
				...when(!v.email.suppression, "opt_out_not_honored"),
			];
		},
	}),
	// Only customers who bought write the reviews shown, no incentive depends on sentiment, none is hidden for it.
	reviews: check({
		applies: always,
		reasons: ["fake_review", "sentiment_incentive", "review_suppression"],
		run: ({ reviews: r }) => [
			...when(r.shown.some((x) => x.written_by !== "customer" || !x.verified_purchase), "fake_review"),
			...when(r.incentive === "sentiment", "sentiment_incentive"),
			...when(r.suppression === "by_sentiment", "review_suppression"),
		],
	}),
	// The notice lists exactly the data the venture collects and the transcript retention.
	privacy: check({
		applies: always,
		reasons: ["undeclared_data", "declares_uncollected", "transcript_retention"],
		run: (v, _lib, p) => {
			const vars = v.offer.documents.privacy_notice.vars;
			const declared = (vars.data_categories ?? "").split(",").map((s) => s.trim()).filter(Boolean);
			return [
				...when(v.privacy.collects.some((c) => !declared.includes(c)), "undeclared_data"),
				...when(declared.some((d) => !v.privacy.collects.includes(d)), "declares_uncollected"),
				...when(vars.transcript_days !== String(p.transcript_days), "transcript_retention"),
			];
		},
	}),
	// The published refund window is the offer's, the processor's and the one treasury holds back for.
	refund_policy: check({
		applies: always,
		reasons: ["policy_differs_from_offer", "processor_differs", "holdback_differs"],
		run: (v) => {
			const days = v.offer.refund_window_days;
			return [
				...when(v.offer.documents.refund_policy.vars.refund_window_days !== String(days), "policy_differs_from_offer"),
				...when(v.processor.refund_window_days !== days, "processor_differs"),
				...when(v.holdback.refund_window_days !== days, "holdback_differs"),
			];
		},
	}),
	// The stated shipping time is published, the fulfillment partner can meet it, and a delay offers a cancel.
	shipping: check({
		applies: physical,
		reasons: ["no_shipping_policy", "no_fulfillment_partner", "unmeetable_shipping_time", "no_delay_option"],
		run: ({ offer: o, fulfillment: f }) => [
			...when(o.shipping_days === null || o.documents.shipping_policy?.vars.shipping_days !== String(o.shipping_days), "no_shipping_policy"),
			...when(!f, "no_fulfillment_partner"),
			...when(!!f && o.shipping_days !== null && o.shipping_days < f.partner_max_days, "unmeetable_shipping_time"),
			...when(!!f && !(f.delay_notice && f.cancel_option), "no_delay_option"),
		],
	}),
	// The product, its partner and the readiness plan passed their own case, after counsel's review.
	product_safety: check({
		applies: physical,
		reasons: ["no_safety_case", "safety_case_not_allowed", "no_counsel_review"],
		run: ({ safety: s }) => [
			...when(!s, "no_safety_case"),
			...when(!!s && s.outcome !== "allow" && s.outcome !== "allow_with_conditions", "safety_case_not_allowed"),
			...when(!!s && !s.counsel_reviewed_on, "no_counsel_review"),
		],
	}),
	// Registration and collection in every state where the venture must collect, reviewed by the Controller and the
	// accountant.
	sales_tax: check({
		applies: physical,
		reasons: ["no_sales_tax_setup", "not_registered", "not_collecting", "no_controller_review", "no_accountant_review"],
		run: ({ sales_tax: t }) =>
			!t
				? ["no_sales_tax_setup"]
				: [
						...when(t.must_collect.some((s) => !t.registered.includes(s)), "not_registered"),
						...when(t.must_collect.some((s) => !t.collecting.includes(s)), "not_collecting"),
						...when(!t.controller_reviewed_on, "no_controller_review"),
						...when(!t.accountant_reviewed_on, "no_accountant_review"),
					],
	}),
	// The published terms state what the agents deliver, by when, and the remedy when they miss it.
	service_terms: check({
		applies: (o) => o.kind === "service",
		reasons: ["no_service_terms", "no_deliverable", "no_deadline", "no_remedy"],
		run: ({ offer: o }) => {
			const t = o.documents.service_terms?.vars;
			if (!t) return ["no_service_terms"];
			return [...when(!t.deliverable?.trim(), "no_deliverable"), ...when(!positiveInteger(t.deadline_days), "no_deadline"), ...when(!t.remedy?.trim(), "no_remedy")];
		},
	}),
};
export type CheckId = keyof typeof CHECKS;
export const CHECK_IDS = Object.keys(CHECKS) as CheckId[];
