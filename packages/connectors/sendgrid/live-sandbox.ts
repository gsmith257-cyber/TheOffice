// The runbook's sandbox check (README.md, "Operator steps", step 5). The operator runs it with the business's SendGrid
// key; builders run it against the fake in live-sandbox.unit.test.ts.
//
//   SENDGRID_API_KEY=<the business's key> node packages/connectors/sendgrid/live-sandbox.ts --from <sender> --to <a test address>
//
// It builds a new message and a confirmation link with the adapter's own write, runs the adapter's check on each request
// as the executor does, and sends both with mail_settings.sandbox_mode on, through a transport whose switch refuses any
// send outside sandbox mode. SendGrid validates each and delivers nothing. It prints one JSON report, which build plan
// PR-11a's Live item asks for: each request as it left, without the credential, and SendGrid's answer to it, a refusal
// included. Exit 0 when SendGrid validated both with 200; 1 when it refused one or the run failed, which the report's
// `error` names; 2 on a refused run.
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import type { Addressed } from "../../core/authority/action.ts";
import type { BusinessId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Request, requestFor, type Transport } from "../../executor/connector.ts";
import { ADDRESS, sha256 } from "../m365-mail/mail.ts";
import { confirmationBody } from "./contact.ts";
import { sendgrid } from "./sendgrid.ts";
import { SendGridError, sendgridTransport } from "./transport.ts";

export type Sent = { operation: string; request: Omit<Request, "credential">; answer: unknown };
export type Report = { sent: Sent[]; error: string | null; code: 0 | 1 };

export async function liveSandbox(transport: Transport, o: { from: string; to: string; credential: string; now: number }): Promise<Report> {
	const message = `TheOffice sandbox check\n\nA sandbox-mode test of ${new Date(o.now).toISOString()}. SendGrid delivers nothing.`;
	const confirmation = confirmationBody(`new-${o.to}`, randomBytes(16).toString("base64url"));
	const adapter = sendgrid({
		body: (h) => [message, confirmation].find((b) => sha256(b) === h) ?? null,
		footer: () => ({ disclosure: "This is a test message of an AI agent's mail connector.", postal_address: "Test only, no postal address" }),
		sender: () => ({ email: o.from, name: "TheOffice sandbox check" }),
		// Throwaway keys, so neither link unsubscribes or confirms anyone.
		unsubscribe: { base: "https://example.com/unsubscribe", key: randomBytes(32) },
		confirm: "https://example.com/confirm",
		// Development sends only in sandbox mode, as a development executor does.
		manifest: { environment: "development" },
	});
	const sent: Report["sent"] = [];
	try {
		for (const body of [message, confirmation]) {
			// The test plays the executor's part: it hands the adapter the address with the hash an approval would bind (L47).
			const action: Addressed = {
				kind: "mail.send",
				entity: "ent_live_test" as LegalEntityId,
				business: "biz_live_test" as BusinessId,
				expires_at: new Date(o.now + 3_600_000).toISOString() as Instant,
				to: { customer: "cus_live_test" },
				body_sha256: sha256(body),
				data: ["public"],
				recipient_sha256: sha256(o.to),
				in_pattern: true,
				thread: null,
				contact: null,
				address: o.to,
			};
			const call = await adapter.write(action, randomBytes(12).toString("base64url"));
			const req = requestFor(adapter.parsed, call, o.credential);
			adapter.check?.(req, action);
			const { credential: _, ...request } = req;
			let answer: { status?: unknown } | null;
			try {
				answer = (await transport.send(req)) as { status?: unknown } | null;
			} catch (e) {
				if (e instanceof SendGridError) sent.push({ operation: call.operation, request, answer: { status: e.status, errors: e.errors } });
				throw e;
			}
			sent.push({ operation: call.operation, request, answer });
			if (adapter.read(call, answer) === "unknown") throw new Error(`SendGrid answered ${String(answer?.status)}, not a sandbox validation`);
		}
		return { sent, error: null, code: 0 };
	} catch (e) {
		if (!(e instanceof Error)) throw e;
		return { sent, error: e.message, code: 1 };
	}
}

async function main(): Promise<number> {
	const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" } } });
	const credential = process.env.SENDGRID_API_KEY;
	if (!values.from || !values.to || !ADDRESS.test(values.from) || !ADDRESS.test(values.to) || !credential) {
		console.error("usage: SENDGRID_API_KEY=... live-sandbox.ts --from <sender on the authenticated domain> --to <test address>");
		return 2;
	}
	const report = await liveSandbox(sendgridTransport({ environment: "development" }), { from: values.from, to: values.to, credential, now: Date.now() });
	console.log(JSON.stringify({ ran_at: new Date().toISOString(), from: values.from, to: values.to, ...report }, null, 2));
	return report.code;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
