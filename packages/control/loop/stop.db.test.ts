// The owner stop without the console, and the steps a stop leaves to the owner, on Postgres (L162,
// docs/spec/07-security.md#the-owner-stop, docs/runbooks/owner-stop.md).
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/loop/stop.db.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { type BusinessId, newId } from "../../core/ids.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch, world, type World } from "../treasury/fixture.ts";
import type { Report } from "./stop.ts";

const STOP = fileURLToPath(new URL("./stop.ts", import.meta.url));

let s: Scratch;
let w: World;
let url: string;
let owner: string;
before(async () => {
	s = await scratch("stopcmd");
	w = await world(s);
	const u = new URL(s.url);
	u.username = "office_control";
	url = u.toString();
	owner = newId("role");
	await s.admin.query("insert into role (id, business, name) values ($1, null, 'owner')", [owner]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Quiet Hours Audio')", [newId("business"), w.entity]);
});
after(() => s.drop());

const rows = async (sql: string, values: unknown[] = []) => (await s.admin.query(sql, values)).rows;
// One command as the owner runs it, with control's own database role.
function command(...args: string[]) {
	const r = spawnSync(process.execPath, [STOP, ...args], { encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, DATABASE_URL: url } });
	return { status: r.status, out: r.stdout, err: r.stderr };
}
const printed = (r: ReturnType<typeof command>): Report => (assert.equal(r.status, 0, r.err), JSON.parse(r.out) as Report);
const refused = (r: ReturnType<typeof command>, why: RegExp) => (assert.equal(r.status, 1, r.out), assert.match(r.err, why));
const holdOf = (r: Report) => /^stopped: hold (hold_\w+)$/.exec(r.done ?? "")?.[1] ?? assert.fail(`no hold: ${r.done}`);
const last = async (type: string) => (await rows("select payload, role from event left join lateral (select split_part(actor, '@', 1) as role) a on true where type = $1 order by seq desc limit 1", [type]))[0];
const clear = async (like: string) => {
	const [o] = await rows("update owner_exception set cleared_at = now() where cleared_at is null and act like $1 returning id", [like]);
	await s.control.query("select append_event($1, 'owner.exception_cleared', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [newId("event"), w.entity, { owner_exception: o.id, minutes: 1 }]);
};
const FREEZE = /^Freeze the company's card at Mercury/;
const ACCESS = /^If someone may have got in, cut the executor off in Azure/;
const BACK = /^Unfreeze the company's card at Mercury/;

test("L162: the owner stops the entity, the portfolio, a business or one of its actions from their own machine, lists what is stopped and resumes it, with the console and control down", async () => {
	assert.deepEqual(printed(command()), { done: null, stops: [], yours: [] }, "nothing is stopped");
	const [biz] = (await rows("select id, name from business where entity = $1", [w.entity])) as { id: BusinessId; name: string }[];
	const by = [
		[["entity"], "entity", null, null],
		[["portfolio"], "portfolio", null, null],
		[["business", biz!.name], "business", biz!.name, null],
		[["business", biz!.id], "business", biz!.name, null],
		[["business", biz!.name, "purchase"], "action_class", biz!.name, "purchase"],
	] as const;
	for (const [args, scope, business, kind] of by) {
		const r = printed(command(...args));
		const hold = holdOf(r);
		assert.deepEqual(r.stops.map(({ since, ...x }) => (assert.ok(!Number.isNaN(Date.parse(since))), x)), [{ hold, scope, business, kind }], args.join(" "));
		assert.deepEqual(await rows("select class, placed_by from hold where id = $1", [hold]), [{ class: "stop", placed_by: owner }], "the owner placed it");
		const e = await last("owner.stop");
		assert.equal(e.payload.hold, hold);
		assert.ok(!("session" in e.payload), "no console session, which tells it from the console's");
		const done = printed(command("resume", hold));
		assert.deepEqual([done.done, done.stops, done.yours], [`resumed ${hold}`, [], []]);
		assert.equal((await last("owner.resume")).payload.hold, hold);
	}
	const holds = (await rows("select count(*)::int as n from hold"))[0].n;
	refused(command("business", "Nobody Ltd"), /0 businesses match Nobody Ltd/);
	refused(command("business", biz!.name, "teleport"), /stop refused: unknown_target/);
	refused(command("everything"), /usage: stop\.ts/);
	refused(command("entity", "now"), /usage: stop\.ts/);
	const treasury = newId("hold");
	await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, 'entity', $2, 'treasury', 'fixture')", [treasury, w.entity]);
	refused(command("resume", treasury), /is no owner stop/);
	assert.equal((await rows("select released_at from hold where id = $1", [treasury]))[0].released_at, null);
	await s.admin.query("update hold set released_at = now(), released_by = $2 where id = $1", [treasury, owner]);
	assert.equal((await rows("select count(*)::int as n from hold"))[0].n, holds + 1, "a refused command places nothing");
});

test("L162: a stop of the entity or the portfolio asks the owner for the steps no process can take, once however many stops there are, and the last resume withdraws what is open and asks for the frozen card back", async () => {
	const acts = (r: Report) => r.yours;
	const matches = (r: Report, want: RegExp[], what: string) => (assert.equal(r.yours.length, want.length, `${what}: ${JSON.stringify(acts(r))}`), want.forEach((x, i) => assert.match(r.yours[i]!, x, what)));
	const [biz] = await rows("select name from business where entity = $1", [w.entity]);
	matches(printed(command("business", biz.name)), [], "a business's stop leaves the company's card and executor alone");
	const only = holdOf(printed(command("entity")));
	matches(printed(command()), [ACCESS], "a company with no card has none to freeze");
	printed(command("resume", only));
	await s.control.query("select append_event($1, 'card.limit_recorded', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [newId("event"), w.entity, { limit_cents: 5_000 }]);

	const first = printed(command("entity"));
	matches(first, [FREEZE, ACCESS], "both steps");
	const opened = await rows("select e.payload, o.deadline > now() as due from event e join owner_exception o on o.id = e.payload ->> 'owner_exception' where e.payload ? 'stop_step' and o.cleared_at is null order by e.seq");
	assert.deepEqual(opened.map((o) => [o.payload.stop_step, o.payload.page, o.due]), [["card", "https://app.mercury.com/", true], ["access", "https://portal.azure.com/", true]], "each names where it is done");
	const second = printed(command("portfolio"));
	matches(second, [FREEZE, ACCESS], "a second stop asks for nothing twice");
	printed(command("resume", holdOf(first)));
	matches(printed(command()), [FREEZE, ACCESS], "while the other stop is in force, both stay");
	const withdrawn = async () => (await rows("select count(*)::int as n from event where type = 'owner.exception_cleared' and payload ->> 'withdrawn' = 'true' and payload ? 'stop_step'"))[0].n as number;
	const before = await withdrawn();
	matches(printed(command("resume", holdOf(second))), [], "the last resume withdraws both, and asks for no card nobody froze");
	assert.equal(await withdrawn(), before + 2, "each withdrawal is on the log");

	const third = holdOf(printed(command("entity")));
	await clear("Freeze %");
	const back = printed(command("resume", third));
	matches(back, [BACK], "the owner who froze the card is asked to unfreeze it");
	matches(printed(command("entity")), [ACCESS, FREEZE].reverse(), "a new stop asks for the freeze again, and no longer for the unfreeze");
	const [stop] = printed(command()).stops.slice(-1);
	await clear("Freeze %");
	printed(command("resume", stop!.hold));
	await clear("Unfreeze %");
	const again = holdOf(printed(command("entity")));
	matches(printed(command("resume", again)), [], "a card the owner unfroze is not asked for again");
	for (const x of printed(command()).stops) printed(command("resume", x.hold));
});
