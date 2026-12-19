// G-23's contact change in control's process (docs/spec/04-authority.md#data-flow-table). Compliance requests a
// `customer.change_contact` with `request_action`, and the venture's GM approves it with `decide`. The approval records
// the new address pending through the SendGrid connector's recordContact, in the decision's transaction, so the pending
// contact commits with the approval or not at all. The same transaction opens Compliance's
// compliance.contact_confirmation task for the customer (L65), whose run requests the mail.send with no body that
// carries the confirmation body to the old address, and only the customer's POST to the link, through confirmEndpoint
// at this route, confirms it. Kept apart from server.ts, so the tool server loads without a connector package.
import type pg from "pg";
import { confirmEndpoint, recordContact } from "../../connectors/sendgrid/contact.ts";
import { recipientSha256 } from "../../core/authority/action.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Authority } from "../authority/authority.ts";
import type { taskControl } from "../tasks/tasks.ts";

const CONFIRMATION_TASK = "compliance.contact_confirmation";
const DAY_MS = 86_400_000;

// The decision's transaction, as the pool recordContact opens its own transaction on: its begin, commit and rollback
// become a savepoint of the decision's.
function decisionPool(c: pg.PoolClient): pg.Pool {
	const step: Record<string, string> = { begin: "savepoint contact_change", commit: "release savepoint contact_change", rollback: "rollback to savepoint contact_change" };
	const client = { query: (text: string, values?: unknown[]) => (text in step ? c.query(step[text]!) : c.query(text, values)), release: () => {} };
	return { connect: async () => client } as unknown as pg.Pool;
}

// Registers the change's apply with authority, and answers the confirmation route the mail host forwards to control's
// port: the path of the SendGrid adapter's Config.confirm, with linkKey the unsubscribe key the link is derived from.
// `open` is the process's taskControl open, which opens the confirmation task on the decision's connection.
export function contactChange(cfg: { pool: pg.Pool; authority: Pick<Authority, "onDecision">; linkKey: Buffer; open: ReturnType<typeof taskControl>["open"] }) {
	cfg.authority.onDecision("customer.change_contact", async (c, d) => {
		if (d.state !== "approved") return { ok: true, value: {} };
		const a = d.action;
		// L53: the new address is the contact_request row the action binds, read here and recorded only while it hashes to
		// the approved SHA-256. A missing row or another address applies nothing, and authority undoes the decision.
		const asked = (await c.query("select address from contact_request where business = $1 and customer = $2 and seq = $3", [a.business, a.customer, a.requested.seq])).rows[0];
		if (!asked) return { ok: false, reason: "not_filed" };
		const address = String(asked.address);
		if (recipientSha256(address) !== a.requested.sha256) return { ok: false, reason: "digest_mismatch" };
		const contact = await recordContact(decisionPool(c), { business: a.business, customer: a.customer, address, at: d.at });
		// A change recorded at an instant before the customer's latest contact stays history, so the approval does not land.
		if (contact.address !== address) return { ok: false, reason: "no_change" };
		// L65: Compliance's confirmation task, P1 and due a day later, in this transaction, so it opens with the approval or
		// not at all. A task the registry refuses throws, which rolls the decision back, as an acceptance that opens a
		// refused task does (loop/main.ts).
		const compliance = (await c.query("select min(id) as id from role where business is null and name = 'compliance'")).rows[0]?.id;
		if (!compliance) throw new Error("the company has no compliance role to send a contact change's confirmation");
		const opened = await cfg.open({ type: CONFIRMATION_TASK, entity: a.entity, business: a.business, owner: String(compliance), creator: null, input: { customer: a.customer }, deadline: new Date(Date.parse(d.at) + DAY_MS).toISOString() }, c);
		if (!opened.ok) throw new Error(`the confirmation task of request ${d.request} was refused: ${opened.reason}: ${opened.message}`);
		// The answer reaches the approver's run, so it names the pending contact's state and body hash, never its address.
		return { ok: true, value: { contact: { state: contact.state, confirmation_sha256: contact.confirmation_sha256 } } };
	});
	return { path: "/confirm", handle: (req: { method: string; url: string }, at: Instant) => confirmEndpoint(cfg.pool, cfg.linkKey, req, at) };
}
