// The dead-man's switch template (infra/deadman/main.json) against the operating policy and the heartbeat writer: the
// windows, the evaluation frequency, the heartbeat names, and a writer only control's identity holds.
//   node --test packages/control/loop/deadman.unit.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HEARTBEATS } from "./heartbeat.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
type Resource = { type: string; name: string; properties: Record<string, unknown> };
const template = JSON.parse(readFileSync(new URL("../../../infra/deadman/main.json", import.meta.url), "utf8")) as {
	metadata: { price: string };
	variables: Record<string, string>;
	resources: Resource[];
};
const one = (type: string): Resource => {
	const rs = template.resources.filter((r) => r.type === type);
	assert.equal(rs.length, 1, type);
	return rs[0] as Resource;
};
// ISO 8601 durations of days, hours and minutes, as the rule's fields hold them.
const minutes = (d: string): number => {
	const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(d);
	assert.ok(m, d);
	return Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
};

test("the alert reads each heartbeat with its policy window, every watchdog interval", () => {
	const rule = one("Microsoft.Insights/scheduledQueryRules").properties as Record<string, unknown>;
	assert.equal(minutes(String(rule.evaluationFrequency)), operating.loop.watchdog_interval_minutes);
	const beats = /datatable\(beat: string, hours: int\) \[([^\]]*)\]/.exec(template.variables.query ?? "");
	assert.ok(beats, "the query names its heartbeats in a datatable");
	const pairs = JSON.parse(`[${beats[1]}]`) as (string | number)[];
	const windows = Object.fromEntries(pairs.flatMap((v, i) => (i % 2 === 0 ? [[v, pairs[i + 1]]] : [])));
	assert.deepEqual(windows, { watchdog: operating.loop.deadman_heartbeat_hours, "daily-report": operating.loop.deadman_daily_report_hours });
	assert.deepEqual(Object.keys(windows), [...HEARTBEATS], "the writer and the alert name the same blobs");
	// The query must see back to the longest window, and Learn caps the override at two days.
	const range = minutes(String(rule.overrideQueryTimeRange));
	assert.ok(range >= Math.max(...Object.values(windows).map(Number)) * 60, "the query time range covers every window");
	assert.ok(range <= 2 * 1440);
	assert.equal(rule.autoMitigate, true);
	assert.match(template.variables.query ?? "", /where container == "heartbeats"/);
});

test("only an Entra identity with a role on the heartbeat container can write a heartbeat, and the switch is locked", () => {
	const account = one("Microsoft.Storage/storageAccounts").properties;
	assert.equal(account.allowSharedKeyAccess, false);
	assert.equal(account.allowBlobPublicAccess, false);
	const grant = one("Microsoft.Authorization/roleAssignments") as Resource & { scope: string };
	assert.match(grant.scope, /\/blobServices\/default\/containers\/\{1\}'/, "the role is on the container, not the account");
	assert.equal(one("Microsoft.Authorization/locks").properties.level, "CanNotDelete");
	assert.equal(one("Microsoft.Insights/actionGroups").properties.enabled, true);
	assert.deepEqual((one("Microsoft.Insights/diagnosticSettings").properties.logs as unknown[]).length, 1);
});

test("the template records its price with the date it was read", () => {
	assert.match(template.metadata.price, /read \d{1,2} [A-Z][a-z]+ \d{4}/);
	assert.match(template.metadata.price, /0\.50 a month/);
});
