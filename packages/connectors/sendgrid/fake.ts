// A fake SendGrid account, answering as the documents sendgrid.ts names say: a send answers 202 and is delivered, or in
// sandbox mode answers 200 and is neither delivered nor listed in Email Activity; a send without a sender, a subject or
// content answers 400; GET /v3/messages lists the delivered messages whose unique_args match the query. It can lose an
// answer after the send landed, refuse the next send with a status, and hold activity back for a number of lookups.
import { NoResponse, type Request, type Transport } from "../../executor/connector.ts";
import { KEY_ARG } from "./sendgrid.ts";
import { SendGridError, sandboxOf } from "./transport.ts";

export type Delivered = { to: string[]; from: string; subject: string; content: string; headers: Record<string, string>; key: string | null; settings: unknown };

export class FakeSendGrid implements Transport {
	readonly received: Request[] = [];
	readonly delivered: Delivered[] = [];
	readonly validated: Delivered[] = [];
	// Answers to lose after their send lands, the status to refuse the next send with, and lookups that see no activity.
	lose = 0;
	refuse: number | null = null;
	hidden = 0;

	readonly credential: string;
	constructor(credential: string) {
		this.credential = credential;
	}

	async send(r: Request): Promise<unknown> {
		this.received.push(r);
		if (r.credential !== this.credential) throw new SendGridError(401, [{ message: "authorization required" }]);
		if (r.method === "POST" && r.path === "/v3/mail/send") {
			const b = (r.body ?? {}) as Record<string, any>;
			const p = Array.isArray(b.personalizations) ? b.personalizations : [];
			const to = p.flatMap((x: { to?: { email?: unknown }[] }) => (x.to ?? []).map((t) => String(t.email)));
			if (!to.length || typeof b.from?.email !== "string" || !b.subject || !Array.isArray(b.content) || !b.content.length) throw new SendGridError(400, [{ message: "bad request" }]);
			if (this.refuse !== null) {
				const status = this.refuse;
				this.refuse = null;
				throw new SendGridError(status, [{ message: "refused" }]);
			}
			const sandbox = sandboxOf(r.body);
			const m: Delivered = { to, from: b.from.email, subject: b.subject, content: String(b.content[0]?.value ?? ""), headers: b.headers ?? {}, key: p[0]?.custom_args?.[KEY_ARG] ?? null, settings: b.mail_settings };
			(sandbox ? this.validated : this.delivered).push(m);
			if (this.lose > 0) {
				this.lose--;
				throw new NoResponse("the answer was lost after the send landed");
			}
			return { status: sandbox ? 200 : 202 };
		}
		if (r.method === "GET" && r.path === "/v3/messages") {
			const key = /^unique_args\['(\w+)'\]="([^"]*)"$/.exec(r.query.query ?? "");
			if (!key) throw new SendGridError(400, [{ message: "invalid syntax" }]);
			if (this.hidden > 0) {
				this.hidden--;
				return { status: 200, messages: [] };
			}
			const found = key[1] === KEY_ARG ? this.delivered.filter((m) => m.key === key[2]) : [];
			return { status: 200, messages: found.slice(0, Number(r.query.limit ?? 10)).map((m, i) => ({ msg_id: `msg-${i}`, to_email: m.to[0], status: "delivered" })) };
		}
		throw new SendGridError(404, [{ message: "not found" }]);
	}
}
