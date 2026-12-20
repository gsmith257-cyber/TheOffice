// G-23's confirmation link (docs/spec/04-authority.md#data-flow-table). A customer's first contact is the contact on
// file. Any other address stays pending until the customer confirms it through the old address: control stores a
// confirmation body for it in mail_body, with a random reference that makes the body that contact's own, and the body's
// SHA-256 on the contact, which no other contact shares (migration 0028). A mail.send to the customer with that body is
// the one message a pending contact allows, and control sends it to the latest confirmed contact. The SendGrid adapter
// puts the link in, signed for the business, the customer and the body's hash, which names the one contact it confirms,
// with a key derived from the unsubscribe key. Opening the link shows a form and writes nothing, since mail
// gateways fetch links; posting the form confirms that contact while it is the latest, as office_control.
import { hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { type BusinessId, newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { ADDRESS, sha256 } from "../m365-mail/mail.ts";
import { tx } from "../m365-mail/store.ts";
import { mac } from "../m365-mail/unsubscribe.ts";

// Where the adapter puts the signed link in a confirmation body.
export const CONFIRM_MARKER = "{{confirm}}";

// L58 (G-25): the body goes to the old address, so it hints at the new one, for its owner to spot a change they did not
// ask for, and never names it: the local part's first character, "***@", the domain's first character, "***" and the
// domain's last dot-label, as j***@g***.com. A domain with no dot is "***" whole.
function masked(address: string): string {
	const at = address.lastIndexOf("@");
	const [local, domain] = [address.slice(0, at), address.slice(at + 1)];
	const first = (s: string) => Array.from(s)[0] ?? "";
	const dot = domain.lastIndexOf(".");
	return `${first(local)}***@${dot < 0 ? "***" : `${first(domain)}***${domain.slice(dot)}`}`;
}

// A pending contact's confirmation body. Its reference is random, so no two contacts share a body, a hash or a link.
export const confirmationBody = (address: string, reference: string): string =>
	`Confirm your new email address\n\nWe were asked to send your mail to ${masked(address)} from now on. If you asked for this, confirm it here:\n${CONFIRM_MARKER}\nIf you did not, ignore this message, and your mail keeps coming to this address.\n\nReference: ${reference}`;

export type Confirm = { business: BusinessId; customer: string; sha256: string };

// The link's own key: HKDF-SHA256 of the unsubscribe key under this label, so no unsubscribe link verifies as a
// confirmation link, and no confirmation link as an unsubscribe link, whatever their payloads.
const confirmKey = (key: Buffer): Buffer => Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "theoffice G-23 confirmation link", 32));

// The payload starts with "confirm" and has four parts, the business, the customer and the body's hash.
export function confirmLink(base: string, key: Buffer, c: Confirm): string {
	const payload = Buffer.from(JSON.stringify(["confirm", c.business, c.customer, c.sha256]), "utf8").toString("base64url");
	return `${base}/${payload}.${mac(confirmKey(key), payload).toString("base64url")}`;
}

export function verifyConfirm(key: Buffer, token: string): Confirm | null {
	const m = /^([A-Za-z0-9_-]{1,1024})\.([A-Za-z0-9_-]{43})$/.exec(token);
	if (!m) return null;
	const want = mac(confirmKey(key), m[1] as string);
	const got = Buffer.from(m[2] as string, "base64url");
	if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
	const v: unknown = JSON.parse(Buffer.from(m[1] as string, "base64url").toString("utf8"));
	if (!Array.isArray(v) || v.length !== 4 || v[0] !== "confirm" || !v.every((x) => typeof x === "string")) return null;
	return { business: v[1] as BusinessId, customer: v[2] as string, sha256: v[3] as string };
}

// A customer's latest contact: while it is pending, the caller sends its confirmation body, which control lets through.
export type Recorded = { address: string; state: "confirmed" | "pending"; confirmation_sha256: string | null };

// A customer's contacts, latest first: by recorded_at, then by the order they were recorded (migration 0028).
// Authority's latest-contact reads write the same order out.
const LATEST_FIRST = "order by recorded_at desc, seq desc";

// A contact a customer gave, as office_control. The first is the contact on file. Any other address is a contact
// change, an address on file before included: pending, with its own confirmation body stored in mail_body. The latest
// contact given again changes nothing, and one given at an instant before the latest stays history. It answers the
// customer's latest contact after the call, as control routes mail. The address is stored as the database's own
// lower(), whatever the locale.
export async function recordContact(pool: pg.Pool, c: { business: BusinessId; customer: string; address: string; at: Instant }): Promise<Recorded> {
	if (!ADDRESS.test(c.address)) throw new Error("recordContact: not one mail address");
	return tx(pool, async (db) => {
		await db.query("select lock_chain_heads()");
		return record(db, c);
	});
}

// recordContact's body, in a transaction that holds the chain heads.
async function record(db: pg.ClientBase, c: { business: BusinessId; customer: string; address: string; at: Instant }): Promise<Recorded> {
	const address = String((await db.query("select lower($1) as a", [c.address])).rows[0].a);
	const latest = async (): Promise<Recorded | undefined> =>
		(await db.query(`select address, state, confirmation_sha256 from customer_contact where business = $1 and customer = $2 ${LATEST_FIRST} limit 1`, [c.business, c.customer])).rows[0];
	const before = await latest();
	if (!before) {
		await db.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmed_at) values ($1, $2, $3, 'confirmed', $4, $4)", [c.business, c.customer, address, c.at]);
	} else if (before.address !== address) {
		const body = confirmationBody(address, randomBytes(16).toString("base64url"));
		const hash = sha256(body);
		await db.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3)", [hash, body, c.at]);
		await db.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmation_sha256) values ($1, $2, $3, 'pending', $4, $5)", [c.business, c.customer, address, c.at, hash]);
	}
	return (await latest()) as Recorded;
}

const SIGNED_UP = "Thanks. You're signed up.";

// A path segment that does not decode names no business, so it answers as an unknown one, never as a server error.
const decoded = (segment: string): string => {
	try {
		return decodeURIComponent(segment);
	} catch {
		return "";
	}
};

// A customer's first contact, from a venture's signup form (spec 07's customer_contact row, A1): the executor's public
// host forwards `POST /signup/<business>` with the form's body, `email=<address>`, to control, which answers here as
// office_control. An address already on file for the business, in any customer's contacts, records nothing more. A new
// one mints a customer id, records the address as that customer's confirmed first contact, and appends contact.recorded
// naming the customer and never the address (G-25), all in one transaction under the chain heads, so two posts of one
// address mint one customer. Both answers read the same, so the form never tells whether an address is on file. A
// malformed address answers 400, an unknown business or a path that does not decode 404 and any other method 405, each
// writing nothing.
export async function signupEndpoint(pool: pg.Pool, req: { method: string; url: string; body: string }, at: Instant): Promise<{ status: number; contentType: string; body: string }> {
	const text = (status: number, body: string) => ({ status, contentType: "text/plain; charset=utf-8", body });
	if (req.method !== "POST") return text(405, "method not allowed");
	const business = decoded(new URL(req.url, "https://signup.invalid").pathname.split("/").at(-1) ?? "");
	const address = new URLSearchParams(req.body).get("email")?.trim() ?? "";
	if (!ADDRESS.test(address)) return text(400, "that is not one email address");
	const known = await tx(pool, async (db) => {
		await db.query("select lock_chain_heads()");
		const b = (await db.query("select entity from business where id = $1", [business])).rows[0];
		if (!b) return false;
		if ((await db.query("select from customer_contact where business = $1 and address = lower($2) limit 1", [business, address])).rowCount) return true;
		const customer = newId("customer");
		const r = await record(db, { business: business as BusinessId, customer, address, at });
		await db.query("select append_event($1, 'contact.recorded', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4::jsonb)", [
			newId("event"),
			b.entity,
			business,
			JSON.stringify({ business, customer, state: r.state }),
		]);
		return true;
	});
	return known ? text(200, SIGNED_UP) : text(404, "no such business");
}

const FORM = `<!doctype html><meta charset="utf-8"><title>Confirm your new address</title><form method="post"><p>Send this business's mail to your new address from now on?</p><button type="submit">Confirm</button></form>`;

// What a POST of a valid link did. It confirms only the customer's latest contact, by the order control routes mail by,
// so the answer never says mail goes where control does not send it. A link for an earlier change is `replaced`.
type Posted = "confirmed" | "replaced" | "unknown";
const POSTED: Record<Posted, [status: number, body: string]> = {
	confirmed: [200, "Your new address is confirmed. This business's mail goes there from now on."],
	replaced: [409, "A newer change of address replaced this one, so this link confirms nothing."],
	unknown: [404, "this confirmation link is not valid"],
};

// The endpoint at <base>/<token>. A GET with a valid link answers the form, which posts back to the same URL. A POST
// confirms the contact the link names when it is the latest and pending; posting again changes nothing. A link whose
// contact is gone or no longer the latest, or any other request, writes nothing.
export async function confirmEndpoint(pool: pg.Pool, key: Buffer, req: { method: string; url: string }, at: Instant): Promise<{ status: number; contentType: string; body: string }> {
	const text = (status: number, body: string) => ({ status, contentType: "text/plain; charset=utf-8", body });
	if (req.method !== "GET" && req.method !== "POST") return text(405, "method not allowed");
	const c = verifyConfirm(key, new URL(req.url, "https://confirm.invalid").pathname.split("/").at(-1) ?? "");
	if (!c) return text(...POSTED.unknown);
	if (req.method === "GET") return { status: 200, contentType: "text/html; charset=utf-8", body: FORM };
	const posted = await tx(pool, async (db): Promise<Posted> => {
		await db.query("select lock_chain_heads()");
		const latest = (await db.query(`select seq, confirmation_sha256 from customer_contact where business = $1 and customer = $2 ${LATEST_FIRST} limit 1`, [c.business, c.customer])).rows[0];
		if (latest?.confirmation_sha256 === c.sha256) {
			// Only a pending row changes, so a POST that read the row before another confirmed it rewrites nothing.
			await db.query("update customer_contact set state = 'confirmed', confirmed_at = $2 where seq = $1 and state = 'pending'", [latest.seq, at]);
			return "confirmed";
		}
		const named = await db.query("select from customer_contact where business = $1 and customer = $2 and confirmation_sha256 = $3", [c.business, c.customer, c.sha256]);
		return named.rowCount ? "replaced" : "unknown";
	});
	return text(...POSTED[posted]);
}
