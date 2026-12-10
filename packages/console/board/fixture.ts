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
	// The policy in force gains the operating policy's accountability and ticket sections, so the board marks pace.
	const now = (await w.s.admin.query("select document, version from policy_version where entity = $1 order by version desc limit 1", [w.entity])).rows[0];
	await w.s.admin.query("insert into policy_version values ($1, $2, $3, $4, 'fixture')", [newId("policy_version"), w.entity, now.version + 1, { ...now.document, accountability: operating.accountability, tickets: operating.tickets }]);
	const tasks = taskControl({ pool: w.s.control, registry: loadTaskTypes(), policy: operating.loop.ladder, review: async () => ({ reviewer: qa, accepted: true, reason: null }) });
	await tasks.sync();
	const d = delivery({ pool: w.s.control, tasks, policy: operating });
	const entity = w.entity as string;
	ok(await d.registerMetric({ name: "paying_customers", description: "Customers with a paid order in the month" }));
	ok(await d.registerMetric({ name: "refund_rate_bps", description: "Refunds as a share of orders, in basis points" }));

	const deadline = ago(-20 * DAY);
	const o = ok(
		await d.propose({
			entity, by: w.role.gm, level: "venture", department: null, business: biz, parent: null, statement: "Grow to 40 paying customers while refunds fall", deadline, at: ago(10 * DAY),
			key_results: [{ metric: "paying_customers", baseline: 12, target: 40, deadline }, { metric: "refund_rate_bps", baseline: 300, target: 150, deadline }],
		}),
	);
	ok(await d.approve({ entity, objective: o.objective, by: w.role.ceo, at: ago(10 * DAY) }));
	ok(await d.recordReading({ entity, business: biz, metric: "paying_customers", value: 23, as_of: ago(DAY) }));
	ok(await d.recordReading({ entity, business: biz, metric: "refund_rate_bps", value: 290, as_of: ago(DAY) }));
	const draft = ok(
		await d.propose({
			entity, by: w.role.gm, level: "venture", department: null, business: biz, parent: null, statement: "Launch the annual plan", deadline, at: ago(DAY),
			key_results: [{ metric: "paying_customers", baseline: 23, target: 30, deadline }],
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
