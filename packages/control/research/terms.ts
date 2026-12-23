// Whether an onboarding packet's terms review allows it (docs/spec/18-venture-infrastructure.md): a decided compliance
// case of the entity whose latest decision is not block and records 18's four facts, each allowing: the data classes
// the vendor receives, as a list of names that are not blank (empty when it receives none), automated access, agent use
// and commercial use. The move into Incubate checks a pitched packet with it, and provisioning's accept every owner
// exception of a venture's plan.
import type pg from "pg";
import type { LegalEntityId } from "../../core/ids.ts";

export type TermsFacts = { data_classes: readonly string[]; automated_access: boolean; agent_use: boolean; commercial_use: boolean };
// The reason of a case that reviews a new vendor's terms.
export const VENDOR_TERMS = "vendor_terms";

export async function termsAllow(c: pg.Pool | pg.ClientBase, entity: LegalEntityId, termsCase: string): Promise<boolean> {
	const d = (
		await c.query(
			`select (select d.payload from event d where d.type = 'case.decided' and d.payload ->> 'case' = k.id order by d.seq desc limit 1) as decision
			from compliance_case k join business b on b.id = k.business where k.id = $1 and b.entity = $2 and k.state = 'decided'`,
			[termsCase, entity],
		)
	).rows[0]?.decision;
	return Boolean(d) && d.outcome !== "block" && Array.isArray(d.data_classes) && d.data_classes.every((x: unknown) => typeof x === "string" && x.trim() !== "") && d.automated_access === true && d.agent_use === true && d.commercial_use === true;
}
