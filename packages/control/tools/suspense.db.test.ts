// The Controller's suspense work through the agent tools, against Postgres: the suspense view, and `decide` on a bank
// line's key, which clears it (docs/spec/05-treasury.md#reconciliation-and-close, docs/spec/06-agents-and-models.md,
// `decide`: "a suspense item's ... clearing"). Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/suspense.db.test.ts
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { Cents } from "../../core/cents.ts";
import { type BusinessId, type LegalEntityId, newId, type PolicyVersionId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { importStatement } from "../ledger/ledger.ts";
import { type IsoDate, referenceKey } from "../ledger/statement.ts";
import { type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { openTreasury } from "../treasury/treasury.ts";
import { toolServer } from "./server.ts";
import { TOOL_NAMES } from "./tools.ts";

const now = () => new Date().toISOString() as Instant;
const today = () => now().slice(0, 10) as IsoDate;
type Who = "controller" | "ceo" | "gm" | "other";

let s: Scratch;
const [entity, elsewhere] = [newId("legal_entity") as LegalEntityId, newId("legal_entity") as LegalEntityId];
const business = newId("business") as BusinessId;
const policy = newId("policy_version") as PolicyVersionId;
const role = {} as Record<Who, RoleId>;
const runs = {} as Record<Who, { run: string; key: string }>;
let server: ReturnType<typeof toolServer>;
before(async () => {
	s = await scratch("suspensetool");
	for (const [e, p] of [[entity, policy], [elsewhere, newId("policy_version")]]) {
		await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [e]);
		await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [p, e, vectors.policy]);
	}
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const tty = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	for (const w of ["controller", "ceo", "gm", "other"] as const) {
		role[w] = newId("role") as RoleId;
		const of = w === "gm" ? business : null;
		await s.admin.query("insert into role values ($1, $2, $3)", [role[w], of, w === "other" ? "controller" : w]);
		const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, of, tty, role[w]]);
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, role[w], entity, createHash("sha256").update(key).digest("hex"), TOOL_NAMES]);
		runs[w] = { run, key };
	}
	await openTreasury(s.control, entity);
	server = toolServer({ pool: s.control, authority: null, now, suspense: true });
});
after(async () => {
	await s.drop();
});

const lineOf = (id: string, amount: number, description: string) => ({ key: referenceKey("mercury", id), postedOn: today(), amount: amount as Cents, description });
async function imported(...lines: ReturnType<typeof lineOf>[]): Promise<void> {
	const c = await s.control.connect();
	try {
		const asOf = ((await c.query("select now() as now")).rows[0].now as Date).toISOString() as Instant;
		await importStatement(c, { entity, policyVersion: policy, role: role.controller }, lines, asOf, { owner: role.controller, deadline: new Date(Date.now() + 7 * 86_400_000).toISOString() as Instant });
	} finally {
		c.release();
	}
}
const ask = (w: Who, tool: string, input: unknown) => server.call({ ...runs[w], tool, input });
const clear = (w: Who, item: string, account: string, reservation?: string) => ask(w, "decide", { request: item, decision: { outcome: "cleared", account, ...(reservation ? { reservation } : {}) } });
const refused = (r: { ok: boolean }) => [r.ok, (r as { refused?: string }).refused];
const cash = async () => Number((await s.admin.query("select cleared_cents from treasury where entity = $1", [entity])).rows[0].cleared_cents);

test("L121: the Controller reads the bank lines in suspense with what may explain them, and no other role does", async () => {
	const deposit = lineOf("txn-1", 500_00, "Example Owner");
	await imported(deposit);
	// A reservation a debit may pay: a company cost, which names the entity and no business.
	const [req, res] = [newId("action_request"), newId("reservation")];
	await s.admin.query("insert into action_request (id, task, requester, digest, action) select $1, t.id, t.owner_role, $2, $3 from task t where t.owner_role = $4", [req, "a".repeat(64), { kind: "purchase", account: "5400", merchant: "Example Host" }, role.ceo]);
	await s.admin.query("insert into reservation (id, action_request, amount_cents, state, settled_cents, entity, vendor, category, approver, ceilings, requested_at) values ($1, $2, 1600, 'settled', 1600, $3, 'example-host', 'tools', 'ceo', '{}', now())", [res, req, entity]);
	const view = await ask("controller", "query", { view: "suspense" });
	assert.ok(view.ok, JSON.stringify(view));
	const v = view.result as { items: Record<string, unknown>[]; reservations: Record<string, unknown>[]; owner_deposit: string | null; accounts: Record<string, string> };
	assert.deepEqual(v.items.map(({ item, posted_on, amount_cents, description, owner }) => [item, posted_on, amount_cents, description, owner]), [[deposit.key, today(), 500_00, "Example Owner", role.controller]]);
	assert.deepEqual(v.reservations, [{ reservation: res, state: "settled", business: null, merchant: "Example Host", account: "5400", amount_cents: 1600 }]);
	assert.deepEqual([v.owner_deposit, v.accounts["3000"]], [null, "Owner financing"]);
	// The latest record the owner signed says what the deposit is, in its answer to O-1.
	const sign = (version: number, answer: string) => s.control.query("insert into owner_decision_record (entity, version, document) values ($1, $2, $3)", [entity, version, JSON.stringify({ effective_at: now(), decisions: { "O-1": { answer }, "O-2": { answer: "Mercury" } } })]);
	const answered = async () => ((await ask("controller", "query", { view: "suspense" })) as { result?: { owner_deposit?: unknown } }).result?.owner_deposit;
	await sign(1, "a loan of $500");
	await sign(2, "an equity contribution of $500");
	assert.equal(await answered(), "an equity contribution of $500");
	for (const w of ["ceo", "gm"] as const) assert.deepEqual(refused(await ask(w, "query", { view: "suspense" })), [false, "not_controller"]);
});

test("L121: the Controller's decide clears a bank line to an account, which raises cleared cash, and a line another role, a wrong account or a second clearing names stays as it was with the refused call on record", async () => {
	const deposit = referenceKey("mercury", "txn-1");
	const [hosting, fee] = [lineOf("txn-2", -16_25, "Example Host invoice"), lineOf("txn-3", -2_00, "Wire fee")];
	await imported(hosting, fee);
	assert.equal(await cash(), 0);
	const answered = async () => Number((await s.admin.query("select count(*) as n from event where type = 'agent.tool_answered'")).rows[0].n);
	const posted = async () => Number((await s.admin.query("select count(*) as n from journal_entry where entity = $1", [entity])).rows[0].n);
	const [calls, entries] = [await answered(), await posted()];
	assert.deepEqual(refused(await clear("ceo", deposit, "3000")), [false, "not_controller"]);
	assert.deepEqual(refused(await clear("other", deposit, "3000")), [false, "not_cleared"], "another controller role does not own the item");
	assert.deepEqual(refused(await clear("controller", deposit, "1900")), [false, "cash_or_suspense_account"]);
	assert.deepEqual(refused(await clear("controller", deposit, "9999")), [false, "unknown_account"]);
	assert.deepEqual(refused(await clear("controller", "0".repeat(64), "3000")), [false, "not_cleared"], "no such line");
	assert.deepEqual(refused(await ask("controller", "decide", { request: deposit, decision: { outcome: "cleared", account: "3000", note: "x" } })), [false, "bad_input"]);
	assert.deepEqual([await answered(), await posted(), await cash()], [calls + 6, entries, 0], "each refused call keeps its record and leaves nothing else");

	const r = await clear("controller", deposit, "3000");
	assert.deepEqual(r, { ok: true, result: { item: deposit, cleared: true } });
	assert.equal(await cash(), 500_00);
	// The hosting line is 25 cents over its reservation, which settled at $16.00: only the difference is a cash input.
	const res = (await s.admin.query("select id from reservation where entity = $1", [entity])).rows[0].id as string;
	assert.equal((await clear("controller", hosting.key, "5400", res)).ok, true);
	assert.equal(await cash(), 499_75);
	assert.deepEqual(refused(await clear("controller", fee.key, "5400", res)), [false, "reservation_already_matched"]);
	assert.equal((await clear("controller", fee.key, "5100")).ok, true);
	assert.equal(await cash(), 497_75);
	assert.deepEqual(refused(await clear("controller", deposit, "3000")), [false, "not_cleared"], "a cleared line is not cleared twice");
	const left = await ask("controller", "query", { view: "suspense" });
	assert.deepEqual(left.ok && [(left.result as { items: unknown[] }).items, (left.result as { reservations: unknown[] }).reservations], [[], []], "nothing waits, and the reservation is taken");
});
