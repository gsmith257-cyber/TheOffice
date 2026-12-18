// The rehearsal's treasury policy (lead decision L10): the launch policy with a 7-day dispute window, so a venture can
// reach `financially_closed` inside a night of about 21 virtual days. policy.json is written from the launch file,
// never by hand, and policy.test.ts fails when the two drift.
//   node rehearsal/policy.ts --write
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DISPUTE_DAYS = 7;
const LAUNCH = new URL("../spec/treasury/policy.launch.json", import.meta.url);
export const FILE = new URL("./policy.json", import.meta.url);

export function rehearsalPolicy(): Record<string, unknown> {
	const launch = JSON.parse(readFileSync(LAUNCH, "utf8"));
	return { ...launch, holdbacks: { ...launch.holdbacks, dispute_days: DISPUTE_DAYS } };
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--write") writeFileSync(FILE, `${JSON.stringify(rehearsalPolicy(), null, "\t")}\n`);
