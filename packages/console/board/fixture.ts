// A venture with a month of delivery records, made through control (packages/control/delivery) on a console harness:
// two objectives' key results, one behind its pace line, an S1 that holds checkout with its P0 task, and tickets in
// every open column. `extra` adds that many more open S3 tickets, for the board's load test.
import { readFileSync } from "node:fs";
import { newId } from "../../core/ids.ts";
import { delivery } from "../../control/delivery/delivery.ts";
import { loadTaskTypes, REPO } from "../../control/tasks/load.ts";
import { taskControl } from "../../control/tasks/tasks.ts";
import type { Harness } from "../harness.ts";

const operating = JSON.parse(readFileSync(`${REPO}/spec/policy/operating.launch.json`, "utf8"));
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function ok<T>(r: T | { ok: false; reason: string; message: string }): T {
	if (r && typeof r === "object" && "ok" in r && r.ok === false) throw new Error(`refused: ${(r as { message: string }).message}`);
	return r as T;
}

export async function seed(w: Harness, extra = 0) {
	const [biz, other] = w.businesses as unknown as [string, string];
	const qa = newId("role");
	const gmOther = newId("role");
	await w.s.admin.query("insert into role values ($1, $2, 'qa'), ($3, $4, 'gm')", [qa, biz, gmOther, other]);
	const tasks = taskControl({
		pool: w.s.control,
		registry: loadTaskTypes(),
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		review: async () => ({ reviewer: qa, accepted: true, reason: null }),
		tz: "UTC",
		caps: { tasks_per_role_per_day: operating.loop.fan_out.tasks_per_role_per_day, open_tasks_per_role: operating.loop.wip.open_tasks_per_role },
	});
	await tasks.sync();
	const d = delivery({ pool: w.s.control, tasks, policy: operating });
	const entity = w.entity as string;
	ok(await d.registerMetric({ name: "venture.orders" }));
	ok(await d.registerMetric({ name: "venture.refund_rate_bps" }));

	const deadline = ago(-20 * DAY);
	const o = ok(
		await d.propose({
			entity, by: w.role.gm, level: "venture", department: null, business: biz, parent: null, statement: "Grow to 40 paying customers while refunds fall", deadline, at: ago(10 * DAY),
			key_results: [{ metric: "venture.orders", baseline: 12, target: 40, deadline }, { metric: "venture.refund_rate_bps", baseline: 300, target: 150, deadline }],
		}),
	);
	ok(await d.approve({ entity, objective: o.objective, by: w.role.ceo, at: ago(10 * DAY) }));
	// 35 paid orders in the last ten days, one refunded: control computes the readings from them, 35 orders and 285 bps.
	const con = newId("connector");
	await w.s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [con, biz]);
	for (let i = 0; i < 35; i++) {
		const sale = [con, `evt_fs${i}`, entity, biz, `ch_f${i}`, ago(2 * DAY + i * 6 * 3_600_000)];
		await w.s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.succeeded', $5, 4900, $6)", sale);
		if (i === 0) await w.s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.refunded', $5, 4900, $6)", [con, "evt_fr0", entity, biz, "ch_f0", ago(2 * DAY)]);
	}
	ok(await d.recordReading({ entity, business: biz, metric: "venture.orders", as_of: ago(DAY) }));
	ok(await d.recordReading({ entity, business: biz, metric: "venture.refund_rate_bps", as_of: ago(DAY) }));
	const draft = ok(
		await d.propose({
			entity, by: w.role.gm, level: "venture", department: null, business: biz, parent: null, statement: "Launch the annual plan", deadline, at: ago(DAY),
			key_results: [{ metric: "venture.orders", baseline: 35, target: 45, deadline }],
		}),
	);

	const file = (x: { by: string | null; severity: "S1" | "S2" | "S3" | "S4"; breaks?: ("checkout" | "customer_data" | "security")[]; summary: string; source: "synthetic_check" | "support_case" | "release_check"; at?: string; business?: string }) =>
		d.file({ entity, business: x.business ?? biz, by: x.by, kind: "bug", severity: x.severity, breaks: x.breaks ?? [], summary: x.summary, source: x.source, found_by: `${x.source.replace("_", " ")}: ${x.summary.slice(0, 40)}`, evidence: { seen: "fixture" }, key_result: null, at: x.at ?? ago(DAY) }).then(ok);
	const at = ago(DAY / 2);
	const s1 = await file({ by: null, severity: "S1", breaks: ["checkout"], summary: "Checkout returns a 500 for annual plans", source: "synthetic_check", at: ago(DAY / 12) });
	const s4 = await file({ by: qa, severity: "S4", summary: "Footer link underline sits too low", source: "release_check" });
	const hostile = await file({ by: qa, severity: "S3", summary: '<img src=x onerror=alert(1)> breaks the "pricing" table & more', source: "release_check" });
	ok(await d.triage({ entity, ticket: hostile.ticket, by: qa, severity: "S3", breaks: [], owner: w.role.worker, at }));
	const s2 = await file({ by: w.role.gm, severity: "S2", summary: "Receipt email shows the wrong plan", source: "support_case", at: ago(3 * DAY) });
	ok(await d.triage({ entity, ticket: s2.ticket, by: qa, severity: "S2", breaks: [], owner: w.role.worker, at }));
	ok(await d.claim({ entity, ticket: s2.ticket, by: w.role.worker, at }));
	const review = await file({ by: qa, severity: "S3", summary: "Download page is slow on mobile", source: "release_check" });
	ok(await d.triage({ entity, ticket: review.ticket, by: qa, severity: "S3", breaks: [], owner: w.role.worker, at }));
	ok(await d.claim({ entity, ticket: review.ticket, by: w.role.worker, at }));
	ok(await d.openReview({ entity, ticket: review.ticket, by: w.role.worker, pull_request: "PR 112", at }));
	const verifying = await file({ by: qa, severity: "S2", summary: "Coupon field rejects valid codes", source: "release_check" });
	ok(await d.triage({ entity, ticket: verifying.ticket, by: qa, severity: "S2", breaks: [], owner: w.role.worker, at }));
	ok(await d.claim({ entity, ticket: verifying.ticket, by: w.role.worker, at }));
	ok(await d.openReview({ entity, ticket: verifying.ticket, by: w.role.worker, pull_request: "PR 113", at }));
	ok(await d.ship({ entity, ticket: verifying.ticket, release: "2026.12.1", at }));
	const away = await file({ by: gmOther, severity: "S2", summary: "Playlist export drops the last track", source: "support_case", business: other });
	for (let i = 0; i < extra; i++) await file({ by: qa, severity: "S3", summary: `Load-test ticket ${i + 1}: a minor function is broken`, source: "release_check", at: ago(DAY + i * 60_000) });
	return { d, qa, gmOther, biz, other, objective: o.objective, draft: draft.objective, tickets: { s1, s4, hostile, s2, review, verifying, away } };
}
export type Seeded = Awaited<ReturnType<typeof seed>>;
