// G-23's confirmation link (docs/spec/04-authority.md#data-flow-table). A customer's first contact is the contact on
// file. Any other address stays pending until the customer confirms it through the old address: control stores a
// confirmation body for it in mail_body, with a random reference that makes the body that contact's own, and the body's
// SHA-256 on the contact, which no other contact shares (migration 0028). A mail.send to the customer with that body is
// the one message a pending contact allows, and control sends it to the latest confirmed contact. The SendGrid adapter
// puts the link in, signed for the business, the customer and the body's hash, which names the one contact it confirms,
// with a key derived from the unsubscribe key. Opening the link shows a form and writes nothing, since mail
// gateways fetch links; posting the form confirms that contact, as office_control.
import { hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { BusinessId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { ADDRESS, sha256 } from "../m365-mail/mail.ts";
import { tx } from "../m365-mail/store.ts";
import { mac } from "../m365-mail/unsubscribe.ts";

// Where the adapter puts the signed link in a confirmation body.
export const CONFIRM_MARKER = "{{confirm}}";

// A pending contact's confirmation body. Its reference is random, so no two contacts share a body, a hash or a link.
export const confirmationBody = (address: string, reference: string): string =>
	`Confirm your new email address\n\nWe were asked to send your mail to ${address} from now on. If you asked for this, confirm it here:\n${CONFIRM_MARKER}\nIf you did not, ignore this message, and your mail keeps coming to this address.\n\nReference: ${reference}`;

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

export type Recorded = { state: "confirmed" | "pending"; confirmation_sha256: string | null };

// A customer's contacts, latest first: by recorded_at, then by the order they were recorded (migration 0028).
// Authority's latest-contact reads write the same order out.
const LATEST_FIRST = "order by recorded_at desc, seq desc";

// A contact a customer gave, as office_control. The first is the contact on file. Any other address is a contact
// change, an address on file before included: pending, with its confirmation body stored in mail_body. The latest
// contact given again changes nothing. The address is stored as the database's own lower(), whatever the locale.
export async function recordContact(pool: pg.Pool, c: { business: BusinessId; customer: string; address: string; at: Instant }): Promise<Recorded> {
	if (!ADDRESS.test(c.address)) throw new Error("recordContact: not one mail address");
	return tx(pool, async (db) => {
		await db.query("select lock_chain_heads()");
		const address = String((await db.query("select lower($1) as a", [c.address])).rows[0].a);
		const latest = (await db.query(`select address, state, confirmation_sha256 from customer_contact where business = $1 and customer = $2 ${LATEST_FIRST} limit 1`, [c.business, c.customer])).rows[0];
		if (latest?.address === address) return { state: latest.state, confirmation_sha256: latest.confirmation_sha256 };
		if (!latest) {
			await db.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmed_at) values ($1, $2, $3, 'confirmed', $4, $4)", [c.business, c.customer, address, c.at]);
			return { state: "confirmed", confirmation_sha256: null };
		}
		const body = confirmationBody(address, randomBytes(16).toString("base64url"));
		const hash = sha256(body);
		await db.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3)", [hash, body, c.at]);
		await db.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmation_sha256) values ($1, $2, $3, 'pending', $4, $5)", [c.business, c.customer, address, c.at, hash]);
		return { state: "pending", confirmation_sha256: hash };
	});
}

const FORM = `<!doctype html><meta charset="utf-8"><title>Confirm your new address</title><form method="post"><p>Send this business's mail to your new address from now on?</p><button type="submit">Confirm</button></form>`;

// The endpoint at <base>/<token>. A GET with a valid link answers the form, which posts back to the same URL. A POST
// confirms the pending contact whose confirmation body the link names; posting again changes nothing. A link whose
// contact is gone, or any other request, writes nothing.
export async function confirmEndpoint(pool: pg.Pool, key: Buffer, req: { method: string; url: string }, at: Instant): Promise<{ status: number; contentType: string; body: string }> {
	const text = (status: number, body: string) => ({ status, contentType: "text/plain; charset=utf-8", body });
	if (req.method !== "GET" && req.method !== "POST") return text(405, "method not allowed");
	const c = verifyConfirm(key, new URL(req.url, "https://confirm.invalid").pathname.split("/").at(-1) ?? "");
	if (!c) return text(404, "this confirmation link is not valid");
	if (req.method === "GET") return { status: 200, contentType: "text/html; charset=utf-8", body: FORM };
	const confirmed = await tx(pool, async (db) => {
		await db.query("select lock_chain_heads()");
		const where = "business = $1 and customer = $2 and confirmation_sha256 = $3";
		await db.query(`update customer_contact set state = 'confirmed', confirmed_at = $4 where ${where} and state = 'pending'`, [c.business, c.customer, c.sha256, at]);
		return ((await db.query(`select from customer_contact where ${where} and state = 'confirmed'`, [c.business, c.customer, c.sha256])).rowCount ?? 0) > 0;
	});
	return confirmed ? text(200, "Your new address is confirmed. This business's mail goes there from now on.") : text(404, "this confirmation link is not valid");
}
