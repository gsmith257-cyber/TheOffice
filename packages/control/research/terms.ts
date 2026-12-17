// Whether an onboarding packet's terms review allows it (docs/spec/18-venture-infrastructure.md): a decided compliance
// case of the entity whose latest decision is not block and allows automated access and agent use. The move into
// Incubate checks a pitched packet with it, and provisioning's accept every owner exception of a venture's plan.
import type pg from "pg";
import type { LegalEntityId } from "../../core/ids.ts";

export async function termsAllow(c: pg.Pool | pg.ClientBase, entity: LegalEntityId, termsCase: string): Promise<boolean> {
	const d = (
		await c.query(
			`select (select d.payload from event d where d.type = 'case.decided' and d.payload ->> 'case' = k.id order by d.seq desc limit 1) as decision
			from compliance_case k join business b on b.id = k.business where k.id = $1 and b.entity = $2 and k.state = 'decided'`,
			[termsCase, entity],
		)
	).rows[0]?.decision;
	return Boolean(d) && d.outcome !== "block" && d.automated_access === true && d.agent_use === true;
}
