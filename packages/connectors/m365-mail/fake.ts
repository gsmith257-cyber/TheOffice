// A fake Microsoft Graph for one tenant. Each credential is one app, scoped to the mailboxes its RBAC assignment
// names, so a call to any other mailbox gets 403 as Exchange RBAC for Applications answers it. Delta rounds page two
// messages at a time. It can lose an answer after the call landed, and hand out a hostile link.
//
// Replies follow Microsoft Learn, read on 4 December 2026:
//   - message: reply and message: createReply address the reply to the original's replyTo when it has one, else to its
//     from; a toRecipients in the call's `message` adds recipients (https://learn.microsoft.com/graph/api/message-reply,
//     https://learn.microsoft.com/graph/api/message-createreply). reply answers 202 with no body; createReply answers
//     201 with the draft. createReply's `message` sets the draft's singleValueExtendedProperties, which an extended
//     property can be created with in a new message
//     (https://learn.microsoft.com/graph/api/singlevaluelegacyextendedproperty-post-singlevalueextendedproperties).
//   - Update message: toRecipients, ccRecipients, bccRecipients, body and singleValueExtendedProperties are updatable
//     only while isDraft is true. It answers 200 with the message, without its extended properties
//     (https://learn.microsoft.com/graph/api/message-update).
//   - message: send sends a draft, saves it in Sent Items, and answers 202 with no body
//     (https://learn.microsoft.com/graph/api/message-send).
//   - a $filter on singleValueExtendedProperties finds a message by an extended property's value
//     (https://learn.microsoft.com/graph/api/singlevaluelegacyextendedproperty-get).
import type { Request, Transport } from "../../executor/connector.ts";
import { NoResponse, urlOf } from "../../executor/connector.ts";

export const GRAPH = "graph.microsoft.com";

// An error answer as Graph sends it: the HTTP status, the body's `error.code`, and its `error.innererror`, which can
// nest more specific codes (https://learn.microsoft.com/graph/errors#code-property).
export class GraphError extends Error {
	readonly status: number;
	readonly code: string;
	readonly innererror: unknown;
	constructor(status: number, code: string, innererror?: unknown) {
		super(`${status} ${code}`);
		this.status = status;
		this.code = code;
		this.innererror = innererror;
	}
}

export type FakeMessage = { id: string; internetMessageId: string; from: string; replyTo?: string; subject: string; body: string; receivedDateTime?: string };
// A message the tenant sent: every address it reached, and its extended properties.
export type Sent = { mailbox: string; id: string; inReplyTo: string; to: string[]; cc: string[]; bcc: string[]; content: string; props: Record<string, string> };
type Draft = { mailbox: string; id: string; inReplyTo: string; to: string[]; cc: string[]; bcc: string[]; content: string; props: Record<string, string> };
type Recipients = { emailAddress: { address: string } }[];

const list = (rs: unknown): string[] => (Array.isArray(rs) ? rs.map((r) => String((r as { emailAddress?: { address?: unknown } })?.emailAddress?.address)) : []);
const recipients = (as: readonly string[]): Recipients => as.map((address) => ({ emailAddress: { address } }));

export class FakeGraph implements Transport {
	readonly calls: Request[] = [];
	readonly sent: Sent[] = [];
	readonly drafts = new Map<string, Draft>();
	readonly subscriptions = new Map<string, { resource: string; expirationDateTime: string; clientState: string }>();
	private readonly inbox = new Map<string, FakeMessage[]>();
	// The next call of this operation lands and its answer is lost.
	loseAnswerOf: "createReply" | "update" | "send" | "reply" | null = null;
	// The next delta page carries this nextLink in place of its own.
	hostileLink: string | null = null;
	// The next delta page carries this deltaLink in place of its own.
	hostileDeltaLink: string | null = null;
	// The next update answers as if Graph had kept this extra Cc recipient.
	keepCc: string | null = null;
	// The next draft createReply makes already holds this Cc and Bcc recipient. Learn does not say a reply draft's Cc
	// and Bcc start empty, so the adapter must not rely on it.
	draftCopy: string | null = null;
	// The next createReply drops the extended properties its `message` names, as a tenant that ignored them would.
	dropCreateProps = false;
	// The next sent message reaches Sent Items only after this many lookups have missed it. Learn gives no time for a
	// sent message to land there.
	landAfterLookups = 0;
	// The next delta call that carries a $deltatoken or $skiptoken answers this error, as Graph answers a token it no
	// longer holds.
	tokenGone: Error | null = null;
	private readonly landing = new Map<Sent, number>();

	private readonly scopes: ReadonlyMap<string, readonly string[]>;
	constructor(scopes: ReadonlyMap<string, readonly string[]>) {
		this.scopes = scopes;
	}

	deliver(mailbox: string, m: FakeMessage): void {
		this.inbox.set(mailbox, [...(this.inbox.get(mailbox) ?? []), m]);
	}

	private lose(op: NonNullable<FakeGraph["loseAnswerOf"]>): void {
		if (this.loseAnswerOf !== op) return;
		this.loseAnswerOf = null;
		throw new NoResponse(`the ${op} landed and its answer was lost`);
	}

	async send(r: Request): Promise<unknown> {
		this.calls.push(r);
		const url = new URL(urlOf(r));
		const path = decodeURIComponent(url.pathname);
		const allowed = this.scopes.get(r.credential);
		if (!allowed) throw new GraphError(401, "InvalidAuthenticationToken");
		const box = /^\/v1\.0\/users\/([^/]+)\//.exec(path)?.[1];
		if (box !== undefined && !allowed.includes(box)) throw new GraphError(403, "ErrorAccessDenied");

		let m: RegExpExecArray | null;
		if (r.method === "GET" && (m = /^\/v1\.0\/users\/([^/]+)\/mailFolders\/([^/]+)\/messages\/delta$/.exec(path))) return this.delta(m[1] as string, m[2] as string, r.query);
		if (r.method === "POST" && (m = /^\/v1\.0\/users\/([^/]+)\/messages\/([^/]+)\/(reply|createReply)$/.exec(path))) return this.reply(m[1] as string, m[2] as string, m[3] as "reply" | "createReply", r.body);
		if (r.method === "PATCH" && (m = /^\/v1\.0\/users\/([^/]+)\/messages\/([^/]+)$/.exec(path))) return this.update(m[1] as string, m[2] as string, r.body);
		if (r.method === "POST" && (m = /^\/v1\.0\/users\/([^/]+)\/messages\/([^/]+)\/send$/.exec(path))) return this.sendDraft(m[1] as string, m[2] as string);
		if (r.method === "GET" && (m = /^\/v1\.0\/users\/([^/]+)\/mailFolders\/(sentitems|drafts)\/messages$/.exec(path))) {
			const f = /^singleValueExtendedProperties\/Any\(ep: ep\/id eq '([^']*)' and ep\/value eq '([^']*)'\)$/.exec(r.query.$filter ?? "");
			if (!f) throw new GraphError(400, "BadRequest");
			const has = (s: Sent) => s.mailbox === m?.[1] && s.props[f[1] as string] === f[2];
			// $expand=singleValueExtendedProperties($filter=id eq '<id>') returns that property with each message.
			const expand = /^singleValueExtendedProperties\(\$filter=id eq '([^']*)'\)$/.exec(r.query.$expand ?? "")?.[1];
			const withProps = (d: Draft) => ({ ...(this.message(d, true) as object), ...(expand && Object.hasOwn(d.props, expand) ? { singleValueExtendedProperties: [{ id: expand, value: d.props[expand] }] } : {}) });
			if (m[2] === "drafts") return { value: [...this.drafts.values()].filter(has).map(withProps) };
			return { value: this.sent.filter((s) => has(s) && this.landed(s)).map((s) => this.message(s, false)) };
		}
		if (r.method === "DELETE" && (m = /^\/v1\.0\/users\/([^/]+)\/mailFolders\/drafts\/messages\/([^/]+)$/.exec(path))) {
			const d = this.drafts.get(m[2] as string);
			if (!d || d.mailbox !== m[1]) throw new GraphError(404, "ErrorItemNotFound");
			this.drafts.delete(d.id);
			return undefined;
		}
		if (r.method === "POST" && path === "/v1.0/subscriptions") {
			const b = r.body as { resource: string; expirationDateTime: string; clientState: string };
			const target = /^users\/([^/]+)\//.exec(b.resource)?.[1];
			if (!target || !allowed.includes(target)) throw new GraphError(403, "ExtensionError");
			const id = `sub-${this.subscriptions.size + 1}`;
			this.subscriptions.set(id, { resource: b.resource, expirationDateTime: b.expirationDateTime, clientState: b.clientState });
			return { id, expirationDateTime: b.expirationDateTime };
		}
		if (r.method === "PATCH" && (m = /^\/v1\.0\/subscriptions\/([^/]+)$/.exec(path))) {
			const s = this.subscriptions.get(m[1] as string);
			if (!s) throw new GraphError(404, "ResourceNotFound");
			s.expirationDateTime = String((r.body as { expirationDateTime: string }).expirationDateTime);
			return { id: m[1], expirationDateTime: s.expirationDateTime };
		}
		throw new GraphError(400, `no route for ${r.method} ${path}`);
	}

	// $skiptoken and $deltatoken are both an offset into the folder, in this fake only.
	private delta(mailbox: string, folder: string, q: Readonly<Record<string, string>>): unknown {
		if (this.tokenGone && (q.$deltatoken !== undefined || q.$skiptoken !== undefined)) {
			const e = this.tokenGone;
			this.tokenGone = null;
			throw e;
		}
		const all = folder === "inbox" ? (this.inbox.get(mailbox) ?? []) : [];
		const from = Number(q.$skiptoken ?? q.$deltatoken ?? 0);
		const page = all.slice(from, from + 2);
		const base = `https://${GRAPH}/v1.0/users/${encodeURIComponent(mailbox)}/mailFolders/${folder}/messages/delta`;
		const value = page.map((x) => ({
			id: x.id,
			internetMessageId: x.internetMessageId,
			from: { emailAddress: { address: x.from } },
			replyTo: x.replyTo ? [{ emailAddress: { address: x.replyTo } }] : [],
			subject: x.subject,
			body: { contentType: "text", content: x.body },
			...(x.receivedDateTime === undefined ? {} : { receivedDateTime: x.receivedDateTime }),
		}));
		if (this.hostileLink) {
			const link = this.hostileLink;
			this.hostileLink = null;
			return { value, "@odata.nextLink": link };
		}
		const end = from + page.length;
		if (end < all.length) return { value, "@odata.nextLink": `${base}?$skiptoken=${end}` };
		const done = this.hostileDeltaLink ?? `${base}?$deltatoken=${end}`;
		this.hostileDeltaLink = null;
		return { value, "@odata.deltaLink": done };
	}

	// reply sends at once; createReply makes a draft. Both address the original's Reply-To, else its sender, and add any
	// toRecipients the call names.
	private reply(mailbox: string, message: string, op: "reply" | "createReply", body: unknown): unknown {
		const b = (body ?? {}) as { comment?: unknown; message?: { toRecipients?: unknown; ccRecipients?: unknown; body?: { content?: unknown }; singleValueExtendedProperties?: { id: string; value: string }[] } };
		if (b.comment !== undefined && b.message?.body !== undefined) throw new GraphError(400, "BadRequest");
		const original = (this.inbox.get(mailbox) ?? []).find((x) => x.id === message);
		if (!original) throw new GraphError(404, "ErrorItemNotFound");
		const to = [...new Set([original.replyTo ?? original.from, ...list(b.message?.toRecipients)])];
		const content = typeof b.message?.body?.content === "string" ? b.message.body.content : `${String(b.comment ?? "")}\n\n> ${original.body}`;
		const id = `${op}-${this.drafts.size + this.sent.length + 1}`;
		const props = this.dropCreateProps ? {} : Object.fromEntries((b.message?.singleValueExtendedProperties ?? []).map((p) => [p.id, p.value]));
		this.dropCreateProps = false;
		const draft: Draft = { mailbox, id, inReplyTo: message, to, cc: list(b.message?.ccRecipients), bcc: [], content, props };
		if (op === "reply") {
			this.sent.push(draft);
			this.lose("reply");
			return undefined;
		}
		if (this.draftCopy) {
			draft.cc.push(this.draftCopy);
			draft.bcc.push(this.draftCopy);
			this.draftCopy = null;
		}
		this.drafts.set(id, draft);
		this.lose("createReply");
		return this.message(draft, true);
	}

	private update(mailbox: string, id: string, body: unknown): unknown {
		const d = this.drafts.get(id);
		if (!d || d.mailbox !== mailbox) throw new GraphError(404, "ErrorItemNotFound");
		const b = (body ?? {}) as { toRecipients?: unknown; ccRecipients?: unknown; bccRecipients?: unknown; body?: { content?: unknown }; singleValueExtendedProperties?: { id: string; value: string }[] };
		if (b.toRecipients !== undefined) d.to = list(b.toRecipients);
		if (b.ccRecipients !== undefined) d.cc = list(b.ccRecipients);
		if (b.bccRecipients !== undefined) d.bcc = list(b.bccRecipients);
		if (typeof b.body?.content === "string") d.content = b.body.content;
		for (const p of b.singleValueExtendedProperties ?? []) d.props[p.id] = p.value;
		if (this.keepCc) {
			d.cc.push(this.keepCc);
			this.keepCc = null;
		}
		this.lose("update");
		return this.message(d, true);
	}

	private sendDraft(mailbox: string, id: string): unknown {
		const d = this.drafts.get(id);
		if (!d || d.mailbox !== mailbox) throw new GraphError(404, "ErrorItemNotFound");
		this.drafts.delete(id);
		this.sent.push(d);
		if (this.landAfterLookups) this.landing.set(d, this.landAfterLookups);
		this.landAfterLookups = 0;
		this.lose("send");
		return undefined;
	}

	// Whether a sent message shows in Sent Items yet. Each lookup that misses it brings it one closer.
	private landed(s: Sent): boolean {
		const misses = this.landing.get(s) ?? 0;
		if (misses) this.landing.set(s, misses - 1);
		return misses === 0;
	}

	// A message as Graph answers with it, without its extended properties.
	private message(d: Draft, isDraft: boolean): unknown {
		return { id: d.id, isDraft, toRecipients: recipients(d.to), ccRecipients: recipients(d.cc), bccRecipients: recipients(d.bcc), replyTo: [], body: { contentType: "text", content: d.content } };
	}
}
