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
import { timingSafeEqual } from "node:crypto";
import type { Manifest } from "../../core/connector/manifest.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Call, Disallowed } from "../../executor/connector.ts";
import { callFromLink } from "./link.ts";
import { type Cursor, type InboundMessage, PROVIDER, sha256 } from "./mail.ts";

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

const minutesAfter = (at: Instant, minutes: number): Instant => new Date(Date.parse(at) + minutes * 60_000).toISOString() as Instant;

export function createSubscription(c: { mailbox: string; folder: string; notification_url: string; client_state: string; at: Instant }): Call {
	return {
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
	};
}

// A PATCH with a new expiry both renews and reauthorizes a subscription.
export const renewSubscription = (s: Subscription, at: Instant): Call => ({
	operation: "subscription.renew",
	params: { subscription: s.id },
	query: {},
	body: { expirationDateTime: minutesAfter(at, MAX_LIFETIME_MINUTES - 1) },
	key: null,
});

export const dueForRenewal = (s: Subscription, at: Instant): boolean => Date.parse(s.expires_at) - Date.parse(at) <= RENEW_BEFORE_MINUTES * 60_000;

// Parse one Graph message into the inbound record. Null for a deletion (`@removed`) or a draft the mailbox sent.
export function parseMessage(raw: unknown, mailbox: string, folder: string): InboundMessage | null {
	const m = raw as Record<string, unknown> & { from?: { emailAddress?: { address?: unknown } }; body?: { content?: unknown }; replyTo?: { emailAddress?: { address?: unknown } }[] };
	if (typeof m !== "object" || m === null || "@removed" in m) return null;
	const from = m.from?.emailAddress?.address;
	const id = m.id;
	if (typeof id !== "string" || typeof from !== "string") return null;
	const body = typeof m.body?.content === "string" ? m.body.content : "";
	return {
		graph_id: id,
		internet_message_id: typeof m.internetMessageId === "string" ? m.internetMessageId : id,
		mailbox,
		folder,
		from: from.toLowerCase(),
		reply_to: (m.replyTo ?? []).map((r) => String(r.emailAddress?.address ?? "").toLowerCase()).filter(Boolean),
		subject: typeof m.subject === "string" ? m.subject : "",
		body,
		body_sha256: sha256(body),
		received_at: new Date(Date.parse(String(m.receivedDateTime))).toISOString() as Instant,
		label: "untrusted",
	};
}

// One delta round: from the cursor's $deltatoken, or a full sync without one, page by nextLink until a deltaLink
// closes the round. Each link becomes a Call through callFromLink, so no URL from Graph is sent as it came. The new
// cursor is returned only with a complete round, so a failure part way leaves the old cursor and the next round
// repeats the pages; the caller records messages by graph id, so a repeat adds nothing.
export async function deltaRound(m: Manifest, fetch: (c: Call) => Promise<unknown>, cursor: Cursor, maxPages = 100): Promise<{ messages: InboundMessage[]; cursor: Cursor }> {
	const params = { mailbox: cursor.mailbox, folder: cursor.folder };
	let call: Call = { operation: "messages.delta", params, query: cursor.deltatoken === null ? {} : { $deltatoken: cursor.deltatoken }, body: null, key: null };
	const messages: InboundMessage[] = [];
	for (let page = 0; page < maxPages; page++) {
		const answer = (await fetch(call)) as { value?: unknown[]; "@odata.nextLink"?: unknown; "@odata.deltaLink"?: unknown };
		for (const raw of answer?.value ?? []) {
			const msg = parseMessage(raw, cursor.mailbox, cursor.folder);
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
			return { messages, cursor: { ...cursor, deltatoken: token } };
		}
		throw new Disallowed(`${PROVIDER}: a delta page with neither a nextLink nor a deltaLink`);
	}
	throw new Disallowed(`${PROVIDER}: a delta round longer than ${maxPages} pages`);
}
