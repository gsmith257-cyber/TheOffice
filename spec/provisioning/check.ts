// Check the provisioning plan rules: the example launch plan passes, and each broken
// copy is refused for its own reason.   node spec/provisioning/check.ts
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accountReaders } from "../../packages/core/connector/account.ts";
import { BROKEN } from "./broken.ts";
import { checkPlan, runOrder, totals, type Limits, type Plan } from "./plan.ts";

// The example's data provider is a vendor the registry does not hold. The example assumes its connector manifest, with
// an account read, joined the registry before the plan, as a new vendor's must (lead decision L82, D1 a).
const EXAMPLE_READERS = ["data-api"];

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));
const operating = read("spec/policy/operating.launch.json");
const treasury = read("spec/treasury/policy.launch.json");
const limits: Limits = {
	forecast_horizon_months: treasury.forecast_horizon_months,
	max_owner_minutes_per_launch: operating.provisioning.max_owner_minutes_per_launch,
	self_hosted_idle_minutes_before_stop: operating.provisioning.self_hosted_idle_minutes_before_stop,
	self_hosted_security_patch_days: operating.provisioning.self_hosted_security_patch_days,
	account_readers: [...accountReaders(), ...EXAMPLE_READERS],
};
const example: Plan = read("spec/provisioning/example.json");
const gitlab: Plan = read("spec/provisioning/company-gitlab.json");

const errors: string[] = [];
const expect = (name: string, ok: boolean, detail = "") => {
	if (!ok) errors.push(`${name}${detail ? `: ${detail}` : ""}`);
};

// The example passes, in an order that respects every dependency, at the expected totals.
const clean = checkPlan(example, limits);
expect("the example plan passes", clean.length === 0, JSON.stringify(clean));
const order = runOrder(example) ?? [];
const pos = new Map(order.map((id, i) => [id, i]));
expect("run order respects dependencies", example.steps.every((s) => s.needs.every((n) => pos.get(n)! < pos.get(s.id)!)));
const t = totals(example, limits);
expect("committed at the horizon", t.committed_cents === 11058, String(t.committed_cents));
expect("owner minutes", t.owner_minutes === 25 && t.owner_exceptions === 2, JSON.stringify(t));

// The company's internal GitLab passes, and commits $93.18 for the VM and its disk at the horizon.
expect("the company GitLab plan passes", checkPlan(gitlab, limits).length === 0, JSON.stringify(checkPlan(gitlab, limits)));
expect("GitLab plan commitment", totals(gitlab, limits).committed_cents === 9498 && totals(gitlab, limits).owner_minutes === 10, JSON.stringify(totals(gitlab, limits)));

// Each broken copy (broken.ts) changes one thing and must be refused with its own code.
for (const b of BROKEN) {
	const p: Plan = structuredClone(b.base === "gitlab" ? gitlab : example);
	b.mutate(p);
	const got = checkPlan(p, limits).map((x) => x.code);
	expect(`refused: ${b.name}`, got.includes(b.code), `got [${got}], want ${b.code}`);
}

console.log(errors.length ? errors.join("\n") : `ok: both example plans pass, and ${BROKEN.length} broken plans are each refused for their own reason`);
process.exit(errors.length ? 1 : 0);
