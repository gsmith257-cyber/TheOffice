// The SendGrid adapter, its pre-call check, its transport and the confirmation link, without a database.
//   node --test packages/connectors/sendgrid/sendgrid.unit.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Action } from "../../core/authority/action.ts";
import { liveProblems, parseManifest } from "../../core/connector/manifest.ts";
import { type BusinessId, type ConnectorId, type LegalEntityId, newId } from "../../core/ids.ts";
import { Disallowed, NoResponse, type Request, requestFor } from "../../executor/connector.ts";
import { sha256 } from "../m365-mail/mail.ts";
import { mac, unsubscribeLink, verifyToken } from "../m365-mail/unsubscribe.ts";
import { CONFIRM_MARKER, confirmationBody, confirmLink, verifyConfirm } from "./contact.ts";
import { FakeSendGrid } from "./fake.ts";
import { BYPASS, type Config, KEY_ARG, MANIFEST, parts, sendgrid } from "./sendgrid.ts";
import { SendGridError, sendgridTransport } from "./transport.ts";

const LINK_KEY = Buffer.from("fixture link key, never a real one");
const UNSUBSCRIBE = "https://mail.example.com/unsubscribe";
const CONFIRM = "https://mail.example.com/confirm";
const FOOTER = { disclosure: "This message was written by an AI agent of Fixture Shop.", postal_address: "Fixture Shop, 1 Example Way, Springfield" };
const SENDER = { email: "hello@shop.example.com", name: "Fixture Shop" };
const BODY = "Your order shipped\n\nIt arrives on Friday.";
const TO = "pat@customer.example.net";
const CREDENTIAL = "fixture-sendgrid-key";
const REF = "fixture-reference";
const business = newId("business") as BusinessId;
const DEV = { environment: "development", account: { ...(MANIFEST.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };

const adapter = (over: Partial<Config> = {}) => sendgrid({ body: (h) => [BODY, confirmationBody("new@customer.example.net", REF)].find((b) => sha256(b) === h) ?? null, footer: () => FOOTER, sender: () => SENDER, unsubscribe: { base: UNSUBSCRIBE, key: LINK_KEY }, confirm: CONFIRM, ...over });
const action = (over: Record<string, unknown> = {}): Action =>
	({ kind: "mail.send", entity: newId("legal_entity") as LegalEntityId, business, to: { customer: "cus_1" }, body_sha256: sha256(BODY), data: ["customer_personal"], expires_at: "2026-12-31T00:00:00.000Z", recipient_sha256: sha256(TO), in_pattern: true, thread: null, contact: "1", address: TO, ...over }) as unknown as Action;
// The request the executor builds for a send, then the adapter's check of it, as the executor runs it.
async function built(a = action(), over: Partial<Config> = {}): Promise<Request> {
	const s = adapter(over);
	return requestFor(s.parsed, await s.write(a, "key_1"), CREDENTIAL);
}
const checked = (r: Request, a: Action | null = action(), over: Partial<Config> = {}) => adapter(over).check?.(r, a);
const withBody = (r: Request, edit: (b: Record<string, any>) => void): Request => {
	const b = structuredClone(r.body) as Record<string, any>;
	edit(b);
	return { ...r, body: b };
};
const refusedFor = (r: Request, why: RegExp, a: Action | null = action()) => assert.throws(() => checked(r, a), (e: unknown) => e instanceof Disallowed && why.test(e.message));

test("the manifest parses, may go live once the owner verifies recovery, and declares only the account read, the send and the Email Activity lookup", () => {
	const m = parseManifest({ ...MANIFEST, ...DEV });
	assert.ok(m.ok);
	assert.deepEqual(Object.keys(m.value.operations).sort(), ["account.read", "mail.send", "messages.lookup"]);
	assert.deepEqual(liveProblems(m.value, "development"), []);
	const shipped = parseManifest(MANIFEST);
	assert.ok(shipped.ok);
	assert.deepEqual(liveProblems(shipped.value, "production"), ["the owner has not verified that the account is owner-recoverable"]);
});

test("a send carries the approved text under PR-11's footer, the one-click headers and its key, and passes the check", async () => {
	const r = await built();
	assert.deepEqual([r.method, r.host, r.path], ["POST", "api.sendgrid.com", "/v3/mail/send"]);
	const b = r.body as Record<string, any>;
	const link = unsubscribeLink(UNSUBSCRIBE, LINK_KEY, { business, address: TO });
	assert.deepEqual(b.personalizations, [{ to: [{ email: TO }], custom_args: { [KEY_ARG]: "key_1" } }]);
	assert.deepEqual([b.from, b.subject], [SENDER, "Your order shipped"]);
	assert.equal(b.content[0].value, `${FOOTER.disclosure}\n\nIt arrives on Friday.\n\n--\n${FOOTER.postal_address}\nUnsubscribe: ${link}\n`);
	assert.deepEqual(b.headers, { "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
	assert.deepEqual(b.mail_settings, { sandbox_mode: { enable: false }, footer: { enable: false } });
	assert.equal(checked(r), undefined);
});

test("Unit: a send that sets any suppression bypass flag is refused before it leaves", async () => {
	// The four filters SendGrid's Mail Send reference documents (read 10 December 2026), and any other bypass_ key.
	assert.deepEqual(BYPASS, ["bypass_list_management", "bypass_spam_management", "bypass_bounce_management", "bypass_unsubscribe_management"]);
	const r = await built();
	for (const k of [...BYPASS, "bypass_future_filter", "Bypass_List_Management"])
		for (const enable of [true, false]) refusedFor(withBody(r, (b) => (b.mail_settings[k] = { enable })), new RegExp(`suppression bypass ${k}`));
});

test("Unit: a body without the footer or the unsubscribe link is refused", async () => {
	await assert.rejects(built(action(), { footer: () => null }), /no footer on file/);
	await assert.rejects(built(action(), { footer: () => ({ ...FOOTER, disclosure: " " }) }), /lacks disclosure/);
	await assert.rejects(built(action(), { unsubscribe: { base: "http://mail.example.com/unsubscribe", key: LINK_KEY } }), /lacks unsubscribe_url/);
	const r = await built();
	const link = unsubscribeLink(UNSUBSCRIBE, LINK_KEY, { business, address: TO });
	refusedFor(withBody(r, (b) => (b.content[0].value = b.content[0].value.replace(link, "https://mail.example.com/elsewhere"))), /lacks unsubscribe_url/);
	refusedFor(withBody(r, (b) => (b.content[0].value = b.content[0].value.replace(FOOTER.disclosure, ""))), /lacks disclosure/);
	refusedFor(withBody(r, (b) => (b.content[0].value = b.content[0].value.replace(FOOTER.postal_address, ""))), /lacks postal_address/);
	refusedFor(withBody(r, (b) => delete b.headers["List-Unsubscribe-Post"]), /one-click unsubscribe headers/);
	refusedFor(withBody(r, (b) => b.content.push({ type: "text/html", value: "<p>hi</p>" })), /one text\/plain part/);
	assert.throws(() => checked(r, action(), { footer: () => null }), /no footer on file/);
});

test("the check refuses every other change to the send: recipients, sender, headers, tracking, sandbox and key", async () => {
	const r = await built();
	refusedFor(withBody(r, (b) => (b.personalizations[0].cc = [{ email: "other@elsewhere.example.net" }])), /goes to/);
	refusedFor(withBody(r, (b) => b.personalizations[0].to.push({ email: "other@elsewhere.example.net" })), /goes to/);
	refusedFor(withBody(r, (b) => b.personalizations.push({ to: [{ email: TO }] })), /goes to/);
	refusedFor(withBody(r, (b) => (b.personalizations[0].custom_args[KEY_ARG] = "key_2")), /goes to/);
	refusedFor(withBody(r, (b) => (b.from.email = "spoof@elsewhere.example.net")), /not from the business's sender/);
	refusedFor(withBody(r, (b) => (b.headers["X-SMTPAPI"] = '{"filters":{"bypass_list_management":{"settings":{"enable":1}}}}')), /one-click unsubscribe headers/);
	refusedFor(withBody(r, (b) => (b.tracking_settings.click_tracking.enable = true)), /tracking on/);
	refusedFor(withBody(r, (b) => (b.mail_settings.sandbox_mode.enable = true)), /mail settings/);
	refusedFor(withBody(r, (b) => (b.asm = { group_id: 1 })), /sets asm/);
	refusedFor(withBody(r, (b) => delete b.tracking_settings), /tracking on/);
	refusedFor(r, /under its capability/, null);
	refusedFor(r, /under its capability/, action({ thread: { connector: newId("connector") as ConnectorId, mailbox: "a@x.example.com", message: "m" } }));
	assert.equal(adapter().check?.({ ...r, method: "GET", path: "/v3/messages", body: null }, null), undefined, "a lookup carries no send");
});

// v1's smuggle list: every top-level Mail Send key the adapter never sets, then keys and values below the top level, on a
// message and on a confirmation link.
test("the check refuses each key the adapter does not set, at any depth, on a message and on a confirmation link", async () => {
	const elsewhere = [{ email: "x@elsewhere.example.net" }];
	const smuggled: [string, unknown][] = [
		["cc", elsewhere],
		["bcc", elsewhere],
		["reply_to", elsewhere[0]],
		["reply_to_list", elsewhere],
		["asm", { group_id: 1, groups_to_display: [1] }],
		["send_at", 1],
		["batch_id", "b"],
		["template_id", "d-123"],
		["ip_pool_name", "pool"],
		["categories", ["c"]],
		["custom_args", { a: "b" }],
		["attachments", [{ content: "eA==", filename: "x" }]],
	];
	// Below the top level: rv1's three that passed, and rv2's four the code refused with no test to pin it.
	const nested: [string, (b: Record<string, any>) => void, RegExp][] = [
		["a key in from", (b) => (b.from.reply_to = "x@elsewhere.example.net"), /not from the business's sender/],
		["a key in the content part", (b) => (b.content[0].disposition = "inline"), /one text\/plain part/],
		["a subject that is no string", (b) => (b.subject = { x: 1 }), /subject/],
		["an empty subject", (b) => (b.subject = ""), /subject/],
		["a subject over 200 characters", (b) => (b.subject = "x".repeat(201)), /subject/],
		["a subject with a CR", (b) => (b.subject = "Hi\rBcc: x@elsewhere.example.net"), /subject/],
		["a subject with an LF", (b) => (b.subject = "Hi\nBcc: x@elsewhere.example.net"), /subject/],
		["a bcc in mail_settings", (b) => (b.mail_settings.bcc = { enable: true, email: "x@elsewhere.example.net" }), /mail settings/],
		["a key in tracking_settings", (b) => (b.tracking_settings.extra = { enable: true }), /tracking on/],
		["a custom arg beyond the key", (b) => (b.personalizations[0].custom_args.other = "v"), /goes to/],
		["one text/html part", (b) => (b.content[0].type = "text/html"), /one text\/plain part/],
	];
	for (const a of [action(), action({ body_sha256: sha256(confirmationBody("new@customer.example.net", REF)) })]) {
		const r = await built(a);
		assert.equal(checked(r, a), undefined);
		for (const [k, v] of smuggled) refusedFor(withBody(r, (b) => (b[k] = v)), new RegExp(`sets ${k}$`), a);
		for (const [why, edit, reason] of nested) assert.throws(() => checked(withBody(r, edit), a), (e: unknown) => e instanceof Disallowed && reason.test(e.message), why);
		assert.equal(checked(withBody(r, (b) => (b.subject = "x".repeat(200))), a), undefined, "a 200-character subject is one parts() allows");
	}
});

test("the check judges what the wire carries: a value that serializes to more than its keys show hides no bypass and no recipient", async () => {
	// A faulty or hostile adapter's body, as the executor's requestFor receives it.
	const s = adapter();
	const hiding = async (edit: (b: Record<string, any>) => void): Promise<Request> => {
		const call = await s.write(action(), "key_1");
		const body = structuredClone(call.body) as Record<string, any>;
		edit(body);
		return requestFor(s.parsed, { ...call, body }, CREDENTIAL);
	};
	const toJSON = (o: object, value: () => unknown) => Object.defineProperty(o, "toJSON", { enumerable: false, value });
	refusedFor(await hiding((b) => toJSON(b.mail_settings, () => ({ sandbox_mode: { enable: false }, footer: { enable: false }, bypass_list_management: { enable: true } }))), /suppression bypass bypass_list_management/);
	refusedFor(await hiding((b) => toJSON(b.personalizations[0], () => ({ to: [{ email: TO }], custom_args: { [KEY_ARG]: "key_1" }, bcc: [{ email: "list@elsewhere.example.net" }] }))), /goes to/);
});

test("only a new message to a customer, with a subject line, goes through this connector", async () => {
	await assert.rejects(built(action({ to: { lead: "msg_1" } })), /only a new message to a customer/);
	await assert.rejects(built(action({ thread: { connector: newId("connector"), mailbox: "a@x.example.com", message: "m" } })), /only a new message to a customer/);
	await assert.rejects(built(action({ data: ["payment_reference"] })), /data-flow table/);
	await assert.rejects(built(action(), { sender: () => null }), /no sender address/);
	await assert.rejects(built(action({ body_sha256: sha256("another body") })), /no body with the approved hash/);
	// L47: the address comes only from the executor, and only the one whose hash the approval bound.
	await assert.rejects(built(action({ address: undefined })), /no recipient/);
	await assert.rejects(built(action({ recipient_sha256: sha256("other@elsewhere.example.net") })), /not the address the approval bound/);
	refusedFor(await built(), /goes to/, action({ address: "other@elsewhere.example.net", recipient_sha256: sha256("other@elsewhere.example.net") }));
	const noSubject = "It arrives on Friday.";
	await assert.rejects(built(action({ body_sha256: sha256(noSubject) }), { body: () => noSubject }), /subject line/);
	assert.deepEqual(parts("Hi\r\n\r\nthere"), { subject: "Hi", text: "there" });
	for (const bad of ["Hi\nthere", "\n\nthere", "  \n\nthere", "Hi\n\n  ", `${"x".repeat(201)}\n\nthere`]) assert.equal(parts(bad), null, JSON.stringify(bad));
});

test("a confirmation body's marker becomes the link signed for its business, customer and body", async () => {
	const body = confirmationBody("new@customer.example.net", REF);
	const r = await built(action({ body_sha256: sha256(body) }));
	const value = (r.body as Record<string, any>).content[0].value as string;
	assert.ok(!value.includes(CONFIRM_MARKER));
	assert.ok(value.includes(`\n${confirmLink(CONFIRM, LINK_KEY, { business, customer: "cus_1", sha256: sha256(body) })}\n`));
	assert.ok(value.includes("n***@c***.net") && !value.includes("new@customer.example.net"), "the sent body names the new address only masked (L58)");
	assert.equal(checked(r, action({ body_sha256: sha256(body) })), undefined);
});

// L58: the confirmation goes to the old address, so it hints at the new one for its owner to spot a change they did not
// ask for, and never names it: the local part's first character, "***@", the domain's first character, "***" and the
// domain's last dot-label. A domain with no dot is "***" whole.
test("L58: a confirmation body names the new address only masked, whatever its shape", () => {
	const shapes: [shape: string, address: string, masked: string][] = [
		["a plain address", "jane@mail.example", "j***@m***.example"],
		["a one-character local part", "j@example.com", "j***@e***.com"],
		["a subdomain", "pat.new@mail.customer.example.net", "p***@m***.net"],
		["a domain with no dot", "pat@localhost", "p***@***"],
	];
	for (const [shape, address, masked] of shapes) {
		const body = confirmationBody(address, REF);
		assert.ok(body.includes(` ${masked} `), `${shape}: ${masked}`);
		assert.ok(!body.toLowerCase().includes(address), `${shape}: the address is not in the body`);
		assert.ok(!body.includes(address.split("@")[1]!), `${shape}: nor is its domain`);
	}
});

test("a confirmation link verifies only as itself, under its own key", () => {
	const c = { business, customer: "cus_1", sha256: sha256("x") };
	const token = (url: string) => url.split("/").at(-1) ?? "";
	const link = token(confirmLink(CONFIRM, LINK_KEY, c));
	assert.deepEqual(verifyConfirm(LINK_KEY, link), c);
	assert.equal(verifyConfirm(Buffer.from("another key"), link), null);
	assert.equal(verifyToken(LINK_KEY, link), null, "a confirmation link is no unsubscribe link");
	assert.equal(verifyConfirm(LINK_KEY, token(unsubscribeLink(UNSUBSCRIBE, LINK_KEY, { business, address: TO }))), null, "an unsubscribe link is no confirmation link");
	const [payload, sig] = link.split(".");
	const other = Buffer.from(JSON.stringify(["confirm", business, "cus_2", c.sha256])).toString("base64url");
	assert.equal(verifyConfirm(LINK_KEY, `${other}.${sig}`), null);
	assert.equal(verifyConfirm(LINK_KEY, `${payload}.${"A".repeat(43)}`), null);
	// The link has its own key, derived from the unsubscribe key, so the unsubscribe key's own signature of a
	// confirmation payload is no link.
	assert.equal(verifyConfirm(LINK_KEY, `${payload}.${mac(LINK_KEY, payload ?? "").toString("base64url")}`), null);
});

test("sandbox mode follows the environment: a production manifest never sends in it, and a development one always does", async () => {
	const PROD = { environment: "production" };
	const sandboxOn = (r: Request) => (r.body as Record<string, any>).mail_settings.sandbox_mode.enable;
	const prod = await built(action(), { manifest: PROD });
	const dev = await built(action(), { manifest: DEV });
	assert.deepEqual([sandboxOn(prod), sandboxOn(dev)], [false, true]);
	assert.throws(() => checked(withBody(prod, (b) => (b.mail_settings.sandbox_mode.enable = true)), action(), { manifest: PROD }), /mail settings/);
	assert.throws(() => checked(withBody(dev, (b) => (b.mail_settings.sandbox_mode.enable = false)), action(), { manifest: DEV }), /mail settings/);
	// A 200 is SendGrid's sandbox validation, the effect, only in development.
	const call = await adapter({ manifest: PROD }).write(action(), "key_1");
	assert.equal(adapter({ manifest: PROD }).read(call, { status: 200 }), "unknown");
	assert.deepEqual(adapter({ manifest: DEV }).read(call, { status: 200 }), { provider_ref: "sendgrid:key_1", amount_cents: 0 });
	// The transport's switch comes from the executor's environment, which the executor's load matches to the manifest's.
	// It refuses a send in the other mode before any request leaves.
	const sent: string[] = [];
	const fetchFn = async (_url: string | URL | globalThis.Request, init?: RequestInit) => (sent.push(String(init?.body)), new Response(null, { status: 200 }));
	await assert.rejects(sendgridTransport({ environment: "production", fetchFn }).send(dev), Disallowed);
	await assert.rejects(sendgridTransport({ environment: "development", fetchFn }).send(prod), Disallowed);
	assert.equal(sent.length, 0, "nothing left");
	await sendgridTransport({ environment: "production", fetchFn }).send(prod);
	await sendgridTransport({ environment: "development", fetchFn }).send(dev);
	assert.deepEqual(sent.map((b) => JSON.parse(b).mail_settings.sandbox_mode.enable), [false, true]);
});

test("the transport sends the body as JSON under the key, and reads a 4xx, a 5xx and a lost answer", async () => {
	const calls: { url: string; init: RequestInit }[] = [];
	const answer = (status: number, body = "") => async (url: string | URL | globalThis.Request, init?: RequestInit) => {
		calls.push({ url: String(url), init: init ?? {} });
		return new Response(body || null, { status });
	};
	const live = await built();
	const t = (fetchFn: typeof fetch) => sendgridTransport({ environment: "production", fetchFn });
	assert.deepEqual(await t(answer(202)).send(live), { status: 202 });
	const [first] = calls;
	assert.equal(first?.url, "https://api.sendgrid.com/v3/mail/send");
	assert.deepEqual([first?.init.method, (first?.init.headers as Record<string, string>).authorization], ["POST", `Bearer ${CREDENTIAL}`]);
	assert.deepEqual(JSON.parse(String(first?.init.body)), live.body);

	await assert.rejects(t(answer(400, '{"errors":[{"message":"bad"}]}')).send(live), (e: unknown) => e instanceof SendGridError && e.status === 400);
	await assert.rejects(t(answer(503, "<html>down</html>")).send(live), (e: unknown) => e instanceof SendGridError && e.status === 503);
	await assert.rejects(t(async () => Promise.reject(new TypeError("fetch failed"))).send(live), NoResponse);
	const s = adapter();
	await t(answer(200, '{"messages":[]}')).send(requestFor(s.parsed, s.lookup("key_1", action()), CREDENTIAL));
	assert.equal(calls.at(-1)?.url, "https://api.sendgrid.com/v3/messages?limit=10&query=unique_args%5B'office_key'%5D%3D%22key_1%22");
});

test("the fake validates a sandbox send with 200 and delivers nothing, and the lookup finds a delivered send by its key", async () => {
	const fake = new FakeSendGrid(CREDENTIAL);
	const sandbox = adapter({ manifest: DEV });
	const sent = await sandbox.write(action(), "key_1");
	assert.deepEqual(sandbox.read(sent, await fake.send(requestFor(sandbox.parsed, sent, CREDENTIAL))), { provider_ref: "sendgrid:key_1", amount_cents: 0 });
	assert.deepEqual([fake.delivered.length, fake.validated.length], [0, 1]);
	const look = sandbox.lookup("key_1", action());
	assert.equal(sandbox.read(look, await fake.send(requestFor(sandbox.parsed, look, CREDENTIAL))), null, "sandbox mode makes no activity");

	const live = adapter();
	const call = await live.write(action(), "key_2");
	assert.deepEqual(live.read(call, await fake.send(requestFor(live.parsed, call, CREDENTIAL))), { provider_ref: "sendgrid:key_2", amount_cents: 0 });
	assert.equal(live.read(call, { status: 200 }), "unknown", "a 200 outside sandbox mode says nothing of a send");
	const found = live.lookup("key_2", action());
	assert.deepEqual(live.read(found, await fake.send(requestFor(live.parsed, found, CREDENTIAL))), { provider_ref: "sendgrid:key_2", amount_cents: 0 });
	assert.deepEqual(fake.delivered.map((m) => [m.to, m.key]), [[[TO], "key_2"]]);
	assert.throws(() => live.lookup("key with spaces", action()), Disallowed);
});
