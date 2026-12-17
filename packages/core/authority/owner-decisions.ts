// Gate G-31: the owner decisions of docs/spec/01-charter.md#owner-decisions as one typed, owner-signed record.
// control refuses to start in production when a decision is missing or past its review date.
import type { Parsed } from "../parse.ts";
import type { OwnerKeys } from "./owner-key.ts";
import { verifyDocument } from "./signed.ts";

export const OWNER_DECISION_IDS = ["O-1", "O-2", "O-3", "O-4", "O-5", "O-6", "O-7", "O-8", "O-9", "O-10", "O-11", "O-12", "O-13", "O-14", "O-15", "O-16", "O-17", "O-18", "O-19", "O-20", "O-21", "O-22"] as const;
export type OwnerDecisionId = (typeof OWNER_DECISION_IDS)[number];

declare const dateBrand: unique symbol;
export type IsoDay = string & { readonly [dateBrand]: true };

export type OwnerDecision = { answer: string; decided_on: IsoDay; review_on: IsoDay };
// What the owner signed. A decision not yet recorded is absent, and production refuses to start.
export type OwnerDecisions = Partial<Record<OwnerDecisionId, OwnerDecision>>;
export type SignedOwnerDecisions = { editor: string; effective_at: string; decisions: OwnerDecisions };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v: unknown): v is IsoDay => typeof v === "string" && DAY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

export function parseOwnerDecisions(raw: unknown): Parsed<OwnerDecisions> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, errors: ["decisions must be an object"] };
	const errors: string[] = [];
	for (const [k, v] of Object.entries(raw)) {
		if (!(OWNER_DECISION_IDS as readonly string[]).includes(k)) errors.push(`${k} is not an owner decision id`);
		const d = v as Partial<OwnerDecision>;
		if (typeof d?.answer !== "string" || d.answer === "" || !isDay(d.decided_on) || !isDay(d.review_on) || Object.keys(d).length !== 3)
			errors.push(`${k} must hold exactly a nonempty answer, decided_on and review_on, as YYYY-MM-DD days`);
	}
	return errors.length ? { ok: false, errors } : { ok: true, value: raw as OwnerDecisions };
}

export function verifyOwnerDecisions(text: string, owner: OwnerKeys): Parsed<SignedOwnerDecisions> {
	const body = verifyDocument(text, owner, ["decisions", "editor", "effective_at"]);
	if (!body.ok) return body;
	const decisions = parseOwnerDecisions(body.value.decisions);
	if (!decisions.ok) return decisions;
	return { ok: true, value: { editor: String(body.value.editor), effective_at: String(body.value.effective_at), decisions: decisions.value } };
}

// Why production may not start on `today`: each missing decision, and each one whose review date has come.
export function startRefusals(d: OwnerDecisions, today: IsoDay): string[] {
	return OWNER_DECISION_IDS.flatMap((id) => {
		const x = d[id];
		if (!x) return [`owner_decision_missing:${id}`];
		return x.review_on <= today ? [`owner_decision_stale:${id}`] : [];
	});
}

// The docs lint: every O-id the text cites must be one the record defines.
export function undefinedOwnerDecisionIds(text: string): string[] {
	return [...new Set([...text.matchAll(/\bO-(\d+)\b/g)].map((m) => `O-${m[1]}`))].filter((id) => !(OWNER_DECISION_IDS as readonly string[]).includes(id));
}
