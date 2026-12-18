// G-23's contact change in control's process (docs/spec/04-authority.md#data-flow-table). Compliance requests a
// `customer.change_contact` with `request_action`, and the venture's GM approves it with `decide`. The approval records
// the new address pending through the SendGrid connector's recordContact, in the decision's transaction, so the pending
// contact commits with the approval or not at all. Its confirmation body then goes to the old address as a mail.send,
// and only the customer's POST to the link, through confirmEndpoint at this route, confirms it. Kept apart from
// server.ts, so the tool server loads without a connector package.
import type pg from "pg";
import { confirmEndpoint, recordContact } from "../../connectors/sendgrid/contact.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Authority } from "../authority/authority.ts";

// The decision's transaction, as the pool recordContact opens its own transaction on: its begin, commit and rollback
// become a savepoint of the decision's.
function decisionPool(c: pg.PoolClient): pg.Pool {
	const step: Record<string, string> = { begin: "savepoint contact_change", commit: "release savepoint contact_change", rollback: "rollback to savepoint contact_change" };
	const client = { query: (text: string, values?: unknown[]) => (text in step ? c.query(step[text]!) : c.query(text, values)), release: () => {} };
	return { connect: async () => client } as unknown as pg.Pool;
}

// Registers the change's apply with authority, and answers the confirmation route the mail host forwards to control's
// port: the path of the SendGrid adapter's Config.confirm, with linkKey the unsubscribe key the link is derived from.
export function contactChange(cfg: { pool: pg.Pool; authority: Pick<Authority, "onDecision">; linkKey: Buffer }) {
	cfg.authority.onDecision("customer.change_contact", async (c, d) => {
		if (d.state !== "approved") return { ok: true, value: {} };
		const a = d.action;
		const contact = await recordContact(decisionPool(c), { business: a.business, customer: a.customer, address: a.address, at: d.at });
		// A change recorded at an instant before the customer's latest contact stays history, so the approval does not land.
		if (contact.address !== a.address) return { ok: false, reason: "no_change" };
		return { ok: true, value: { contact } };
	});
	return { path: "/confirm", handle: (req: { method: string; url: string }, at: Instant) => confirmEndpoint(cfg.pool, cfg.linkKey, req, at) };
}
