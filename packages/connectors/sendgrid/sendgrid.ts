// The SendGrid connector (build plan PR-11a, docs/spec/08-connectors.md#microsoft-365-mail): a business's new messages
// to its customers, transactional and marketing, from its authenticated domain, through SendGrid's v3 Mail Send. A
// reply to inbound mail goes through the Microsoft 365 connector. The footer, the unsubscribe link and the data-flow
// check are PR-11's, imported from m365-mail.
//
// SendGrid's documents, read on 10 December 2026 at https://www.twilio.com/docs/sendgrid/:
//   api-reference/mail-send/mail-send   POST https://api.sendgrid.com/v3/mail/send answers 202 Accepted. Its
//     mail_settings offer four filters that bypass suppressions: bypass_list_management, every unsubscribe group and
//     suppression; bypass_spam_management; bypass_bounce_management; and bypass_unsubscribe_management, the global
//     unsubscribes. `headers` may set any header but x-sg-id, x-sg-eid, received, dkim-signature, Content-Type,
//     Content-Transfer-Encoding, To, From, Subject, Reply-To, CC and BCC. `custom_args` ride with the message into its
//     activity data.
//   for-developers/sending-email/sandbox-mode   mail_settings.sandbox_mode validates a request and delivers nothing. A
//     valid request answers 200, and makes no Email Activity event.
//   api-reference/email-activity/filter-all-messages and for-developers/sending-email/getting-started-email-activity-api
//     GET /v3/messages?query=...&limit=... lists messages; `unique_args['name']="value"` is one of its query types. It
//     needs the Email Activity history add-on, which keeps 30 days of events (ui/analytics-and-reporting/
//     email-activity-feed).
import { readFileSync } from "node:fs";
import type { Action, Addressed } from "../../core/authority/action.ts";
import { canonical } from "../../core/authority/digest.ts";
import type { BusinessId } from "../../core/ids.ts";
import { type Manifest, NEW_MESSAGE_PROVIDER, parseManifest } from "../../core/connector/manifest.ts";
import { type Adapter, type Call, Disallowed, type Effect, type Request } from "../../executor/connector.ts";
import { ADDRESS, dataFlowProblem, type Footer, missingParts, render, sha256 } from "../m365-mail/mail.ts";
import { unsubscribeLink } from "../m365-mail/unsubscribe.ts";
import { CONFIRM_MARKER, confirmLink } from "./contact.ts";
import { sandboxIn } from "./transport.ts";

export const PROVIDER = NEW_MESSAGE_PROVIDER;
export const MANIFEST: Record<string, unknown> = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
const SEND_PATH = "/v3/mail/send";

// Every filter SendGrid's mail_settings documents that bypasses a suppression list (G-50). check() refuses each by name,
// enabled or not, and any other mail_settings key that starts with bypass_.
export const BYPASS = ["bypass_list_management", "bypass_spam_management", "bypass_bounce_management", "bypass_unsubscribe_management"] as const;

// The custom argument that carries a send's idempotency key, which the Email Activity lookup finds it by (G-16).
export const KEY_ARG = "office_key";
const keyOf = (key: string | null): string => {
	if (!key || !/^[A-Za-z0-9_-]{1,128}$/.test(key)) throw new Disallowed(`${PROVIDER}: an idempotency key must be letters, digits, _ or -`);
	return key;
};

// The tracking SendGrid would add. All of it stays off: click tracking rewrites links, the unsubscribe and confirmation
// links among them, and its own subscription link would bypass the business's suppression list.
const TRACKING_OFF = { click_tracking: { enable: false, enable_text: false }, open_tracking: { enable: false }, subscription_tracking: { enable: false }, ganalytics: { enable: false } };
const ONE_CLICK = "List-Unsubscribe=One-Click";
// Whether two JSON values are equal. A value canonical() cannot encode, such as a missing one, equals nothing.
const same = (x: unknown, y: unknown): boolean => {
	try {
		return canonical(x) === canonical(y);
	} catch {
		return false;
	}
};

// A new message's approved body: its subject on the first line, a blank line, then the text.
export function parts(body: string): { subject: string; text: string } | null {
	const m = /^([^\r\n]{1,200})\r?\n\r?\n([\s\S]*\S[\s\S]*)$/.exec(body);
	const subject = m?.[1]?.trim();
	return m && subject ? { subject, text: m[2] as string } : null;
}

export type Config = {
	// The approved body by its hash, from `mail_body` (m365-mail/store.ts approvedBody). The digest covers the hash.
	body: (sha256: string) => Promise<string | null> | string | null;
	// The business's disclosure and postal address, or null when it has none on file, and its sender, an address on its
	// authenticated domain, or null when it has none. The executor reads all three from the mail_footer view
	// (m365-mail/store.ts mailIdentity), so each may answer through a Promise.
	footer: (business: BusinessId) => Promise<Omit<Footer, "unsubscribe_url"> | null> | Omit<Footer, "unsubscribe_url"> | null;
	sender: (business: BusinessId) => Promise<{ email: string; name: string } | null> | { email: string; name: string } | null;
	// The https base of the unsubscribe endpoint and of the confirmation endpoint, and the key both links are signed with.
	unsubscribe: { base: string; key: Buffer };
	confirm: string;
	// Tests and the development executor override manifest fields such as `environment`. A development manifest sends
	// every message in SendGrid's sandbox mode, and a production one never does (transport.ts sandboxIn).
	manifest?: Record<string, unknown>;
};

// L47: the executor hands the adapter the stored action with the address it read from the bound contact row, once
// that address hashed to recipient_sha256 (m365-mail's dataFlowProblem checks it again before any call is built).
type NewMessage = Addressed & { to: { customer: string } };

export function sendgrid(cfg: Config): Adapter & { readonly parsed: Manifest } {
	const raw = { ...MANIFEST, ...cfg.manifest };
	const parsed = parseManifest(raw);
	if (!parsed.ok) throw new Error(`sendgrid manifest: ${parsed.errors.join("; ")}`);
	const sandbox = sandboxIn(parsed.value.environment);

	function message(a: Action | null): NewMessage {
		if (a?.kind !== "mail.send" || a.thread || !("customer" in a.to)) throw new Disallowed(`${PROVIDER}: only a new message to a customer, under its capability, goes through this connector`);
		return a as NewMessage;
	}
	// The business's footer with the recipient's unsubscribe link, or null.
	const linked = (a: NewMessage, f: Omit<Footer, "unsubscribe_url"> | null): Footer | null =>
		f && { ...f, unsubscribe_url: unsubscribeLink(cfg.unsubscribe.base, cfg.unsubscribe.key, { business: a.business, address: a.address }) };

	// Why a send's body may not leave, or null. It judges the request as built, whatever built it: only the keys this
	// connector sends, each with no key of its own beyond the adapter's, no suppression bypass, the action's one
	// recipient, exactly the business's sender, a one-line subject, one text/plain part, and the footer with the
	// unsubscribe link in the text and in both one-click headers (RFC 8058). `from` and `f` are the business's sender and
	// footer as Config answered them.
	function problem(body: Readonly<Record<string, unknown>> | null, key: string | null, a: NewMessage, from: { email: string; name: string } | null, f: Footer | null): string | null {
		const b = (body ?? {}) as Record<string, any>;
		const settings = b.mail_settings ?? {};
		const bypass = Object.keys(settings).find((k) => k.toLowerCase().startsWith("bypass_"));
		if (bypass) return `the send sets the suppression bypass ${bypass}`;
		const extra = Object.keys(b).filter((k) => !["personalizations", "from", "subject", "content", "headers", "mail_settings", "tracking_settings"].includes(k));
		if (extra.length) return `the send sets ${extra.join(", ")}`;
		if (!same(settings, { sandbox_mode: { enable: sandbox }, footer: { enable: false } })) return `the mail settings are ${JSON.stringify(settings)}`;
		if (!same(b.tracking_settings, TRACKING_OFF)) return "the send turns tracking on";
		if (!same(b.personalizations, [{ to: [{ email: a.address }], custom_args: { [KEY_ARG]: key } }]))
			return `the send goes to ${JSON.stringify(b.personalizations)}, not only ${JSON.stringify([a.address])}`;
		if (!same(b.from, from)) return "the send is not from the business's sender";
		// The one line parts() takes: a CR or LF in it would start another header.
		if (typeof b.subject !== "string" || !/^[^\r\n]{1,200}$/.test(b.subject)) return "the subject is not one line of 1 to 200 characters";
		if (!f) return "the business has no footer on file";
		if (!same(b.headers, { "List-Unsubscribe": `<${f.unsubscribe_url}>`, "List-Unsubscribe-Post": ONE_CLICK })) return "the send lacks the one-click unsubscribe headers";
		const value = b.content?.[0]?.value;
		if (typeof value !== "string" || !same(b.content, [{ type: "text/plain", value }])) return "the content is not one text/plain part";
		const missing = missingParts(value, f);
		return missing.length ? `the body lacks ${missing.join(", ")}` : null;
	}

	return {
		manifest: raw,
		parsed: parsed.value,
		async write(action, key): Promise<Call> {
			const a = message(action);
			const flow = dataFlowProblem(a);
			if (flow) throw new Disallowed(`${PROVIDER}: ${flow}`);
			const from = await cfg.sender(a.business);
			if (!from || !ADDRESS.test(from.email)) throw new Disallowed(`${PROVIDER}: the business has no sender address on file`);
			const approved = await cfg.body(a.body_sha256);
			if (approved === null || sha256(approved) !== a.body_sha256) throw new Disallowed(`${PROVIDER}: no body with the approved hash`);
			const p = parts(approved);
			if (!p) throw new Disallowed(`${PROVIDER}: an approved body starts with its subject line, then a blank line`);
			const f = linked(a, await cfg.footer(a.business));
			if (!f) throw new Disallowed(`${PROVIDER}: the business has no footer on file`);
			// A confirmation body's link, signed for this customer and this body, whose hash names the one contact it confirms.
			const text = p.text.replaceAll(CONFIRM_MARKER, confirmLink(cfg.confirm, cfg.unsubscribe.key, { business: a.business, customer: a.to.customer, sha256: a.body_sha256 }));
			const value = render(text, f);
			const missing = missingParts(value, f);
			if (missing.length) throw new Disallowed(`${PROVIDER}: the body lacks ${missing.join(", ")}`);
			return {
				operation: "mail.send",
				params: {},
				query: {},
				body: {
					personalizations: [{ to: [{ email: a.address }], custom_args: { [KEY_ARG]: keyOf(key) } }],
					from,
					subject: p.subject,
					content: [{ type: "text/plain", value }],
					headers: { "List-Unsubscribe": `<${f.unsubscribe_url}>`, "List-Unsubscribe-Post": ONE_CLICK },
					mail_settings: { sandbox_mode: { enable: sandbox }, footer: { enable: false } },
					tracking_settings: TRACKING_OFF,
				},
				key,
			};
		},
		// The executor awaits the check. A sender and footer Config answers at once are judged at once, and ones read from
		// the mail_footer view once both answer.
		check(r: Request, action: Action | null): void | Promise<void> {
			if (r.path !== SEND_PATH) return;
			const a = message(action);
			const judge = (from: { email: string; name: string } | null, f: Omit<Footer, "unsubscribe_url"> | null): void => {
				const why = problem(r.body, r.key, a, from, linked(a, f));
				if (why) throw new Disallowed(`${PROVIDER}: ${why}`);
			};
			const from = cfg.sender(a.business);
			const f = cfg.footer(a.business);
			return from instanceof Promise || f instanceof Promise ? Promise.all([from, f]).then(([x, y]) => judge(x, y)) : judge(from, f);
		},
		lookup(key): Call {
			return { operation: "messages.lookup", params: {}, query: { query: `unique_args['${KEY_ARG}']="${keyOf(key)}"` }, body: null, key: null };
		},
		// SendGrid accepts a send with 202, or validates one in sandbox mode with 200: the message is queued, so the write
		// has its effect. A lookup that lists a message with the key found it.
		read(call, answer): Effect | null | "unknown" {
			const a = answer as { status?: unknown; messages?: unknown } | null;
			if (call.operation === "mail.send") return a?.status === (sandbox ? 200 : 202) ? { provider_ref: `${PROVIDER}:${call.key}`, amount_cents: 0 } : "unknown";
			const key = new RegExp(`^unique_args\\['${KEY_ARG}'\\]="([A-Za-z0-9_-]+)"$`).exec(call.query.query ?? "")?.[1];
			return Array.isArray(a?.messages) && a.messages.length && key ? { provider_ref: `${PROVIDER}:${key}`, amount_cents: 0 } : null;
		},
	};
}
