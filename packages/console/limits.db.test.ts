// G-18's owner-capital limits on the weekly batch, on Postgres: each limit in force and who set it, the owner's change
// signed with a passkey, the owner clearing an override, and every change the CEO made, newest first.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/limits.db.test.ts
import assert from "node:assert/strict";
import { newId, type RoleId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { client, type Harness, harness } from "./harness.ts";

let w: Harness;
before(async () => {
	w = await harness("limits");
});
after(() => w.close());
const field = (html: string, name: string) =>
	(new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "").replace(/&(quot|#39|lt|gt|amp);/g, (_, e: string) => ({ quot: '"', "#39": "'", lt: "<", gt: ">", amp: "&" })[e] as string);
// One limit's row on the batch page, as text: name, value in force, who set it.
const row = (html: string, limit: string) =>
	(new RegExp(`<tr data-limit="${limit}">([\\s\\S]*?)</tr>`).exec(html)?.[1] ?? "")
		.replace(/<span class="sub">[^<]*<\/span>/, "")
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
const ceo = (field: string, value: number | null, reason: string) => w.limits.setByCeo({ role: w.role.ceo as RoleId, run: { id: newId("agent_run"), task_type: "ceo.capital_review" }, field, value, reason, at: new Date().toISOString() });

test("G-18: the weekly batch shows each limit in force and who set it, the owner signs a change and clears it, and every CEO change is listed newest first", async () => {
	const c = client(w.base);
	await c.signIn();
	let page = (await c.get("/batch")).html;
	assert.match(row(page, "downside_limit_cents"), /^Downside \$500\.00 Policy default Launch policy$/);
	assert.match(row(page, "concentration_limit_bps"), /^Concentration 60\.00% Policy default Launch policy$/);
	assert.match(page, /The CEO has changed no limit\./);

	// The CEO's changes: each one listed, newest first, its agent-written reason escaped.
	assert.equal((await ceo("downside_limit_cents", 40_000, "first <b>pass</b>")).ok, true);
	assert.equal((await ceo("concentration_limit_bps", 7_000, "two strong ventures")).ok, true);
	page = (await c.get("/batch")).html;
	assert.match(row(page, "downside_limit_cents"), /^Downside \$400\.00 CEO \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
	const listed = [...page.matchAll(/<tr data-change="\d+">([\s\S]*?)<\/tr>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, "|"));
	assert.equal(listed.length, 2);
	assert.match(listed[0]!, /Concentration\|\|70\.00%\|\|two strong ventures/);
	assert.match(listed[1]!, /Downside\|\|\$400\.00\|\|first &lt;b&gt;pass&lt;\/b&gt;/);
	assert.ok(!page.includes("<b>pass</b>"));

	// The owner's change: a value in dollars, shown as the document the passkey signs.
	const draft = await c.post("/batch/limits/draft", { field: "downside_limit_cents", value: "300", reason: "a tighter downside" });
	const body = field(draft.html, "body");
	assert.deepEqual(JSON.parse(body), { entity: w.entity, field: "downside_limit_cents", owner: w.role.owner, reason: "a tighter downside", signed_at: JSON.parse(body).signed_at, value: 30_000 });
	assert.match((await c.post("/batch/limits/sign", { body, signature: "" })).html, /Control refused: owner signature required\./);
	assert.match((await c.post("/batch/limits/sign", { body, signature: w.signBody(body, { flags: 0x01 }) })).html, /Control refused: owner signature required\./, "an assertion without user verification");
	page = (await c.post("/batch/limits/sign", { body, signature: w.signBody(body) })).html;
	assert.match(page, /Signed\. The limit in force below includes your change\./);
	assert.match(row(page, "downside_limit_cents"), /^Downside \$300\.00 You /);
	// The CEO's later change does not move it.
	assert.equal((await ceo("downside_limit_cents", 45_000, "after the owner")).ok, true);
	assert.match(row((await c.get("/batch")).html, "downside_limit_cents"), /^Downside \$300\.00 You /);

	// An empty value clears the owner's override: the CEO's latest value applies again.
	const clear = field((await c.post("/batch/limits/draft", { field: "downside_limit_cents", value: "", reason: "the CEO's figure is fine" })).html, "body");
	assert.equal(JSON.parse(clear).value, null);
	page = (await c.post("/batch/limits/sign", { body: clear, signature: w.signBody(clear) })).html;
	assert.match(row(page, "downside_limit_cents"), /^Downside \$450\.00 CEO /);
	// Every CEO change is listed, a clear and a second change to one limit included, newest first.
	assert.equal((await ceo("downside_limit_cents", null, "back to the default")).ok, true);
	const all = [...(await c.get("/batch")).html.matchAll(/<tr data-change="\d+">([\s\S]*?)<\/tr>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, "|"));
	assert.equal(all.length, 4);
	assert.match(all[0]!, /Downside\|\|Cleared\|\|back to the default/);
	assert.match(all[1]!, /Downside\|\|\$450\.00\|\|after the owner/);
	assert.match(all[3]!, /Downside\|\|\$400\.00/);

	// The page refuses a value out of range or without a reason before it offers a signature, and names the input.
	for (const [bad, names] of [
		[{ field: "concentration_limit_bps", value: "100.01", reason: "x" }, "the new value is a percent from 0 to 100"],
		[{ field: "downside_limit_cents", value: "-1", reason: "x" }, "the new value is dollars and cents"],
		[{ field: "downside_limit_cents", value: "5", reason: " " }, "the reason is required"],
		[{ field: "liquidity", value: "5", reason: "x" }, "choose the downside or the concentration limit"],
	] as const) {
		const r = await c.post("/batch/limits/draft", bad);
		assert.ok(r.html.includes(`Control refused: invalid limit: ${names}`), JSON.stringify(bad));
		assert.doesNotMatch(r.html, /data-sign/);
	}
	// The sign page says the change in a sentence above the document the passkey signs.
	for (const [draft, says] of [
		[{ field: "concentration_limit_bps", value: "55", reason: "x" }, "Set the concentration limit to 55%."],
		[{ field: "downside_limit_cents", value: "300", reason: "x" }, "Set the downside limit to $300.00."],
		[{ field: "downside_limit_cents", value: "", reason: "x" }, "Clear your downside limit, so the CEO's value, or the launch default, applies again."],
	] as const) {
		const html = (await c.post("/batch/limits/draft", draft)).html;
		const at = html.indexOf(says.replaceAll("'", "&#39;"));
		assert.ok(at > 0 && at < html.indexOf('<pre class="doc">'), `${says}: ${html.slice(html.indexOf("<h2>Sign"), html.indexOf('<pre class="doc">'))}`);
	}
	// How to clear is visible text on the form, not only a placeholder.
	assert.match((await c.get("/batch")).html.replace(/<[^>]+>/g, " "), /Leave the new value empty to clear yours/);
	// The owner's session is on the owner's change.
	const sessions = (await w.s.admin.query("select payload from event where type = 'owner_capital.limit_set' and payload ->> 'by' = 'owner' order by seq")).rows;
	assert.equal(sessions.length, 2);
	assert.ok(sessions.every((e) => typeof e.payload.session?.id === "string"));
});

// Last in this file: it removes the harness's passkey.
test("G-18: once the passkey that signed the owner's latest change is removed, the batch marks that limit for signing again, not the CEO's value or the default", async () => {
	const c = client(w.base);
	await c.signIn();
	const body = field((await c.post("/batch/limits/draft", { field: "concentration_limit_bps", value: "50", reason: "half at most" })).html, "body");
	assert.match(row((await c.post("/batch/limits/sign", { body, signature: w.signBody(body) })).html, "concentration_limit_bps"), /^Concentration 50\.00% You /);
	assert.equal((await ceo("concentration_limit_bps", 7_000, "after the owner")).ok, true);
	const removal = w.operatorSigns({ credential_id: w.authenticator.passkey.credentialId, entity: w.entity, removed_at: new Date().toISOString() });
	assert.match((await c.post("/passkey/remove", { document: removal })).html, /Removed\./);
	// The owner's last downside change, a clear, was signed with the same passkey, so both limits wait for the owner.
	let page = (await c.get("/batch")).html;
	assert.match(row(page, "concentration_limit_bps"), /^Concentration None Sign again \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
	assert.match(row(page, "downside_limit_cents"), /^Downside None Sign again /);
	assert.deepEqual(notice(page), {
		alert: true,
		text: "The signature on your latest change to the downside and concentration limits no longer verifies: the passkey that signed it was removed, or the signature is not yours. The CEO can propose no more owner cash until you sign the downside and concentration limits again, with a value or a clear.",
	});
	// The notice stands above the limits panel, not inside its card.
	assert.ok(page.indexOf("The signature on your latest change") < page.indexOf('<section class="panel" aria-labelledby="limits">'));
	// The owner signs the downside again with the owner key, the recovery path, so only the concentration limit waits.
	const downside = w.operatorSigns({ entity: w.entity, field: "downside_limit_cents", owner: w.role.owner, reason: "signed again", signed_at: new Date().toISOString(), value: 45_000 });
	assert.equal((await w.limits.setByOwner(downside)).ok, true);
	page = (await c.get("/batch")).html;
	assert.match(row(page, "downside_limit_cents"), /^Downside \$450\.00 You /);
	assert.match(row(page, "concentration_limit_bps"), /^Concentration None Sign again /);
	assert.deepEqual(notice(page), {
		alert: true,
		text: "The signature on your latest change to the concentration limit no longer verifies: the passkey that signed it was removed, or the signature is not yours. The CEO can propose no more owner cash until you sign the concentration limit again, with a value or a clear.",
	});
});

// The blocked-field notice on the batch page: whether it is announced as an alert, and its text.
function notice(html: string) {
	const m = /<p ([^>]*)>(The signature on your latest change[\s\S]*?)<\/p>/.exec(html);
	return m && { alert: /\brole="alert"/.test(m[1]!), text: m[2]!.replace(/<[^>]+>/g, "").replace(/&#39;/g, "'") };
}
