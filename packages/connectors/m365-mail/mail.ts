// The Microsoft 365 mail connector (build plan PR-11, docs/spec/08-connectors.md#microsoft-365-mail). One instance per
// business, with the business's own Entra app, which Exchange RBAC for Applications scopes to its shared mailbox.
//
//   inbound   a change notification only wakes the sync. Delta queries are the record, from a cursor per mailbox and
//             folder, so a missed or forged notification loses nothing and adds nothing (inbound.ts).
//   outbound  a mail.send that replies to an inbound thread. The adapter checks the data-flow table and renders the
//             footer before it builds the call, so a refused reply never reaches Graph (G-50).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Action, ActionOf, Addressed } from "../../core/authority/action.ts";
import type { DataClass } from "../../core/authority/kinds.ts";
import type { BusinessId, ConnectorId } from "../../core/ids.ts";
import { type Manifest, parseManifest } from "../../core/connector/manifest.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Adapter, type Call, callFromLink, Disallowed, type Effect, type FeedEffect } from "../../executor/connector.ts";
import { unsubscribeLink } from "./unsubscribe.ts";

export const PROVIDER = "m365-mail";
export const MANIFEST: Record<string, unknown> = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));

export const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

// An inbound message as the connector records it. Untrusted evidence: it can open a task or a case, never change a
// registry. `reply_to` is kept apart from `from`, because a reply goes to the sender and never to a Reply-To header an
// outsider set. `from` is null when Graph's sender is not one mail address, such as an Exchange X.500 name or an
// empty one: the message still opens a task, and no reply can name it.
export type InboundMessage = {
	graph_id: string;
	internet_message_id: string;
	mailbox: string;
	folder: string;
	from: string | null;
	reply_to: readonly string[];
	subject: string;
	body: string;
	body_sha256: string;
	received_at: Instant;
	label: "untrusted";
};

// Delta state for one mailbox folder: the $deltatoken that closed the last complete round, or null before the first,
// and the $skiptoken of the next page when a round stopped at its page limit, or null. A round resumes from the
// $skiptoken when there is one, so a backlog of any size syncs over several rounds.
export type Cursor = { mailbox: string; folder: string; deltatoken: string | null; skiptoken: string | null };

// The footer every outbound message carries: the AI disclosure first, then the O-11 postal address and an unsubscribe
// link (G-50). The adapter signs the link itself, for the reply's business and recipient.
export type Footer = { disclosure: string; postal_address: string; unsubscribe_url: string };

export const render = (body: string, f: Footer): string => `${f.disclosure}\n\n${body}\n\n--\n${f.postal_address}\nUnsubscribe: ${f.unsubscribe_url}\n`;

// The parts of the footer a rendered body lacks. The disclosure must come first. A part that is not text, such as a
// postal address the database holds as null, is lacking, so the send is refused rather than broken.
const present = (part: unknown): part is string => typeof part === "string" && part.trim() !== "";
export function missingParts(rendered: string, f: Footer): string[] {
	const out: string[] = [];
	if (!present(f.disclosure) || !rendered.startsWith(f.disclosure)) out.push("disclosure");
	if (!present(f.postal_address) || !rendered.includes(f.postal_address)) out.push("postal_address");
	if (!/^https:\/\/\S+$/.test(f.unsubscribe_url) || !rendered.includes(f.unsubscribe_url)) out.push("unsubscribe_url");
	return out;
}

// The data-flow table (docs/spec/04-authority.md#data-flow-table) for a reply. A lead is the one free-text recipient,
// and gets public or business-internal data only (docs/spec/07-security.md). A customer's contact on file may also
// get their own personal data; control resolved the contact from the registry, and a pending contact gets none.
const MAY_RECEIVE: Record<"lead" | "customer", readonly DataClass[]> = {
	lead: ["public", "business_internal"],
	customer: ["public", "business_internal", "customer_personal"],
};
// One address: no space, control character, angle bracket, quote, comma or semicolon, which a mail client reads as a
// list or a display name, and Postgres cannot store a NUL. No bidi control (U+061C, U+200E, U+200F, U+202A to U+202E,
// U+2066 to U+2069), which would show a person another address than the one stored. The top-level domain is letters,
// or an internationalized one as its xn-- label. No `u` flag: with it, `i` would let [a-z] match non-ASCII letters that
// fold to ASCII.
const ADDRESS_PART = String.raw`[^\s\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069@<>",;]+`;
export const ADDRESS = new RegExp(String.raw`^${ADDRESS_PART}@${ADDRESS_PART}\.([a-z]{2,}|xn--[a-z0-9-]*[a-z0-9])$`, "i");
// Whether an ISO time is one Postgres's timestamptz stores: the years 1 to 9999. Others print as year 0, or with a sign
// and six digits.
export const storableTime = (t: string): boolean => /^\d{4}-/.test(t) && !t.startsWith("0000");

// L47 (G-25): the stored action holds no address. The executor reads the one row it binds at send time and hands the
// adapter that address with the action, so a mail connector takes its recipient only from the executor, and only one
// that hashes to the approved recipient_sha256.
export function dataFlowProblem(a: ActionOf<"mail.send">): string | null {
	const to = "lead" in a.to ? "lead" : "customer";
	const address = (a as Partial<Addressed>).address;
	if (typeof address !== "string") return "the executor handed over no recipient";
	if (sha256(address) !== a.recipient_sha256) return "the recipient is not the address the approval bound";
	if (!ADDRESS.test(address)) return "the recipient is not one mail address";
	const barred = a.data.filter((d) => !MAY_RECEIVE[to].includes(d));
	return barred.length ? `the data-flow table does not let ${barred.join(", ")} go to a ${to}` : null;
}

// The single-value extended property that carries a reply's idempotency key, so the Sent Items copy can be found by
// it. Graph keeps no idempotency keys of its own; the executor never resends a write and looks it up instead (G-16).
export const KEY_PROPERTY = "String {6d7b0b0e-58c4-4c3e-9a51-3b1f0f6d2a41} Name TheOfficeKey";
export function lookupFilter(key: string): string {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(key)) throw new Disallowed(`${PROVIDER}: an idempotency key must be letters, digits, _ or -`);
	return `singleValueExtendedProperties/Any(ep: ep/id eq '${KEY_PROPERTY}' and ep/value eq '${key}')`;
}
// Asks Graph to return the key's property with each message, so a listed draft shows whether it carries the key.
const EXPAND_KEY = `singleValueExtendedProperties($filter=id eq '${KEY_PROPERTY}')`;
// Whether a Graph message carries this key in its expanded property. Graph may spell the property id's GUID in
// another case.
const carries = (m: { singleValueExtendedProperties?: unknown } | null | undefined, key: string): boolean =>
	Array.isArray(m?.singleValueExtendedProperties) && m.singleValueExtendedProperties.some((p: { id?: unknown; value?: unknown } | null) => typeof p?.id === "string" && p.id.toLowerCase() === KEY_PROPERTY.toLowerCase() && p.value === key);

export type Config = {
	// The approved body by its hash, from `mail_body` (store.ts). The digest covers the hash, so a different body is
	// refused.
	body: (sha256: string) => Promise<string | null> | string | null;
	// The business's disclosure and postal address, or null when it has none on file. The executor reads both from the
	// mail_footer view (store.ts mailIdentity), so it may answer through a Promise.
	footer: (business: BusinessId) => Promise<Omit<Footer, "unsubscribe_url"> | null> | Omit<Footer, "unsubscribe_url"> | null;
	// The https base the unsubscribe endpoint is served at, and the key its links are signed with (unsubscribe.ts).
	unsubscribe: { base: string; key: Buffer };
	// Tests and the development executor override manifest fields such as `environment`.
	manifest?: Record<string, unknown>;
	// Each connector's business's shared mailbox, whose Sent Items the effects feed reads, or null for a connector the
	// executor holds no mailbox for. The executor reads it from the connector's vault scope with the business's app.
	// Without it the adapter has no feed.
	mailboxOf?: (connector: ConnectorId) => string | null;
};

// The connector's own mailbox, or Disallowed for a connector with none: a feed never reads a mailbox it was not given
// for that connector.
const mailboxOf = (of: (connector: ConnectorId) => string | null, connector: ConnectorId): string => {
	const box = of(connector);
	if (!box) throw new Disallowed(`${PROVIDER}: no mailbox is held for ${connector}`);
	return box;
};

// The time of a window's edge as Graph's $filter takes it, or Disallowed for a time that does not parse, so no other
// text reaches the filter.
const filterTime = (t: string): string => {
	const ms = Date.parse(t);
	if (Number.isNaN(ms)) throw new Disallowed(`${PROVIDER}: ${JSON.stringify(t)} is not a time`);
	return new Date(ms).toISOString();
};

// The recipient addresses of a Graph recipient collection, lowercased.
export const addresses = (rs: unknown): string[] => (Array.isArray(rs) ? rs.map((r) => String((r as { emailAddress?: { address?: unknown } })?.emailAddress?.address ?? "").toLowerCase()) : []);

// A reply takes three calls, because Graph's one-call reply cannot fix its recipients: it goes to the original's
// Reply-To when there is one, and a toRecipients in the call adds recipients rather than replacing them (message:
// reply, read 4 December 2026). So the adapter creates a reply draft, sets every recipient field and the body on it,
// checks the draft Graph answers with, and only then sends it:
//   message.createReply  POST  .../messages/{message}/createReply  -> 201 and the draft (message: createReply)
//   draft.update         PATCH .../messages/{draft}               -> 200 and the updated draft (Update message)
//   draft.send           POST  .../messages/{draft}/send          -> 202 and no body (message: send)
// Graph keeps no idempotency keys. The key rides in a single-value extended property set on the draft, and sent.lookup
// finds the Sent Items copy by it (G-16). A 202 says nothing of the effect, so read() leaves it to that lookup.
// createReply sends no body: its v1.0 page says "This method doesn't require a request body" and documents no
// parameter that sets other properties; only the beta page's `message` takes "any writeable properties" (message:
// createReply, read 6 December 2026). So the draft update stamps the key, and a draft whose createReply answer was
// lost carries none. The live reply test checks in the real tenant that Graph keeps the update's stamp.
export function m365Mail(cfg: Config): Adapter & { readonly parsed: Manifest } {
	const raw = { ...MANIFEST, ...cfg.manifest };
	const boxOf = cfg.mailboxOf;
	const parsed = parseManifest(raw);
	if (!parsed.ok) throw new Error(`m365-mail manifest: ${parsed.errors.join("; ")}`);

	type Reply = ActionOf<"mail.send"> & { thread: NonNullable<ActionOf<"mail.send">["thread"]> };
	function reply(a: Action): Reply {
		if (a.kind !== "mail.send" || !a.thread) throw new Disallowed(`${PROVIDER}: only a reply to an inbound thread goes through this connector`);
		return a as Reply;
	}

	// The body the reply carries, after every check that refuses it before the provider call.
	async function content(a: Reply): Promise<string> {
		const flow = dataFlowProblem(a);
		if (flow) throw new Disallowed(`${PROVIDER}: ${flow}`);
		const body = await cfg.body(a.body_sha256);
		if (body === null || sha256(body) !== a.body_sha256) throw new Disallowed(`${PROVIDER}: no body with the approved hash`);
		const parts = await cfg.footer(a.business);
		if (!parts) throw new Disallowed(`${PROVIDER}: the business has no footer on file`);
		const f = { ...parts, unsubscribe_url: unsubscribeLink(cfg.unsubscribe.base, cfg.unsubscribe.key, { business: a.business, address: (a as Addressed).address }) };
		const rendered = render(body, f);
		const missing = missingParts(rendered, f);
		if (missing.length) throw new Disallowed(`${PROVIDER}: the body lacks ${missing.join(", ")}`);
		return rendered;
	}

	return {
		manifest: raw,
		parsed: parsed.value,
		async write(action, key): Promise<Call> {
			const a = reply(action);
			lookupFilter(key);
			await content(a);
			return { operation: "message.createReply", params: { mailbox: a.thread.mailbox, message: a.thread.message }, query: {}, body: null, key };
		},
		async next(call, answer, action): Promise<Call | null> {
			const a = reply(action);
			const mailbox = a.thread.mailbox;
			if (call.operation === "message.createReply") {
				const draft = (answer as { id?: unknown })?.id;
				if (typeof draft !== "string" || !draft) throw new Disallowed(`${PROVIDER}: createReply answered without a draft id`);
				return {
					operation: "draft.update",
					params: { mailbox, message: draft },
					query: {},
					// Every recipient field is set, so the draft goes only to the resolved recipient and never to the Reply-To
					// Graph addressed it to.
					body: {
						toRecipients: [{ emailAddress: { address: (a as Addressed).address } }],
						ccRecipients: [],
						bccRecipients: [],
						body: { contentType: "text", content: await content(a) },
						singleValueExtendedProperties: [{ id: KEY_PROPERTY, value: call.key }],
					},
					key: call.key,
				};
			}
			if (call.operation === "draft.update") {
				const m = answer as { isDraft?: unknown; toRecipients?: unknown; ccRecipients?: unknown; bccRecipients?: unknown };
				const to = [...addresses(m?.toRecipients), ...addresses(m?.ccRecipients), ...addresses(m?.bccRecipients)];
				const want = [(a as Addressed).address.toLowerCase()];
				if (m?.isDraft !== true || to.length !== want.length || !to.every((r, i) => r === want[i])) throw new Disallowed(`${PROVIDER}: the draft goes to ${JSON.stringify(to)}, not only ${JSON.stringify(want)}`);
				return { operation: "draft.send", params: { mailbox, message: call.params.message ?? "" }, query: {}, body: null, key: call.key };
			}
			return null;
		},
		lookup(key, action): Call {
			const a = reply(action);
			return { operation: "sent.lookup", params: { mailbox: a.thread.mailbox }, query: { $filter: lookupFilter(key) }, body: null, key: null };
		},
		read(call, answer): Effect | null | "unknown" {
			if (call.operation === "draft.send") return "unknown";
			if (call.operation === "sent.lookup") {
				const found = (answer as { value?: unknown[] })?.value ?? [];
				const key = /ep\/value eq '([^']*)'/.exec(call.query.$filter ?? "")?.[1];
				return found.length && key ? { provider_ref: `sent:${key}`, amount_cents: 0 } : null;
			}
			return null;
		},
		// The effects feed (G-71): the shared mailbox's Sent Items sent in [since, until), page by page through each
		// @odata.nextLink until a page has none, whatever a page holds. A message that carries a reply's key is that
		// reply's effect, `sent:<key>`, as `read` names it after a lookup; one without a key, such as a message a person
		// sent from the mailbox, is named by its Graph id, so the trail cannot explain it.
		...(boxOf === undefined
			? {}
			: {
					effects: {
						window: (since: string, until: string, connector: ConnectorId): Call => ({
							operation: "sent.window",
							params: { mailbox: mailboxOf(boxOf, connector) },
							query: { $filter: `sentDateTime ge ${filterTime(since)} and sentDateTime lt ${filterTime(until)}`, $select: "id,sentDateTime", $expand: EXPAND_KEY },
							body: null,
							key: null,
						}),
						read(call: Call, answer: unknown): { effects: FeedEffect[]; next: Call | null } {
							const a = answer as { value?: unknown; "@odata.nextLink"?: unknown } | null;
							if (!Array.isArray(a?.value)) throw new Error(`${PROVIDER}: ${call.operation} did not answer with a list`);
							const effects = (a.value as { id?: unknown; sentDateTime?: unknown; singleValueExtendedProperties?: unknown }[]).map((m): FeedEffect => {
								const key = Array.isArray(m?.singleValueExtendedProperties)
									? (m.singleValueExtendedProperties as { id?: unknown; value?: unknown }[]).find((p) => typeof p?.id === "string" && p.id.toLowerCase() === KEY_PROPERTY.toLowerCase())?.value
									: undefined;
								return { kind: "sent", ref: typeof key === "string" && key ? `sent:${key}` : `message:${String(m?.id)}`, at: String(m?.sentDateTime ?? ""), amount_cents: null };
							});
							const link = a["@odata.nextLink"];
							return { effects, next: typeof link === "string" ? callFromLink(parsed.value, "sent.window", call.params, link) : null };
						},
					},
				}),
		// A reply that ends without its effect can leave its draft in the shared mailbox's Drafts folder: refused for its
		// recipients, or stopped after a lost answer. Only drafts that carry this reply's key are listed, and each is
		// deleted only when the answer shows the key on it, so a person's draft is never touched even if Graph's filter
		// let one through. The draft update stamps the key, so before it lands the draft is found only by the id
		// createReply answered, which the executor records and deletes it by. A draft whose createReply answer was lost
		// carries neither: it stays, unsent, and the final receipt counts it, so control opens a task for a person.
		discard: {
			made: {
				operation: "message.createReply",
				id: (answer) => {
					const id = (answer as { id?: unknown })?.id;
					return typeof id === "string" && id ? id : null;
				},
				remove: (id, action) => ({ operation: "draft.delete", params: { mailbox: reply(action).thread.mailbox, message: id }, query: {}, body: null, key: null }),
			},
			list: (key, action) => ({ operation: "drafts.lookup", params: { mailbox: reply(action).thread.mailbox }, query: { $filter: lookupFilter(key), $expand: EXPAND_KEY }, body: null, key: null }),
			remove: (answer, action, key) => {
				const { mailbox } = reply(action).thread;
				return ((answer as { value?: { id?: unknown; singleValueExtendedProperties?: unknown }[] })?.value ?? []).flatMap((m) => (typeof m?.id === "string" && m.id && carries(m, key) ? [{ operation: "draft.delete", params: { mailbox, message: m.id }, query: {}, body: null, key: null }] : []));
			},
		},
	};
}
