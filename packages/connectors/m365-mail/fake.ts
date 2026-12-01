// A fake Microsoft Graph for one tenant. Each credential is one app, scoped to the mailboxes its RBAC assignment
// names, so a call to any other mailbox gets 403 as Exchange RBAC for Applications answers it. Delta rounds page two
// messages at a time. It can lose a reply's answer after the reply landed, and hand out a hostile link.
import type { Request, Transport } from "../../executor/connector.ts";
import { NoResponse, urlOf } from "../../executor/connector.ts";
import { KEY_PROPERTY } from "./mail.ts";

export const GRAPH = "graph.microsoft.com";

export class GraphError extends Error {
	readonly status: number;
	constructor(status: number, code: string) {
		super(`${status} ${code}`);
		this.status = status;
	}
}

export type FakeMessage = { id: string; internetMessageId: string; from: string; replyTo?: string; subject: string; body: string; receivedDateTime: string };
export type Sent = { mailbox: string; inReplyTo: string; to: string[]; content: string; key: string | null };

export class FakeGraph implements Transport {
	readonly calls: Request[] = [];
	readonly sent: Sent[] = [];
	readonly subscriptions = new Map<string, { resource: string; expirationDateTime: string; clientState: string }>();
	private readonly inbox = new Map<string, FakeMessage[]>();
	// The next reply lands and its answer is lost.
	loseNextReplyAnswer = false;
	// The next delta page carries this nextLink in place of its own.
	hostileLink: string | null = null;

	private readonly scopes: ReadonlyMap<string, readonly string[]>;
	constructor(scopes: ReadonlyMap<string, readonly string[]>) {
		this.scopes = scopes;
	}

	deliver(mailbox: string, m: FakeMessage): void {
		this.inbox.set(mailbox, [...(this.inbox.get(mailbox) ?? []), m]);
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
		if (r.method === "POST" && (m = /^\/v1\.0\/users\/([^/]+)\/messages\/([^/]+)\/reply$/.exec(path))) return this.reply(m[1] as string, m[2] as string, r.body);
		if (r.method === "GET" && (m = /^\/v1\.0\/users\/([^/]+)\/mailFolders\/sentitems\/messages$/.exec(path))) {
			const key = /ep\/value eq '([^']*)'/.exec(r.query.$filter ?? "")?.[1];
			return { value: this.sent.filter((s) => s.mailbox === m?.[1] && s.key !== null && s.key === key).map((s) => ({ id: `sent-${s.key}` })) };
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
			receivedDateTime: x.receivedDateTime,
		}));
		if (this.hostileLink) {
			const link = this.hostileLink;
			this.hostileLink = null;
			return { value, "@odata.nextLink": link };
		}
		const end = from + page.length;
		return end < all.length ? { value, "@odata.nextLink": `${base}?$skiptoken=${end}` } : { value, "@odata.deltaLink": `${base}?$deltatoken=${end}` };
	}

	private reply(mailbox: string, message: string, body: unknown): unknown {
		const msg = (body as { message?: { toRecipients?: { emailAddress: { address: string } }[]; body?: { content?: string }; singleValueExtendedProperties?: { id: string; value: string }[] } })?.message;
		const original = (this.inbox.get(mailbox) ?? []).find((x) => x.id === message);
		if (!original) throw new GraphError(404, "ErrorItemNotFound");
		// Graph replies to Reply-To when no recipient is set (message: reply, read 1 December 2026).
		const to = msg?.toRecipients?.map((t) => t.emailAddress.address) ?? [original.replyTo ?? original.from];
		const key = msg?.singleValueExtendedProperties?.find((p) => p.id === KEY_PROPERTY)?.value ?? null;
		this.sent.push({ mailbox, inReplyTo: message, to, content: msg?.body?.content ?? "", key });
		if (this.loseNextReplyAnswer) {
			this.loseNextReplyAnswer = false;
			throw new NoResponse("the reply landed and its answer was lost");
		}
		return { status: 202 };
	}
}
