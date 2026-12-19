// The signup endpoint against Postgres (A1): a customer's first contact, recorded by control from a venture's signup
// form. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/connectors/sendgrid/contact.db.test.ts
import assert from "node:assert/strict";
import { type BusinessId, newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Scratch, scratch, world } from "../../control/treasury/fixture.ts";
import { after, before, test } from "../../db/db-test.ts";
import { signupEndpoint } from "./contact.ts";

let s: Scratch;
let w: Awaited<ReturnType<typeof world>>;
before(async () => {
	s = await scratch("signup");
	w = await world(s);
});
after(async () => {
	await s.drop();
});

async function business(): Promise<BusinessId> {
	const id = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture venture', 'operating')", [id, w.entity]);
	return id;
}
const at = new Date().toISOString() as Instant;
const post = (b: string, body: string, method = "POST") => signupEndpoint(s.control, { method, url: `/signup/${b}`, body }, at);
const contacts = async (b: BusinessId) => (await s.admin.query("select customer, address, state from customer_contact where business = $1 order by customer", [b])).rows;
const recorded = async (b: BusinessId) => (await s.admin.query("select payload from event where type = 'contact.recorded' and business = $1 order by seq", [b])).rows.map((r) => r.payload);
const SIGNED_UP = [200, "Thanks. You're signed up."];

test("A1: a signup records the first address confirmed under a new customer id, and contact.recorded names the customer and never the address", async () => {
	const b = await business();
	const r = await post(b, "email=New.Customer%40Example.com");
	assert.deepEqual([r.status, r.body], SIGNED_UP);
	const [c, ...more] = await contacts(b);
	assert.equal(more.length, 0);
	assert.match(String(c.customer), /^cust_[0-9A-HJKMNP-TV-Z]{26}$/);
	assert.deepEqual([c.address, c.state], ["new.customer@example.com", "confirmed"]);
	const events = await recorded(b);
	assert.deepEqual(events, [{ business: b, customer: c.customer, state: "confirmed" }]);
	assert.doesNotMatch(JSON.stringify(events), /example/i, "no address in the event (G-25)");
});

test("A1: a second signup of an address on file, in any case and at the same moment, mints no second customer, appends nothing and answers the same", async () => {
	const b = await business();
	const answers = await Promise.all([post(b, "email=same%40example.com"), post(b, "email=SAME%40Example.com"), post(b, "email=same%40example.com")]);
	assert.deepEqual(
		answers.map((r) => [r.status, r.body]),
		[SIGNED_UP, SIGNED_UP, SIGNED_UP],
	);
	assert.equal((await contacts(b)).length, 1);
	assert.equal((await recorded(b)).length, 1);
	// Another business keeps its own customers.
	const other = await business();
	assert.deepEqual((await post(other, "email=same%40example.com")).status, 200);
	const [mine] = await contacts(b);
	const [theirs] = await contacts(other);
	assert.notEqual(mine.customer, theirs.customer);
});

test("A1: a malformed address answers 400, an unknown business or a path that does not decode 404 and any other method 405, each writing nothing", async () => {
	const b = await business();
	for (const body of ["", "email=", "email=not-an-address", "email=a%40example.com%0Abcc%3Ac%40example.org", "name=x"]) assert.equal((await post(b, body)).status, 400, body);
	assert.equal((await post(newId("business"), "email=x%40example.com")).status, 404);
	for (const path of ["%", "%zz", `${b}%E0%A4%A`]) assert.equal((await post(path, "email=x%40example.com")).status, 404, path);
	assert.equal((await post(b, "email=x%40example.com", "GET")).status, 405);
	assert.deepEqual(await contacts(b), []);
	assert.deepEqual(await recorded(b), []);
	assert.equal((await s.admin.query("select from event where type = 'contact.recorded' and payload ->> 'business' not in (select id from business)")).rowCount, 0);
});
