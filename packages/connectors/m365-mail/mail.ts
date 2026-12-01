// The Microsoft 365 mail connector (build plan PR-11, docs/spec/08-connectors.md#microsoft-365-mail). One instance per
// business, with the business's own Entra app, which Exchange RBAC for Applications scopes to its shared mailbox.
//
//   inbound   a change notification only wakes the sync. Delta queries are the record, from a cursor per mailbox and
//             folder, so a missed or forged notification loses nothing and adds nothing (inbound.ts).
//   outbound  a mail.send that replies to an inbound thread. The adapter checks the data-flow table and renders the
//             footer before it builds the call, so a refused reply never reaches Graph (G-50).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Action, ActionOf } from "../../core/authority/action.ts";
import type { DataClass } from "../../core/authority/kinds.ts";
import { type Manifest, parseManifest } from "../../core/connector/manifest.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Adapter, type Call, Disallowed, type Effect } from "../../executor/connector.ts";

export const PROVIDER = "m365-mail";
export const MANIFEST: Record<string, unknown> = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));

export const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

// An inbound message as the connector records it. Untrusted evidence: it can open a task or a case, never change a
// registry. `reply_to` is kept apart from `from`, because a reply goes to the sender and never to a Reply-To header an
// outsider set.
export type InboundMessage = {
	graph_id: string;
	internet_message_id: string;
	mailbox: string;
	folder: string;
	from: string;
	reply_to: readonly string[];
	subject: string;
	body: string;
	body_sha256: string;
	received_at: Instant;
	label: "untrusted";
};

// Delta state for one mailbox folder: the $deltatoken that closed the last complete round, or null before the first.
export type Cursor = { mailbox: string; folder: string; deltatoken: string | null };

// The footer every outbound message carries: the AI disclosure first, then the O-11 postal address and an unsubscribe
// link (G-50).
export type Footer = { disclosure: string; postal_address: string; unsubscribe_url: string };

export const render = (body: string, f: Footer): string => `${f.disclosure}\n\n${body}\n\n--\n${f.postal_address}\nUnsubscribe: ${f.unsubscribe_url}\n`;

// The parts of the footer a rendered body lacks. The disclosure must come first.
export function missingParts(rendered: string, f: Footer): string[] {
	const out: string[] = [];
	if (!f.disclosure.trim() || !rendered.startsWith(f.disclosure)) out.push("disclosure");
	if (!f.postal_address.trim() || !rendered.includes(f.postal_address)) out.push("postal_address");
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
const ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i;

export function dataFlowProblem(a: ActionOf<"mail.send">): string | null {
	const to = "lead" in a.to ? "lead" : "customer";
	if (a.recipients.length !== 1) return `a reply goes to exactly one recipient, not ${a.recipients.length}`;
	if (!ADDRESS.test(a.recipients[0] ?? "")) return "the recipient is not one mail address";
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

export type Config = {
	// The approved body by its hash. The digest covers the hash, so a different body is refused.
	body: (sha256: string) => string | null;
	// The business's footer for one recipient, or null when the business has none on file.
	footer: (a: ActionOf<"mail.send">) => Footer | null;
	// Tests and the development executor override manifest fields such as `environment`.
	manifest?: Record<string, unknown>;
};

export function m365Mail(cfg: Config): Adapter & { readonly parsed: Manifest } {
	const raw = { ...MANIFEST, ...cfg.manifest };
	const parsed = parseManifest(raw);
	if (!parsed.ok) throw new Error(`m365-mail manifest: ${parsed.errors.join("; ")}`);

	function reply(a: Action): ActionOf<"mail.send"> & { thread: NonNullable<ActionOf<"mail.send">["thread"]> } {
		if (a.kind !== "mail.send" || !a.thread) throw new Disallowed(`${PROVIDER}: only a reply to an inbound thread goes through this connector`);
		return a as ActionOf<"mail.send"> & { thread: NonNullable<ActionOf<"mail.send">["thread"]> };
	}

	return {
		manifest: raw,
		parsed: parsed.value,
		write(action, key): Call {
			const a = reply(action);
			lookupFilter(key);
			const flow = dataFlowProblem(a);
			if (flow) throw new Disallowed(`${PROVIDER}: ${flow}`);
			const body = cfg.body(a.body_sha256);
			if (body === null || sha256(body) !== a.body_sha256) throw new Disallowed(`${PROVIDER}: no body with the approved hash`);
			const f = cfg.footer(a);
			if (!f) throw new Disallowed(`${PROVIDER}: the business has no footer on file`);
			const content = render(body, f);
			const missing = missingParts(content, f);
			if (missing.length) throw new Disallowed(`${PROVIDER}: the body lacks ${missing.join(", ")}`);
			return {
				operation: "message.reply",
				params: { mailbox: a.thread.mailbox, message: a.thread.message },
				query: {},
				// toRecipients is set, so Graph sends to the resolved recipient and not to a Reply-To the sender chose.
				body: {
					message: {
						toRecipients: a.recipients.map((address) => ({ emailAddress: { address } })),
						body: { contentType: "text", content },
						singleValueExtendedProperties: [{ id: KEY_PROPERTY, value: key }],
					},
				},
				key,
			};
		},
		lookup(key, action): Call {
			const a = reply(action);
			return { operation: "sent.lookup", params: { mailbox: a.thread.mailbox }, query: { $filter: lookupFilter(key) }, body: null, key: null };
		},
		read(call, answer): Effect | null {
			if (call.operation === "message.reply") return (answer as { status?: number })?.status === 202 && call.key ? { provider_ref: `sent:${call.key}`, amount_cents: 0 } : null;
			if (call.operation === "sent.lookup") {
				const found = (answer as { value?: unknown[] })?.value ?? [];
				const key = /ep\/value eq '([^']*)'/.exec(call.query.$filter ?? "")?.[1];
				return found.length && key ? { provider_ref: `sent:${key}`, amount_cents: 0 } : null;
			}
			return null;
		},
	};
}
