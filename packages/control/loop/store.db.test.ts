// The watchdog's ticket read on Postgres (G-54, store.ts dueTickets): the open tickets of the entity's ventures whose
// due time has come.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/loop/store.db.test.ts
import assert from "node:assert/strict";
import { newId } from "../../core/ids.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch } from "../treasury/fixture.ts";
import { dueTickets } from "./store.ts";

let s: Scratch;
before(async () => {
	s = await scratch("store");
});
after(async () => {
	await s.drop();
});

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const MINUTE = 60_000;

// An entity with one venture, its GM and its QA, and a way to file a ticket of a severity due at a time, open or closed.
async function venture() {
	const entity = newId("legal_entity");
	const business = newId("business");
	const [gm, qa] = [newId("role"), newId("role")];
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm'), ($3, $2, 'qa')", [gm, business, qa]);
	const ticket = async (severity: string, due: number, state: "new" | "closed" = "new") => {
		const id = newId("ticket");
		await s.admin.query("insert into ticket (id, business, owner_role, severity, summary, due_at) values ($1, $2, $3, $4, 'a bug', $5)", [id, business, gm, severity, new Date(due).toISOString()]);
		// A ticket is filed new and closes through its lifecycle: triaged, claimed, reviewed, released and verified by QA.
		if (state === "closed")
			for (const [set, values] of [
				["state = 'triaged'", []],
				["state = 'in_progress', claimed_by = $2", [gm]],
				["state = 'in_review', pull_request = '!1'", []],
				["state = 'verifying', released_in = 'v1'", []],
				["state = 'closed', verified_by = $2, verified_on = 'v1'", [qa]],
			] as const)
				await s.admin.query(`update ticket set ${set} where id = $1`, [id, ...values]);
		return id;
	};
	return { entity, business, ticket };
}

test("G-54: dueTickets answers the entity's open tickets whose due time has come, by id, and never one not yet due, a closed one or another entity's", async () => {
	const v = await venture();
	const other = await venture();
	const late = await v.ticket("S2", NOW - MINUTE);
	const now = await v.ticket("S1", NOW);
	await v.ticket("S3", NOW + MINUTE);
	await v.ticket("S2", NOW - MINUTE, "closed");
	await other.ticket("S1", NOW - MINUTE);
	const expect = [
		{ id: late, business: v.business, severity: "S2", due: NOW - MINUTE },
		{ id: now, business: v.business, severity: "S1", due: NOW },
	].sort((a, b) => (a.id < b.id ? -1 : 1));
	assert.deepEqual(await dueTickets(s.control, v.entity, NOW), expect);
	assert.deepEqual(await dueTickets(s.control, v.entity, NOW - 2 * MINUTE), [], "none is due yet");
});
