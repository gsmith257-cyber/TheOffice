// The unsubscribe link every outbound message carries (G-50). Following it writes a `mail_suppression` row, as
// office_control, and the executor refuses any later send to that address before the provider call.
//
// The link names the business and the address, with an HMAC-SHA256 over both under control's unsubscribe key, so only
// a link the business sent to that address can unsubscribe it: changing either part, or guessing a link, fails the MAC.
// The address is the recipient as the database stored it (its own lower(), whatever the locale), and nothing here
// changes its case, so the row matches the executor's exact comparison.
import { createHmac, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { BusinessId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";

export type Unsubscribe = { business: BusinessId; address: string };

const mac = (key: Buffer, payload: string): Buffer => createHmac("sha256", key).update(payload, "utf8").digest();

// `base` is the endpoint's https URL, such as https://mail.example.com/unsubscribe.
export function unsubscribeLink(base: string, key: Buffer, u: Unsubscribe): string {
	const payload = Buffer.from(JSON.stringify([u.business, u.address]), "utf8").toString("base64url");
	return `${base}/${payload}.${mac(key, payload).toString("base64url")}`;
}

// The business and address a link's last path segment names, or null when its MAC is not control's.
export function verifyToken(key: Buffer, token: string): Unsubscribe | null {
	const m = /^([A-Za-z0-9_-]{1,1024})\.([A-Za-z0-9_-]{43})$/.exec(token);
	if (!m) return null;
	const want = mac(key, m[1] as string);
	const got = Buffer.from(m[2] as string, "base64url");
	if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
	const v: unknown = JSON.parse(Buffer.from(m[1] as string, "base64url").toString("utf8"));
	if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "string" || typeof v[1] !== "string") return null;
	return { business: v[0] as BusinessId, address: v[1] };
}

// The endpoint: GET (the link in the body) or POST (a one-click List-Unsubscribe-Post) to <base>/<token>. A valid
// link writes the row once; following it again changes nothing. Any other request is refused and writes nothing.
export async function unsubscribeEndpoint(pool: pg.Pool, key: Buffer, req: { method: string; url: string }, at: Instant): Promise<{ status: number; body: string }> {
	if (req.method !== "GET" && req.method !== "POST") return { status: 405, body: "method not allowed" };
	const token = new URL(req.url, "https://unsubscribe.invalid").pathname.split("/").at(-1) ?? "";
	const u = verifyToken(key, token);
	if (!u) return { status: 404, body: "this unsubscribe link is not valid" };
	const c = await pool.connect();
	try {
		await c.query("begin");
		await c.query("select lock_chain_heads()");
		await c.query("insert into mail_suppression (business, address, suppressed_at) values ($1, $2, $3) on conflict do nothing", [u.business, u.address, at]);
		await c.query("commit");
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
	return { status: 200, body: "You are unsubscribed. This business will send you no more mail." };
}
