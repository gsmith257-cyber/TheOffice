// The mail connectors' public HTTPS endpoints, served together on one host (build plan PR-09a): PR-11's
// change-notification webhook at each subscription's notification URL, its unsubscribe endpoint at the base the
// adapter's Config.unsubscribe names, and PR-11a's confirmation endpoint at the base the SendGrid adapter's
// Config.confirm names. A notification is answered first, within Graph's 10 seconds, and the wakes it verified run
// after, one at a time. The unsubscribe, confirmation and signup routes go to control's port, which writes
// mail_suppression and customer_contact as office_control; the executor never writes those tables.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Instant } from "../core/treasury/keys.ts";
import { type Subscription, type Wake, webhook } from "../connectors/m365-mail/inbound.ts";

// `location`, on a 303 control signed, sends the customer to a processor's hosted checkout page.
export type Page = { status: number; contentType: string; body: string; location?: string };
// `signature` is the Stripe-Signature header, the one header a route reads.
export type HostRequest = { method: string; url: string; body: string; signature?: string };

export type HostConfig<S extends Subscription> = {
	// The path of every subscription's notification URL, such as /graph/notify.
	notifyPath: string;
	// The path of Config.unsubscribe.base, such as /unsubscribe. A link is <base>/<token>.
	unsubscribePath: string;
	subscriptions: () => Promise<readonly S[]>;
	wake: (w: Wake & { subscription: S }) => Promise<unknown>;
	unsubscribe: (req: { method: string; url: string }, at: Instant) => Promise<Page>;
	// The path of the SendGrid adapter's Config.confirm, such as /confirm, and its endpoint (sendgrid/contact.ts).
	confirm?: { path: string; handle: (req: { method: string; url: string }, at: Instant) => Promise<Page> };
	// The processor's signed webhooks (08's Stripe connector), at <path>/<connector>, such as /stripe.
	stripe?: { path: string; handle: (req: HostRequest) => Promise<Page> };
	// A venture's signup form, at <path>/<business>, such as /signup (A1, docs/spec/07-security.md). Its handle is
	// control's signupEndpoint behind control's port, which records the address and answers the page.
	signup?: { path: string; handle: (req: { method: string; url: string; body: string }, at: Instant) => Promise<Page> };
	// A customer's hosted checkout, at <path>/<business> and its two return pages, such as /checkout (L61 B). Its handle
	// is control's checkoutEndpoint behind control's port, which runs the launch gate before any session opens.
	checkout?: { path: string; handle: (req: { method: string; url: string; body: string }) => Promise<Page> };
	now: () => Instant;
	// A wake that threw. Its notification was answered already, so Graph does not resend it; the hourly
	// mail.subscriptions cycle and the next notification's delta round recover what it missed.
	failed: (e: unknown) => void;
};

const text = (status: number, body: string): Page => ({ status, contentType: "text/plain; charset=utf-8", body });

export function mailHost<S extends Subscription>(cfg: HostConfig<S>): (req: HostRequest) => Promise<{ page: Page; after: () => Promise<void> }> {
	let queue: Promise<void> = Promise.resolve();
	const none = async () => {};
	return async (req) => {
		const url = new URL(req.url, "https://host.invalid");
		if (url.pathname === cfg.notifyPath) {
			// A validation request is answered before any read, so a slow database cannot fail it.
			const subs = url.searchParams.has("validationToken") ? new Map<string, S>() : new Map((await cfg.subscriptions()).map((s) => [s.id, s]));
			const r = webhook(req, subs);
			const wakes = r.wakes as (Wake & { subscription: S })[];
			const after = () => {
				for (const w of wakes) queue = queue.then(() => cfg.wake(w)).then(none, cfg.failed);
				return queue;
			};
			return { page: { status: r.status, contentType: r.contentType, body: r.body }, after };
		}
		if (url.pathname.startsWith(`${cfg.unsubscribePath}/`)) return { page: await cfg.unsubscribe(req, cfg.now()), after: none };
		if (cfg.confirm && url.pathname.startsWith(`${cfg.confirm.path}/`)) return { page: await cfg.confirm.handle(req, cfg.now()), after: none };
		if (cfg.stripe && url.pathname.startsWith(`${cfg.stripe.path}/`)) return { page: await cfg.stripe.handle(req), after: none };
		if (cfg.signup && url.pathname.startsWith(`${cfg.signup.path}/`)) return { page: await cfg.signup.handle({ method: req.method, url: req.url, body: req.body }, cfg.now()), after: none };
		if (cfg.checkout && url.pathname.startsWith(`${cfg.checkout.path}/`)) return { page: await cfg.checkout.handle({ method: req.method, url: req.url, body: req.body }), after: none };
		return { page: text(404, "not found"), after: none };
	};
}

// The largest body the host reads. A Graph notification collection is far smaller.
export const MAX_BODY_BYTES = 1 << 20;

async function bodyOf(req: IncomingMessage): Promise<string | null> {
	const parts: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY_BYTES) return null;
		parts.push(chunk as Buffer);
	}
	return Buffer.concat(parts).toString("utf8");
}

// The HTTP listener. TLS ends in front of it, at the host's ingress.
export function serve(handle: ReturnType<typeof mailHost>, failed: (e: unknown) => void): Server {
	return createServer((req, res) => {
		(async () => {
			const body = await bodyOf(req);
			const { page, after } = body === null ? { page: text(413, "too large"), after: async () => {} } : await handle({ method: req.method ?? "GET", url: req.url ?? "/", body, signature: [req.headers["stripe-signature"]].flat()[0] ?? "" });
			res.writeHead(page.status, { "content-type": page.contentType, ...(page.location ? { location: page.location } : {}) });
			res.end(page.body);
			await after();
		})().catch((e) => {
			failed(e);
			if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
			res.end();
		});
	});
}
