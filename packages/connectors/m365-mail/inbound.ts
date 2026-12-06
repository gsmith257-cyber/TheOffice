// Inbound mail: subscriptions, change notifications and delta recovery (docs/spec/08-connectors.md#microsoft-365-mail).
// Graph behavior relied on here, read on Microsoft Learn on 1 December 2026:
//   - a notification is trusted only when its clientState matches the subscription's
//     (https://learn.microsoft.com/graph/change-notifications-delivery-webhooks#receive-notifications)
//   - lifecycle events reauthorizationRequired, subscriptionRemoved and missed, and what each asks of the app
//     (https://learn.microsoft.com/graph/change-notifications-lifecycle-events)
//   - an Outlook message subscription lives at most 10,080 minutes
//     (https://learn.microsoft.com/graph/change-notifications-overview#subscription-lifetime)
//   - delta rounds page by @odata.nextLink with $skiptoken and end with @odata.deltaLink with $deltatoken
//     (https://learn.microsoft.com/graph/delta-query-messages)
//   - a message's delta token lives only while Graph's token cache holds it. A token it no longer holds is answered
//     with a 4xx such as syncStateNotFound, or with 410 Gone, and the app must start a full sync
//     (https://learn.microsoft.com/graph/delta-query-overview#synchronization-reset and #token-duration, read
//     5 December 2026). The error's code can nest in innererror (https://learn.microsoft.com/graph/errors, read
//     5 December 2026)
//   - the notification URL is validated by a POST with ?validationToken=, which must be answered within 10 seconds
//     with 200, text/plain and the decoded token; a notification is answered 202 at once and validated after, and an
//     invalid one is ignored. Graph never sends a token that holds HTML or JavaScript, and escaping it is good
//     practice (https://learn.microsoft.com/graph/change-notifications-delivery-webhooks, read 4 and 5 December 2026)
import { timingSafeEqual } from "node:crypto";
import type { Manifest } from "../../core/connector/manifest.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Call, Disallowed } from "../../executor/connector.ts";
import { callFromLink } from "./link.ts";
import { ADDRESS, type Cursor, type InboundMessage, PROVIDER, sha256 } from "./mail.ts";

// One subscription per mailbox folder. The clientState is a secret: only its SHA-256 is stored.
export type Subscription = { id: string; mailbox: string; folder: string; expires_at: Instant; client_state_sha256: string };

export const MAX_LIFETIME_MINUTES = 10_080;
// Renew a day before expiry, so a failed renewal has a day of retries before notifications stop.
export const RENEW_BEFORE_MINUTES = 1_440;

export type Lifecycle = "reauthorizationRequired" | "subscriptionRemoved" | "missed";
export type Step = "renew" | "recreate" | "resync";

// What each lifecycle event asks of the connector. Every recovery ends in a delta resync, which finds anything the
// gap lost.
export const ON_LIFECYCLE: Record<Lifecycle, readonly Step[]> = {
	reauthorizationRequired: ["renew", "resync"],
	subscriptionRemoved: ["recreate", "resync"],
	missed: ["resync"],
};

export type Wake = { subscription: Subscription; steps: readonly Step[] };

const sameSecret = (state: unknown, digest: string): boolean => {
	if (typeof state !== "string") return false;
	const a = Buffer.from(sha256(state), "hex");
	const b = Buffer.from(digest, "hex");
	return a.length === b.length && timingSafeEqual(a, b);
};

// Verify a notification collection against the stored subscriptions. A forged item, or one for an unknown
// subscription, is dropped and counted. A change wakes a resync; it never carries a message the connector trusts.
export function notifications(payload: unknown, subs: ReadonlyMap<string, Subscription>): { wakes: Wake[]; rejected: number } {
	const items = (payload as { value?: unknown })?.value;
	const wakes: Wake[] = [];
	let rejected = 0;
	for (const item of Array.isArray(items) ? items : []) {
		const n = item as { subscriptionId?: unknown; clientState?: unknown; lifecycleEvent?: unknown };
		const sub = typeof n.subscriptionId === "string" ? subs.get(n.subscriptionId) : undefined;
		if (!sub || !sameSecret(n.clientState, sub.client_state_sha256)) {
			rejected++;
			continue;
		}
		const ev = n.lifecycleEvent;
		if (ev === undefined) wakes.push({ subscription: sub, steps: ["resync"] });
		else if (typeof ev === "string" && Object.hasOwn(ON_LIFECYCLE, ev)) wakes.push({ subscription: sub, steps: ON_LIFECYCLE[ev as Lifecycle] });
		else rejected++;
	}
	return { wakes, rejected };
}

export type HookResponse = { status: number; contentType: string; body: string };

// The webhook endpoint for both notificationUrl and lifecycleNotificationUrl. A validation request echoes its token, and
// a token with markup or control characters, or over 1024 characters, is refused with 400 and echoes nothing. A
// notification collection is answered 202 whatever it holds, and only items whose clientState matches wake a resync.
const VALIDATION_TOKEN = /^[^<>&"'\p{Cc}]{1,1024}$/u;
export function webhook(req: { method: string; url: string; body: string }, subs: ReadonlyMap<string, Subscription>): HookResponse & { wakes: Wake[]; rejected: number } {
	if (req.method !== "POST") return { status: 405, contentType: "text/plain", body: "", wakes: [], rejected: 0 };
	const token = new URL(req.url, "https://hooks.invalid").searchParams.get("validationToken");
	if (token !== null) {
		const valid = VALIDATION_TOKEN.test(token);
		return { status: valid ? 200 : 400, contentType: "text/plain", body: valid ? token : "", wakes: [], rejected: 0 };
	}
	let payload: unknown = null;
	try {
		payload = JSON.parse(req.body);
	} catch {
		// Ignored, like a forged notification.
	}
	return { status: 202, contentType: "text/plain", body: "", ...notifications(payload, subs) };
}

const minutesAfter = (at: Instant, minutes: number): Instant => new Date(Date.parse(at) + minutes * 60_000).toISOString() as Instant;

// How the inbound calls reach Graph (G-70). `record` commits the call's provider.called row, and each call waits for it
// before `send`, so a call whose record fails is never sent. `send` throws a Graph error answer as an error with its
// HTTP `status`, and the body's `error.code` and `error.innererror`.
export type Graph = { record: (c: Call) => Promise<void>; send: (c: Call) => Promise<unknown> };
const recorded = async (g: Graph, c: Call): Promise<unknown> => {
	await g.record(c);
	return g.send(c);
};

export function createSubscription(g: Graph, c: { mailbox: string; folder: string; notification_url: string; client_state: string; at: Instant }): Promise<unknown> {
	return recorded(g, {
		operation: "subscription.create",
		params: {},
		query: {},
		body: {
			changeType: "created",
			notificationUrl: c.notification_url,
			lifecycleNotificationUrl: c.notification_url,
			resource: `users/${c.mailbox}/mailFolders/${c.folder}/messages`,
			expirationDateTime: minutesAfter(c.at, MAX_LIFETIME_MINUTES - 1),
			clientState: c.client_state,
		},
		key: null,
	});
}

// A PATCH with a new expiry both renews and reauthorizes a subscription.
export const renewSubscription = (g: Graph, s: Subscription, at: Instant): Promise<unknown> =>
	recorded(g, {
		operation: "subscription.renew",
		params: { subscription: s.id },
		query: {},
		body: { expirationDateTime: minutesAfter(at, MAX_LIFETIME_MINUTES - 1) },
		key: null,
	});

export const dueForRenewal = (s: Subscription, at: Instant): boolean => Date.parse(s.expires_at) - Date.parse(at) <= RENEW_BEFORE_MINUTES * 60_000;

const instant = (v: unknown): Instant | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? (new Date(Date.parse(v)).toISOString() as Instant) : null);
// A time Postgres stores: an ISO time in the years 1 to 9999. Others print as year 0, or with a sign and six digits.
const storable = (t: Instant | null): Instant | null => (t && /^\d{4}-/.test(t) && !t.startsWith("0000") ? t : null);

// Parse one Graph message into the inbound record. Null for a deletion (`@removed`) or a message without an id. A
// sender or Reply-To that is not one mail address is dropped, so `from` may be null. The subject, body and Internet
// message id lose every NUL, which Postgres text cannot hold. A message whose receivedDateTime is missing, unreadable or
// outside the years Postgres stores takes its sentDateTime. When neither is storable but one is a time, it keeps that
// time and recordRound sets the message aside; when neither is a time, it takes `at`, the time of the round. So one odd
// message never stops the round.
export function parseMessage(raw: unknown, mailbox: string, folder: string, at: Instant): InboundMessage | null {
	const m = raw as Record<string, unknown> & { from?: { emailAddress?: { address?: unknown } }; body?: { content?: unknown }; replyTo?: { emailAddress?: { address?: unknown } }[] };
	if (typeof m !== "object" || m === null || "@removed" in m) return null;
	const id = m.id;
	if (typeof id !== "string" || !id) return null;
	const address = (v: unknown): string | null => (typeof v === "string" && ADDRESS.test(v) ? v.toLowerCase() : null);
	const text = (v: unknown): string | null => (typeof v === "string" ? v.replaceAll("\u0000", "") : null);
	const body = text(m.body?.content) ?? "";
	return {
		graph_id: id,
		internet_message_id: text(m.internetMessageId) ?? id,
		mailbox,
		folder,
		from: address(m.from?.emailAddress?.address),
		reply_to: (m.replyTo ?? []).flatMap((r) => address(r.emailAddress?.address) ?? []),
		subject: text(m.subject) ?? "",
		body,
		body_sha256: sha256(body),
		received_at: storable(instant(m.receivedDateTime)) ?? storable(instant(m.sentDateTime)) ?? instant(m.receivedDateTime) ?? instant(m.sentDateTime) ?? at,
		label: "untrusted",
	};
}

// Whether an error answer says Graph no longer holds the delta state: 410 Gone, or a 4xx whose code, or a code nested
// in its innererror, names the sync state, in any case. Learn names syncStateNotFound only as an example, so any code
// with "syncstate" or "resync" in it counts: a wrong reset costs one full sync, which the Graph-id keys absorb, and a
// missed one would stop the folder. graph/errors says to loop through the nested codes; its example spells the field
// innerError.
const RESYNC_CODE = /syncstate|resync/i;
export function syncReset(e: unknown): boolean {
	const status = (e as { status?: unknown } | null)?.status;
	if (status === 410) return true;
	if (typeof status !== "number" || status < 400 || status >= 500) return false;
	for (let x = e as { code?: unknown; innererror?: unknown; innerError?: unknown } | null; x && typeof x === "object"; x = (x.innererror ?? x.innerError) as typeof x) {
		if (typeof x.code === "string" && RESYNC_CODE.test(x.code)) return true;
	}
	return false;
}

// One delta round: from the cursor's $skiptoken when a round stopped part way, else its $deltatoken, or a full sync
// without either, page by nextLink until a deltaLink closes the round. Each link becomes a Call through callFromLink,
// so no URL from Graph is sent as it came. After `maxPages` pages the round stops and returns the next page's
// $skiptoken with the messages so far, so the caller records both and the next round goes on from there. When Graph
// no longer holds the round's token, the round starts again as a full sync, once. Any other failure part way returns
// nothing, so the next round repeats the pages; the caller records messages by graph id, so a repeat adds nothing.
export async function deltaRound(m: Manifest, g: Graph, cursor: Cursor, at: Instant, maxPages = 100): Promise<{ messages: InboundMessage[]; cursor: Cursor }> {
	const params = { mailbox: cursor.mailbox, folder: cursor.folder };
	const query = cursor.skiptoken !== null ? { $skiptoken: cursor.skiptoken } : cursor.deltatoken !== null ? { $deltatoken: cursor.deltatoken } : {};
	let call: Call = { operation: "messages.delta", params, query, body: null, key: null };
	const messages: InboundMessage[] = [];
	let restarted = false;
	// Only an answered call spends a page, so a restart always gets one and saves the full sync's progress.
	for (let pages = 0; ; ) {
		if (pages === maxPages) {
			const skiptoken = call.query.$skiptoken;
			if (!skiptoken) throw new Disallowed(`${PROVIDER}: a nextLink without a $skiptoken`);
			return { messages, cursor: { ...cursor, skiptoken } };
		}
		let answer: { value?: unknown[]; "@odata.nextLink"?: unknown; "@odata.deltaLink"?: unknown };
		await g.record(call);
		try {
			answer = (await g.send(call)) as typeof answer;
		} catch (e) {
			if (restarted || !Object.keys(call.query).length || !syncReset(e)) throw e;
			restarted = true;
			call = { ...call, query: {} };
			continue;
		}
		pages++;
		for (const raw of answer?.value ?? []) {
			const msg = parseMessage(raw, cursor.mailbox, cursor.folder, at);
			if (msg) messages.push(msg);
		}
		const next = answer?.["@odata.nextLink"];
		const done = answer?.["@odata.deltaLink"];
		if (typeof next === "string") {
			call = callFromLink(m, "messages.delta", params, next);
			continue;
		}
		if (typeof done === "string") {
			const token = callFromLink(m, "messages.delta", params, done).query.$deltatoken;
			if (!token) throw new Disallowed(`${PROVIDER}: a deltaLink without a $deltatoken`);
			return { messages, cursor: { ...cursor, deltatoken: token, skiptoken: null } };
		}
		throw new Disallowed(`${PROVIDER}: a delta page with neither a nextLink nor a deltaLink`);
	}
}
