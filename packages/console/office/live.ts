// Build plan PR-16, Live: Playwright drives the office in Chromium while a fixture event stream replays through
// append_event(). It takes screenshots of the map and the table at 1280 and 390 pixels wide, walks every desk and
// timeline row by keyboard alone, and checks that a baton travels only for a handoff event, and not at all under
// reduced motion, and saves the rendered page for the design detector. Last, it expires the owner's session with the
// harness clock and checks that the page says so and stops polling. It runs on a throwaway database with the fake
// Entra tenant, so no tenant or credential is involved.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/office/live.ts [screenshot folder]
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { chromium, type Page, type Route } from "playwright-core";
import { type BusinessId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import { harness } from "../harness.ts";
import { appender, officePage, pageErrors, until } from "./browser.ts";

const shots = process.argv[2] ?? join(tmpdir(), "office-live");
mkdirSync(shots, { recursive: true });
const log: string[] = [];
const step = (s: string) => {
	log.push(s);
	console.log(s);
};

const w = await harness("office_live");
const url = new URL(w.s.url);
url.username = "office_runner";
const runner = new pg.Pool({ connectionString: url.toString(), max: 2 });
const append = appender(w, runner);
const browser = await chromium.launch();
try {
	const [ledger, quiet] = w.businesses as [BusinessId, BusinessId];
	const role = async (name: string, business: BusinessId | null) => {
		const id = newId("role") as RoleId;
		await w.s.admin.query("insert into role values ($1, $2, $3)", [id, business, name]);
		return id;
	};
	const r = { gm: w.role.gm, worker: w.role.worker, ceo: w.role.ceo, controller: w.role.controller, support: await role("support", ledger), gm2: await role("gm", quiet), designer: await role("designer", quiet), research: await role("research-lead", null), compliance: await role("compliance", null) };
	const task = async (type: string, owner: RoleId, business: BusinessId | null) => {
		const id = newId("task") as TaskId;
		const tty = (await w.s.admin.query("insert into task_type (id, name, automation_level) values ($1, $2, 'manual') on conflict (name) do update set name = excluded.name returning id", [newId("task_type"), type])).rows[0].id;
		await w.s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '30 hours')", [id, business, tty, owner]);
		await append("task.created", id, owner, business);
		return id;
	};
	// The morning before the replay: work already on the floors.
	const review = await task("venture.daily_review", r.gm, ledger);
	await append("task.claimed", review, r.gm, ledger);
	await append("agent_run.started", review, r.gm, ledger);
	const reply = await task("support.reply", r.support, ledger);
	await append("task.claimed", reply, r.support, ledger);
	await append("task.waiting", reply, r.support, ledger);
	const pricing = await task("pricing.experiment", r.gm2, quiet);
	await append("task.claimed", pricing, r.gm2, quiet);
	const landing = await task("design.landing_refresh", r.designer, quiet);
	await task("research.weekly_review", r.research, null);
	const close = await task("finance.monthly_close", r.controller, null);
	await append("task.claimed", close, r.controller, null);
	await append("agent_run.started", close, r.controller, null);
	await task("compliance.refund_policy", r.compliance, null);
	await task("capital.memo", r.ceo, null);

	const wide = await officePage(browser, w.base, { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
	const animated = (p: Page) => p.evaluate<string>(`document.getElementById("office").dataset.animated ?? ""`);
	const animatedHas = (event: string) => `(document.getElementById("office").dataset.animated ?? "").split(" ").includes(${JSON.stringify(event)})`;
	await wide.screenshot({ path: join(shots, "01-map-1280-before.png"), fullPage: true });
	step(`1280: the office shows ${await wide.locator("#office-building a[data-desk]").count()} desks and ${await wide.locator("#office-timeline tr[data-task]").count()} timeline rows`);

	// The replay: a handoff from the GM to the worker, then work that moves without a handoff.
	await append("task.claimed", review, r.worker, ledger);
	const handed = (await w.s.admin.query("select id from event where type = 'task.claimed' and correlation = $1 order by seq desc limit 1", [review])).rows[0].id;
	await until(wide, animatedHas(handed), 5000);
	await until(wide, `document.querySelector(".baton") !== null`, 2000);
	await wide.waitForTimeout(250);
	await wide.screenshot({ path: join(shots, "02-map-1280-handoff.png"), fullPage: false });
	step(`handoff ${handed} animated: the baton travelled from the GM's desk to the worker's`);
	// Mark a row and a desk the next events leave alone, and the row they change, and put keyboard focus on that row.
	await wide.evaluate(`(() => {
		document.querySelector('#office-timeline tr[data-task="${reply}"]').kept = true;
		document.querySelector('#office-building li[data-key$="/${r.research}"]').kept = true;
		document.querySelector('#office-timeline tr[data-task="${close}"]').kept = true;
		return true;
	})()`);
	await wide.locator(`#row-${close}`).focus();
	await append("agent_run.finished", review, r.gm, ledger);
	await append("agent_run.started", review, r.worker, ledger);
	await append("task.claimed", landing, r.designer, quiet);
	await append("cycle.missed", null, null, quiet, { cycle: "venture.daily_review" });
	await append("task.waiting", close, r.controller, null);
	await append("task.done", pricing, r.gm2, quiet);
	await wide.waitForTimeout(1500);
	assert.equal(await animated(wide), handed, "events that are not handoffs animate nothing");
	assert.equal(await wide.locator(`[data-task="${pricing}"]`).count(), 0, "the ended task's row and chip are gone");
	step("six more events, none a handoff: nothing else animated, and the ended task left the map and the table");
	// The page patched only what changed: the untouched row and desk are the same elements, the changed row is a new
	// one, and keyboard focus stayed on its link. It shows what a fresh load shows, row for row and desk for desk.
	assert.deepEqual(
		await wide.evaluate(`[document.querySelector('#office-timeline tr[data-task="${reply}"]').kept, document.querySelector('#office-building li[data-key$="/${r.research}"]').kept, document.querySelector('#office-timeline tr[data-task="${close}"]').kept ?? false, document.activeElement.id]`),
		[true, true, false, `row-${close}`],
	);
	const shape = `JSON.stringify({
		cursor: document.getElementById("office").dataset.cursor,
		counts: document.getElementById("office-counts").textContent,
		rows: [...document.querySelectorAll("#office-timeline tr[data-key]")].map((x) => [x.dataset.key, x.className, x.textContent]),
		desks: [...document.querySelectorAll("#office-building li.desk")].map((x) => [x.dataset.key, x.className.replace(" received", ""), x.querySelector("a").getAttribute("aria-label"), [...x.querySelectorAll("li.chip")].map((c) => c.dataset.key + " " + c.className)]),
	})`;
	const fresh = await officePage(browser, w.base, { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
	assert.equal(await wide.evaluate<string>(shape), await fresh.evaluate<string>(shape), "the patched page shows what a fresh load shows");
	await fresh.close();
	step("the patches kept the untouched row and desk, replaced the changed row with focus kept on it, and match a fresh load");
	await wide.screenshot({ path: join(shots, "03-map-1280-after.png"), fullPage: true });
	await wide.locator("#office-timeline").screenshot({ path: join(shots, "04-table-1280.png") });

	// Keyboard alone: Tab reaches every desk and every timeline row, Enter opens it, arrows move between desks.
	const ids = await wide.evaluate<string[]>(`[...document.querySelectorAll("#office-building a[data-desk], #office-timeline a[data-desk]")].map((a) => a.id)`);
	await wide.goto(`${w.base}/office`);
	const reached = new Set<string>();
	for (let i = 0; i < 80 && reached.size < ids.length; i++) {
		await wide.keyboard.press("Tab");
		const id = await wide.evaluate<string>("document.activeElement.id");
		if (ids.includes(id)) reached.add(id);
	}
	assert.deepEqual([...ids].filter((x) => !reached.has(x)), [], "every desk and timeline row takes focus by Tab");
	step(`Tab reached all ${ids.length} desks and timeline rows`);
	for (const id of ids) {
		await wide.locator(`#${id}`).focus();
		await wide.keyboard.press("Enter");
		const desk = await wide.evaluate<string>(`document.getElementById("${id}").dataset.desk`);
		const d = JSON.stringify(desk);
		await until(wide, `document.getElementById("office").dataset.desk === ${d} && document.activeElement.id === "desk-title" && document.querySelector('#office-building a[aria-current="true"]')?.dataset.desk === ${d}`, 5000);
		step(`Enter on ${id}: the panel shows ${await wide.evaluate<string>(`document.getElementById("desk-title").textContent`)}, focus on its heading`);
	}
	const first = ids[0] as string;
	await wide.locator(`#${first}`).focus();
	await wide.keyboard.press("ArrowRight");
	const second = await wide.evaluate<string>("document.activeElement.id");
	await wide.keyboard.press("End");
	const last = await wide.evaluate<string>("document.activeElement.id");
	await wide.keyboard.press("Home");
	assert.equal(await wide.evaluate<string>("document.activeElement.id"), first);
	assert.notEqual(second, first);
	step(`Arrow keys: ${first} -> ${second}; End -> ${last}; Home -> ${first}`);
	await wide.screenshot({ path: join(shots, "05-desk-1280.png"), fullPage: false });
	// The rendered page, with a desk open, for the design detector.
	writeFileSync(join(shots, "office-1280.html"), await wide.evaluate<string>("document.documentElement.outerHTML"));
	// Polls keep the open desk: the panel does not fall back to the empty one.
	const open = await wide.evaluate<string>(`document.getElementById("desk-title").textContent`);
	await wide.waitForTimeout(1200);
	assert.equal(await wide.evaluate<string>(`document.getElementById("desk-title").textContent`), open, "the panel keeps its desk across polls");

	// A hostile task type is handed over: the baton and the announcement carry it as text, never as markup.
	const HOSTILE = `<img src=x onerror="window.__xss=1">.hostile`;
	await wide.evaluate(`(() => {
		window.batons = [];
		new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.classList?.contains("baton")) window.batons.push({ text: n.textContent, elements: n.childElementCount }); }).observe(document.body, { childList: true });
		return true;
	})()`);
	const hostile = await task(HOSTILE, r.gm, ledger);
	await append("task.claimed", hostile, r.gm, ledger);
	// A baton travels from a desk the page shows, so the GM's desk shows the task before the worker claims it.
	await until(wide, `!!document.querySelector('#office-building [data-task="${hostile}"]')`, 5000);
	await append("task.claimed", hostile, r.worker, ledger);
	const hostileHandoff = (await w.s.admin.query("select id from event where type = 'task.claimed' and correlation = $1 order by seq desc limit 1", [hostile])).rows[0].id;
	await until(wide, animatedHas(hostileHandoff), 5000);
	assert.deepEqual(await wide.evaluate("window.batons"), [{ text: HOSTILE, elements: 0 }], "the baton carries the handed task's type as text");
	const announced = await wide.evaluate(`(() => { const a = document.getElementById("office-announce"); return { text: a.textContent, elements: a.childElementCount }; })()`);
	assert.deepEqual(announced, { text: `${HOSTILE} handed from GM to Worker`, elements: 0 }, "the announcement is text");
	assert.equal(await wide.evaluate("window.__xss ?? 0"), 0);
	step("a hostile task type handed over: the baton and the announcement show it as text");

	// A long task type with no break in it, on a desk, a row and a handoff, wraps where it must: the page never scrolls
	// sideways.
	const LONG = `venture.${"unbroken_".repeat(22)}type`;
	const long = await task(LONG, r.gm, ledger);
	await append("task.claimed", long, r.gm, ledger);
	await until(wide, `!!document.querySelector('#office-building [data-task="${long}"]')`, 5000);
	await append("task.claimed", long, r.worker, ledger);
	await until(wide, `!!document.querySelector('#office-handoffs [data-task="${long}"]')`, 5000);
	const sideways = `document.documentElement.scrollWidth - document.documentElement.clientWidth`;
	assert.equal(await wide.evaluate<number>(sideways), 0, "a long task type does not widen the page at 1280");
	// Only the Task cell gives way. No other cell splits a word across two lines, and every State pill is one line tall.
	const split = `(() => {
		const lines = (r) => r.getClientRects().length;
		const words = [];
		for (const td of document.querySelectorAll('#office-timeline td:not([data-label="Task"])')) {
			const walk = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
			for (let n = walk.nextNode(); n; n = walk.nextNode())
				for (const m of n.data.matchAll(/\\S+/g)) {
					const r = document.createRange();
					r.setStart(n, m.index);
					r.setEnd(n, m.index + m[0].length);
					if (lines(r) > 1) words.push(m[0]);
				}
		}
		const pills = [...document.querySelectorAll("#office-timeline .pill")].filter((x) => { const r = document.createRange(); r.selectNodeContents(x); return lines(r) !== 1; }).map((x) => x.textContent);
		return { words, pills };
	})()`;
	await until(wide, `!document.querySelector(".baton")`, 5000);
	await wide.locator("#office-timeline").screenshot({ path: join(shots, "05-table-1280-long-type.png") });
	assert.deepEqual(await wide.evaluate(split), { words: [], pills: [] }, "at 1280 only the Task cell splits a word, and every State pill is one line tall");
	step(`a ${LONG.length}-character task type with no break: no sideways scroll at 1280, no word split outside the Task cell, every State pill on one line`);

	// Polls fail while five tasks pass from the GM to the worker. When a poll gets through, the page moves the batons of
	// the last three and announces all five.
	const five: TaskId[] = [];
	for (let i = 0; i < 5; i++) {
		const t = await task(`venture.batch_${i}`, r.gm, ledger);
		await append("task.claimed", t, r.gm, ledger);
		five.push(t);
	}
	await until(wide, `${JSON.stringify(five)}.every((t) => document.querySelector('#office-building [data-task="' + t + '"]'))`, 5000);
	await wide.evaluate("(() => { window.batons = []; return true; })()");
	await wide.route("**/office/live*", (q) => q.abort("failed"));
	await wide.waitForTimeout(600);
	for (const t of five) await append("task.claimed", t, r.worker, ledger);
	await wide.unroute("**/office/live*");
	const fifth = (await w.s.admin.query("select id from event where type = 'task.claimed' and correlation = $1 order by seq desc limit 1", [five[4]])).rows[0].id;
	await until(wide, animatedHas(fifth), 5000);
	assert.equal(await wide.evaluate<number>("window.batons.length"), 3, "three batons for five handoffs in one answer");
	assert.equal(await wide.evaluate<string>(`document.getElementById("office-announce").textContent`), "5 handoffs. The latest: venture.batch_4 handed from GM to Worker");
	step("five handoffs in one answer: three batons, and the live region announces all five");

	// Phone width, and reduced motion: the handoff marks the desk and is announced, and no baton travels.
	const phone = await officePage(browser, w.base, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, reducedMotion: "reduce", isMobile: true, hasTouch: true });
	await phone.screenshot({ path: join(shots, "06-map-390.png"), fullPage: true });
	assert.equal(await phone.evaluate<number>(sideways), 0, "the long task type does not widen the page at 390");
	assert.equal(await phone.evaluate<number>(`[...document.querySelectorAll("#office-timeline td")].filter((td) => getComputedStyle(td, "::before").content === "none").length`), 0, "at 390 every timeline cell shows its column's name");
	await phone.evaluate(`new MutationObserver(() => { if (document.querySelector(".baton")) window.batonSeen = true; }).observe(document.body, { childList: true })`);
	await append("task.claimed", close, r.ceo, null);
	const second_handoff = (await w.s.admin.query("select id from event where type = 'task.claimed' and correlation = $1 order by seq desc limit 1", [close])).rows[0].id;
	await until(phone, animatedHas(second_handoff), 5000);
	assert.equal(await phone.evaluate<boolean>("window.batonSeen === true"), false, "no baton travels under reduced motion");
	assert.match(await phone.evaluate<string>(`document.getElementById("office-announce").textContent`), /finance\.monthly_close handed from Controller to CEO/);
	step("390, reduced motion: the handoff is announced and the CEO's desk marked, with no baton");
	await phone.locator("#office-timeline").screenshot({ path: join(shots, "07-table-390.png") });

	// /office/live answers something other than the office for a while, on a fresh page each time. An answer that says
	// the session ended stops polling for good, and the page says so. A failure that can pass keeps the page polling
	// without a script error, and the page shows the next event once the poll gets through.
	const SIGNED_OUT = "Signed out. Reload to sign in.";
	const answers: [string, "stops" | "polls", (q: Route) => Promise<void>][] = [
		["a 401", "stops", (q) => q.fulfill({ status: 401, contentType: "text/plain", body: "sign in first" })],
		["a 200 HTML page", "stops", (q) => q.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><title>Sign in</title>" })],
		["a 503", "polls", (q) => q.fulfill({ status: 503, contentType: "application/json", body: "{}" })],
		["a 502 HTML page", "polls", (q) => q.fulfill({ status: 502, contentType: "text/html", body: "<html>bad gateway</html>" })],
		["a network error", "polls", (q) => q.abort("failed")],
		["a broken JSON body", "polls", (q) => q.fulfill({ status: 200, contentType: "application/json", body: "{not json" })],
	];
	for (const [label, expect, answer] of answers) {
		const p = await officePage(browser, w.base, { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
		let polls = 0;
		p.on("request", (q) => {
			if (q.url().includes("/office/live")) polls++;
		});
		const errors = pageErrors.length;
		const said = () => p.evaluate<string[]>(`["office-status", "office-announce"].map((id) => document.getElementById(id).textContent)`);
		await p.route("**/office/live*", answer);
		await p.waitForTimeout(1200);
		const during = polls;
		await p.unroute("**/office/live*");
		const next = await task("venture.next_answer", r.gm, ledger);
		const shows = `!!document.querySelector('#office-timeline tr[data-task="${next}"]')`;
		if (expect === "stops") {
			await p.waitForTimeout(1200);
			assert.deepEqual(await said(), [SIGNED_OUT, SIGNED_OUT], `${label}: the status line and the live region say so`);
			assert.equal(polls, during, `${label}: no poll once the page is signed out`);
			assert.equal(await p.evaluate<boolean>(shows), false, `${label}: the page does not show the next event`);
			step(`${label} from /office/live: the page says it is signed out and stopped polling after ${during} poll`);
		} else {
			assert.ok(during >= 2, `${label}: the page keeps polling (${during} polls in 1.2 s)`);
			await until(p, shows, 5000);
			assert.notEqual((await said())[0], SIGNED_OUT, `${label}: the page is still signed in`);
			step(`${label} from /office/live: the page kept polling with no script error, and showed the next event`);
		}
		assert.deepEqual(pageErrors.slice(errors), [], `${label}: no script error`);
		await p.close();
	}

	// The owner's session ends while the page is open: the page stops asking for updates and says so.
	let polls = 0;
	wide.on("request", (q) => {
		if (q.url().includes("/office/live")) polls++;
	});
	w.skew(8 * 3_600_000 + 1000);
	await until(wide, `document.getElementById("office-status").textContent === "Signed out. Reload to sign in."`, 5000);
	const asked = polls;
	await wide.waitForTimeout(1500);
	assert.equal(polls, asked, "no poll after the page says it is signed out");
	await wide.screenshot({ path: join(shots, "08-signed-out-1280.png"), fullPage: false });
	w.skew(0);
	step("session expired: the page says it is signed out and stops polling");
	assert.deepEqual(pageErrors, []);
	writeFileSync(join(shots, "walkthrough.log"), `${log.join("\n")}\n`);
	console.log(`screenshots and walkthrough.log in ${shots}`);
} finally {
	await browser.close();
	await runner.end();
	await w.close();
}
