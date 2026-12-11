// The unsubscribe link every outbound message carries (G-50). The mail adapter signs it into each reply's footer.
// Opening it shows a confirmation form; posting that form, or a one-click List-Unsubscribe-Post (RFC 8058), writes a
// `mail_suppression` row, as office_control, and the executor refuses any later send to that address before the
// provider call. A GET writes nothing, so a mail gateway that fetches every link to scan it unsubscribes nobody.
//
// The link names the business and the address, with an HMAC-SHA256 over both under the unsubscribe key, so only
// a link the business sent to that address can unsubscribe it: changing either part, or guessing a link, fails the MAC.
// The address is the recipient as the database stored it (its own lower(), whatever the locale), and nothing here
// changes its case, so the row matches the executor's exact comparison.
import { createHmac, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { BusinessId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { tx } from "./store.ts";

export type Unsubscribe = { business: BusinessId; address: string };

export const mac = (key: Buffer, payload: string): Buffer => createHmac("sha256", key).update(payload, "utf8").digest();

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

const CONFIRM = `<!doctype html><meta charset="utf-8"><title>Unsubscribe</title><form method="post"><p>Stop all mail from this business to this address?</p><button type="submit" name="List-Unsubscribe" value="One-Click">Unsubscribe</button></form>`;

// The endpoint at <base>/<token>. A GET with a valid link answers the confirmation form, which posts back to the same
// URL. A POST with a valid link writes the row once; posting again changes nothing. Any other request is refused and
// writes nothing. PR-09a serves it, with the change-notification webhook.
export async function unsubscribeEndpoint(pool: pg.Pool, key: Buffer, req: { method: string; url: string }, at: Instant): Promise<{ status: number; contentType: string; body: string }> {
	const text = (status: number, body: string) => ({ status, contentType: "text/plain; charset=utf-8", body });
	if (req.method !== "GET" && req.method !== "POST") return text(405, "method not allowed");
	const token = new URL(req.url, "https://unsubscribe.invalid").pathname.split("/").at(-1) ?? "";
	const u = verifyToken(key, token);
	if (!u) return text(404, "this unsubscribe link is not valid");
	if (req.method === "GET") return { status: 200, contentType: "text/html; charset=utf-8", body: CONFIRM };
	await tx(pool, async (c) => {
		await c.query("select lock_chain_heads()");
		await c.query("insert into mail_suppression (business, address, suppressed_at) values ($1, $2, $3) on conflict do nothing", [u.business, u.address, at]);
	});
	return text(200, "You are unsubscribed. This business will send you no more mail.");
}
