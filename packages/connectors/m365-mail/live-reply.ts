// The runbook's live reply test (docs/runbooks/m365-bootstrap.md, step 4). The operator runs it in the real tenant;
// builders run it against the fake Graph in live-reply.unit.test.ts.
//
//   M365_TOKEN_APP=<business A's app token> node packages/connectors/m365-mail/live-reply.ts \
//     --mailbox <A> --message <Graph id of the test mail> --to <its sender> --key <a fresh key>
//
// It sends one reply to the test mail with the adapter's own calls (createReply, the draft update, send), then looks
// the reply up in Sent Items by its key every 15 seconds until it lands. Right after the draft update it lists the
// drafts by the key and fails unless Graph kept the key the update stamped on exactly that draft, which is what lets the
// executor find and delete a draft it did not send. A run that ends before the send deletes every draft that carries
// its key, as the executor's discard does, and its own draft by id. It prints one JSON report: each call, the
// recipients of the Sent Items copy as Graph reports them, and the seconds from the send to the lookup that found it.
// Exit 0 when the copy was found and went to --to alone; 1 when it went to anyone else, never landed within the
// manifest's landing bound, or a call failed or was refused, which the report's `error` names; 2 on a refused run.
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import type { Addressed } from "../../core/authority/action.ts";
import type { BusinessId, ConnectorId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Call, NoResponse, type Request, requestFor, urlOf } from "../../executor/connector.ts";
import { addresses, m365Mail, sha256 } from "./mail.ts";

export type Report = { calls: string[]; found_after_seconds: number | null; sent_to: string[]; sent_cc: string[]; sent_bcc: string[]; error: string | null; code: 0 | 1 };

const LOOKUP_EVERY_MS = 15_000;

export async function liveReply(send: (r: Request) => Promise<unknown>, o: { mailbox: string; message: string; to: string; key: string; token: string }, clock: { now(): number; sleep(ms: number): Promise<void> }): Promise<Report> {
	const body = `TheOffice live reply test, ${new Date(clock.now()).toISOString()}. No action is needed.`;
	const adapter = m365Mail({
		body: () => body,
		footer: () => ({ disclosure: "This is a test reply sent by an AI agent's mail connector.", postal_address: "Test only, no postal address" }),
		// A throwaway key, so the test reply's link unsubscribes nobody.
		unsubscribe: { base: "https://example.com/unsubscribe", key: randomBytes(32) },
	});
	// The test plays the executor's part: it hands the adapter the address with the hash an approval would bind (L47).
	const action: Addressed = {
		kind: "mail.send",
		entity: "ent_live_test" as LegalEntityId,
		business: "biz_live_test" as BusinessId,
		expires_at: new Date(clock.now() + 3_600_000).toISOString() as Instant,
		to: { lead: o.message },
		body_sha256: sha256(body),
		data: ["public"],
		recipient_sha256: sha256(o.to),
		in_pattern: true,
		thread: { connector: "con_live_test" as ConnectorId, mailbox: o.mailbox, message: o.message },
		contact: null,
		address: o.to,
	};
	const calls: string[] = [];
	const report = (r: Partial<Report> & Pick<Report, "code">): Report => ({ calls, found_after_seconds: null, sent_to: [], sent_cc: [], sent_bcc: [], error: null, ...r });
	const run = async (c: Call) => {
		calls.push(c.operation);
		return send(requestFor(adapter.parsed, c, o.token));
	};
	// Deletes every draft that carries the key, and this run's own createReply draft by the id Graph answered with when
	// Graph dropped the key, so no test draft stays addressed to the Reply-To. A failed cleanup is added to the error the
	// report names.
	let draft: string | null = null;
	const discard = async (e: unknown) => {
		try {
			const keyed = adapter.discard!.remove(await run(adapter.discard!.list(o.key, action)), action, o.key);
			const byId: Call[] = draft && !keyed.some((c) => c.params.message === draft) ? [{ operation: "draft.delete", params: { mailbox: o.mailbox, message: draft }, query: {}, body: null, key: null }] : [];
			for (const c of [...keyed, ...byId]) await run(c);
		} catch (d) {
			if (e instanceof Error) e.message += `; and the draft cleanup failed: ${d instanceof Error ? d.message : String(d)}`;
		}
	};
	try {
		let call = await adapter.write(action, o.key);
		try {
			for (;;) {
				const answer = await run(call);
				if (call.operation === "message.createReply") {
					const id = (answer as { id?: unknown })?.id;
					if (typeof id === "string") draft = id;
				}
				if (call.operation === "draft.update") {
					const drafts = ((await run(adapter.discard!.list(o.key, action))) as { value?: { id?: unknown }[] })?.value ?? [];
					if (drafts.length !== 1 || drafts[0]?.id !== draft) throw new Error(`Graph kept the key on ${drafts.length} drafts, not on the reply draft alone`);
				}
				const next = (await adapter.next?.(call, answer, action)) ?? null;
				if (!next) break;
				call = next;
			}
		} catch (e) {
			if (call.operation !== "draft.send") await discard(e);
			throw e;
		}
		const sentAt = clock.now();
		const bound = adapter.parsed.retry.max_landing_seconds * 1000;
		for (;;) {
			const look = adapter.lookup(o.key, action);
			let found: unknown[] = [];
			try {
				found = ((await run(look)) as { value?: unknown[] })?.value ?? [];
			} catch (e) {
				if (!(e instanceof NoResponse)) throw e;
			}
			const copy = found[0] as { toRecipients?: unknown; ccRecipients?: unknown; bccRecipients?: unknown } | undefined;
			if (copy) {
				const [to, cc, bcc] = [addresses(copy.toRecipients), addresses(copy.ccRecipients), addresses(copy.bccRecipients)];
				const only = found.length === 1 && to.length === 1 && to[0] === o.to.toLowerCase() && cc.length === 0 && bcc.length === 0;
				return report({ found_after_seconds: Math.round((clock.now() - sentAt) / 1000), sent_to: to, sent_cc: cc, sent_bcc: bcc, code: only ? 0 : 1 });
			}
			if (clock.now() - sentAt >= bound) return report({ code: 1 });
			await clock.sleep(LOOKUP_EVERY_MS);
		}
	} catch (e) {
		// A refused draft, an HTTP error or a lost answer before the send: the report says which, and the run fails.
		if (!(e instanceof Error)) throw e;
		return report({ error: e.message, code: 1 });
	}
}

// The run's transport: one fetch per request and no retry, as the executor's Transport requires.
export const fetchSend =
	(token: string, fetchFn: typeof fetch = fetch) =>
	async (r: Request): Promise<unknown> => {
		const res = await fetchFn(urlOf(r), { method: r.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(r.body === null ? {} : { body: JSON.stringify(r.body) }) });
		const text = await res.text();
		if (!res.ok) throw new Error(`${r.method} ${r.path}: HTTP ${res.status} ${text.slice(0, 200)}`);
		return text ? JSON.parse(text) : undefined;
	};

async function main(): Promise<number> {
	const { values } = parseArgs({ options: { mailbox: { type: "string" }, message: { type: "string" }, to: { type: "string" }, key: { type: "string" } } });
	const token = process.env.M365_TOKEN_APP;
	if (!values.mailbox || !values.message || !values.to || !values.key || !/^[A-Za-z0-9_-]{1,128}$/.test(values.key) || !token) {
		console.error("usage: M365_TOKEN_APP=... live-reply.ts --mailbox <A> --message <graph id> --to <sender> --key <letters, digits, _ or ->");
		return 2;
	}
	const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
	const report = await liveReply(fetchSend(token), { mailbox: values.mailbox, message: values.message, to: values.to, key: values.key, token }, clock);
	console.log(JSON.stringify({ ran_at: new Date().toISOString(), mailbox: values.mailbox, key: values.key, ...report }, null, 2));
	return report.code;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
