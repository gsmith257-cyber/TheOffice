import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails } from "../mutants.ts";

const run = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "../../..");
const tests = readdirSync(here).filter((f) => f.endsWith(".test.ts"));

type Mutation = [name: string, file: "treasury.ts" | "policy.ts", from: string, to: string];

const loose = "!(Number.isInteger(e.amount) && e.amount > 0)";

const mutations: Mutation[] = [
	["cent residuals go to pilot", "treasury.ts", "env.unallocated += gap - given;", "env.pilot += gap - given;"],
	["the reserve share rounds down", "treasury.ts", "ceilDiv(Math.max(cleared, 0)", "Math.floor(Math.max(cleared, 0)"],
	["shrink runs in reverse order", "treasury.ts", "for (const c of p.shrink_order) {", "for (const c of [...p.shrink_order].reverse()) {"],
	["replayed events apply again", "treasury.ts", "if (s0.seen.has(e.id)) return", "if (false) return"],
	["an under-run is not returned", "treasury.ts", "(r.amount - actual)", "0"],
	["ceilings never record use", "treasury.ts", "used: cents(x.used + delta)", "used: x.used"],
	["cuts are never restored", "treasury.ts", "const back = Math.min(cuts[c], gap);", "const back = 0;"],
	["receipts do not raise the reserve", "treasury.ts", "reserveShare: cents(Math.max(s.reserveShare, shareOf(cleared, p)))", "reserveShare: s.reserveShare"],
	["settlement lowers the reserve", "treasury.ts", "cleared: cents(s.cleared - actual),", "cleared: cents(s.cleared - actual), reserveShare: shareOf(s.cleared - actual, p),"],
	["limits follow live free cash", "treasury.ts", "Math.floor((s.limitBasis * l.share_of_free_cash_bps)", "Math.floor((freeCash(s, p) * l.share_of_free_cash_bps)"],
	["no velocity cap", "treasury.ts", "agentVelocity(s, p, e.at) + e.amount > p.velocity_cap.max_cents", "false"],
	["recheck ignores missing cash", "treasury.ts", "if (s.cleared < committed(s)) return", "if (false) return"],
	["owner spend counts toward the agent velocity cap", "treasury.ts", 'x.approver !== "owner" && within', "within"],
	[
		"a release keeps the money out of its envelope",
		"treasury.ts",
		'const actual = e.type === "reservation.settled" ? e.amount : 0;',
		'const actual = e.type === "reservation.settled" ? e.amount : r.amount;',
	],
	[
		"a release leaves its ceilings used",
		"treasury.ts",
		"ceilings: moveCeilings(s.ceilings, r.ceilings, actual - r.amount),",
		'ceilings: e.type === "reservation.released" ? s.ceilings : moveCeilings(s.ceilings, r.ceilings, actual - r.amount),',
	],
	["paying an obligation leaves cleared cash unchanged", "treasury.ts", 'cleared: cents(s.cleared - (e.type === "obligation.paid" ? e.amount : 0))', "cleared: s.cleared"],
	["no duplicate reservation check", "treasury.ts", 'if (s.reservations.has(e.reservation)) return reject("duplicate_reservation");', ""],
	["no amount check on requests", "treasury.ts", 'if (!isAmount(e.amount)) return reject("invalid_amount");\n\t\t\tif (new Set', "if (new Set"],
	["a payment amount is not checked", "treasury.ts", 'if (e.type === "obligation.paid" && !isAmount(e.amount)) return reject("invalid_amount");', ""],
	["a settlement amount is not checked", "treasury.ts", 'if (e.type === "reservation.settled" && !isAmount(e.amount)) return reject("invalid_amount");', ""],
	["amounts need not be safe integers", "treasury.ts", "whole(n) && n > 0", "Number.isInteger(n) && n > 0"],
	["a zero deposit is accepted", "treasury.ts", 'case "deposit.cleared": {\n\t\t\tif (!isAmount(e.amount))', 'case "deposit.cleared": {\n\t\t\tif (!whole(e.amount) || e.amount < 0)'],
	["a ceiling limit need not be a safe integer", "treasury.ts", "if (!whole(e.limit)", "if (!Number.isInteger(e.limit)"],
	["a request amount need not be a safe integer", "treasury.ts", 'if (!isAmount(e.amount)) return reject("invalid_amount");\n\t\t\tif (new Set', `if (${loose}) return reject("invalid_amount");\n\t\t\tif (new Set`],
	["a settlement amount need not be a safe integer", "treasury.ts", 'e.type === "reservation.settled" && !isAmount(e.amount)', `e.type === "reservation.settled" && ${loose}`],
	["a payment amount need not be a safe integer", "treasury.ts", 'e.type === "obligation.paid" && !isAmount(e.amount)', `e.type === "obligation.paid" && ${loose}`],
	["an unmatched debit need not be a safe integer", "treasury.ts", 'case "debit.unmatched":\n\t\t\tif (!isAmount(e.amount))', `case "debit.unmatched":\n\t\t\tif (${loose})`],
	["an obligation need not be a safe integer", "treasury.ts", 'case "obligation.opened":\n\t\t\tif (!isAmount(e.amount))', `case "obligation.opened":\n\t\t\tif (${loose})`],
	["a suspense item need not be a safe integer", "treasury.ts", 'case "suspense.opened":\n\t\t\tif (!isAmount(e.amount))', `case "suspense.opened":\n\t\t\tif (${loose})`],
	["a move need not be a safe integer", "treasury.ts", "if (!isAmount(e.amount) || e.from === e.to)", `if (${loose} || e.from === e.to)`],
	["a zero ceiling limit is refused", "treasury.ts", "e.limit < 0) return reject", "e.limit <= 0) return reject"],
	["a zero move between envelopes is accepted", "treasury.ts", "if (!isAmount(e.amount) || e.from === e.to)", "if (!(whole(e.amount) && e.amount >= 0) || e.from === e.to)"],
	["a ceiling named twice is accepted", "treasury.ts", 'if (new Set(e.ceilings).size !== e.ceilings.length) return reject("duplicate_ceiling");', ""],
	[
		"the ceiling list is checked after the duplicate id",
		"treasury.ts",
		'if (new Set(e.ceilings).size !== e.ceilings.length) return reject("duplicate_ceiling");\n\t\t\tif (s.reservations.has(e.reservation)) return reject("duplicate_reservation");',
		'if (s.reservations.has(e.reservation)) return reject("duplicate_reservation");\n\t\t\tif (new Set(e.ceilings).size !== e.ceilings.length) return reject("duplicate_ceiling");',
	],
	["recheck ignores a stale feed", "treasury.ts", 'if (!feedIsFresh(s, p, at)) return "stale_feed";', ""],
	["recheck ignores a closed reservation", "treasury.ts", 'if (!s.reservations.has(reservation)) return "unknown_reservation";', ""],
	["a negative ceiling limit is accepted", "treasury.ts", 'if (!whole(e.limit) || e.limit < 0) return reject("invalid_amount");', ""],
	[
		"velocity is checked before the approver limit",
		"treasury.ts",
		'if (roleLimits(s, p)[e.approver] < aggregate) return reject("exceeds_approver_limit");\n\t\t\tif (e.approver !== "owner" && agentVelocity(s, p, e.at) + e.amount > p.velocity_cap.max_cents) return reject("velocity_cap");',
		'if (e.approver !== "owner" && agentVelocity(s, p, e.at) + e.amount > p.velocity_cap.max_cents) return reject("velocity_cap");\n\t\t\tif (roleLimits(s, p)[e.approver] < aggregate) return reject("exceeds_approver_limit");',
	],
	[
		"the feed is checked after the envelope",
		"treasury.ts",
		'if (!feedIsFresh(s, p, e.at)) return reject("stale_feed");\n\t\t\tif (s.suspense.size > 0) return reject("open_suspense");\n\t\t\tif (s.envelopes[e.category] < e.amount) return reject("category_exhausted");',
		'if (s.suspense.size > 0) return reject("open_suspense");\n\t\t\tif (s.envelopes[e.category] < e.amount) return reject("category_exhausted");\n\t\t\tif (!feedIsFresh(s, p, e.at)) return reject("stale_feed");',
	],
	["standing approvals skip the velocity cap", "treasury.ts", 'if (e.approver !== "owner" && agentVelocity', 'if (e.approver !== "owner" && e.approver !== "standing" && agentVelocity'],
	["requests ignore open suspense", "treasury.ts", 'return reject("stale_feed");\n\t\t\tif (s.suspense.size > 0) return reject("open_suspense");', 'return reject("stale_feed");'],
	["a review ignores open suspense", "treasury.ts", 'until suspense is empty.\n\t\t\tif (s.suspense.size > 0) return reject("open_suspense");', "until suspense is empty."],
	["recheck ignores open suspense", "treasury.ts", 'if (s.suspense.size > 0) return "open_suspense";', ""],
	["suspense clears an item that is not open", "treasury.ts", 'if (!s.suspense.has(e.item)) return reject("unknown_suspense");', ""],
	["routing ignores inactive roles and the requester", "treasury.ts", "(active.includes(r) && r !== req.requester)", "true"],
	["policy shares are not summed", "policy.ts", "if (sum(CATEGORIES.map((c) => shares[c])) !== 10_000) errors.push", "if (false) errors.push"],
	["the shrink order is not checked", "policy.ts", "if (order.length !== CATEGORIES.length || !CATEGORIES.every((c) => order.includes(c)))", "if (false)"],
	["role limits are not checked for order", "policy.ts", "if (a.share_of_free_cash_bps > b.share_of_free_cash_bps || a.max_cents > b.max_cents)", "if (false)"],
	["a move leaves the source envelope full", "treasury.ts", "[e.from]: cents(s.envelopes[e.from] - e.amount),", "[e.from]: s.envelopes[e.from],"],
	["anyone may move authority between envelopes", "treasury.ts", 'if (e.approver !== "ceo" && e.approver !== "owner") return reject("invalid_allocator");', ""],
	["the velocity window excludes its last instant", "treasury.ts", "within(x, at, p.velocity_cap.window_hours)", "hoursBetween(x.at, at) < p.velocity_cap.window_hours"],
	["the velocity window is one hour short", "treasury.ts", "within(x, at, p.velocity_cap.window_hours)", "within(x, at, p.velocity_cap.window_hours - 1)"],
	["the related-spend window is one hour short", "treasury.ts", "within(x, at, p.related_spend_window_hours)", "within(x, at, p.related_spend_window_hours - 1)"],
	["related spend ignores its window", "treasury.ts", " && within(x, at, p.related_spend_window_hours)", ""],
	["company reservations never relate to each other", "treasury.ts", "x.business === business && x.vendor", "x.business === business && business !== null && x.vendor"],
	["company spend relates to every venture's", "treasury.ts", "x.business === business && x.vendor", "(x.business === business || x.business === null || business === null) && x.vendor"],
	["a feed exactly at its maximum age is stale", "treasury.ts", "hoursBetween(s.feedAsOf, at) <= p.bank_feed_max_age_hours", "hoursBetween(s.feedAsOf, at) < p.bank_feed_max_age_hours"],
	["routing needs a limit above the aggregate", "treasury.ts", "limits[r] >= aggregate", "limits[r] > aggregate"],
	["a request at exactly its approver limit is refused", "treasury.ts", "if (roleLimits(s, p)[e.approver] < aggregate)", "if (roleLimits(s, p)[e.approver] <= aggregate)"],
	[
		"recheck checks the feed before the reservation",
		"treasury.ts",
		'if (!s.reservations.has(reservation)) return "unknown_reservation";\n\tif (!feedIsFresh(s, p, at)) return "stale_feed";',
		'if (!feedIsFresh(s, p, at)) return "stale_feed";\n\tif (!s.reservations.has(reservation)) return "unknown_reservation";',
	],
	[
		"recheck checks suspense before the feed",
		"treasury.ts",
		'if (!feedIsFresh(s, p, at)) return "stale_feed";\n\tif (s.suspense.size > 0) return "open_suspense";',
		'if (s.suspense.size > 0) return "open_suspense";\n\tif (!feedIsFresh(s, p, at)) return "stale_feed";',
	],
	[
		"recheck checks cash before suspense",
		"treasury.ts",
		'if (s.suspense.size > 0) return "open_suspense";\n\tif (s.cleared < committed(s)) return "insufficient_cash";',
		'if (s.cleared < committed(s)) return "insufficient_cash";\n\tif (s.suspense.size > 0) return "open_suspense";',
	],
	["recheck fails when cleared cash equals commitments", "treasury.ts", "if (s.cleared < committed(s)) return", "if (s.cleared <= committed(s)) return"],
	["a settlement keeps the reserved amount in recent spend", "treasury.ts", "{ ...x, amount: cents(actual) }", "x"],
	["an overrun drives its envelope negative", "treasury.ts", "cents(Math.max(0, s.envelopes[r.category] + (r.amount - actual)))", "cents(s.envelopes[r.category] + (r.amount - actual))"],
	["a rejected event is not recorded as seen", "treasury.ts", "({ state: { ...s0, seen }, outcome", "({ state: s0, outcome"],
];

function copy(): string {
	const tmp = mkdtempSync(join(tmpdir(), "core-treasury-mutant-"));
	const core = join(tmp, "packages/core");
	mkdirSync(join(core, "treasury"), { recursive: true });
	mkdirSync(join(tmp, "spec/treasury"), { recursive: true });
	for (const f of ["package.json", "parse.ts", "cents.ts"]) cpSync(join(here, "..", f), join(core, f));
	cpSync(here, join(core, "treasury"), { recursive: true });
	// signed-policy.ts verifies the owner's signature with owner-key.ts, which imports only parse.ts.
	mkdirSync(join(core, "authority"));
	cpSync(join(here, "../authority/owner-key.ts"), join(core, "authority/owner-key.ts"));
	for (const f of ["vectors.json", "vectors.ts"]) cpSync(join(repo, "spec/treasury", f), join(tmp, "spec/treasury", f));
	return tmp;
}

async function suite(tmp: string): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", ...tests.map((t) => join(tmp, "packages/core/treasury", t))], { cwd: tmp });
		return null;
	} catch (err) {
		return failure(err);
	}
}

async function mutant([name, file, from, to]: Mutation): Promise<string> {
	const source = readFileSync(join(here, file), "utf8");
	const count = source.split(from).length - 1;
	if (count !== 1) return `FAIL ${name}: the target text appears ${count} times in ${file}, not once`;
	const tmp = copy();
	try {
		writeFileSync(join(tmp, "packages/core/treasury", file), source.replace(from, () => to));
		const failed = await judged(() => suite(tmp));
		return failed ? caught(name, failed) : `FAIL ${name}: the suite still passes`;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

answerCheck(here, mutations.map(([name, file, from, to]) => ({ name, file, from, to })));
const started = performance.now();
const baseline = copy();
const broken = await suite(baseline);
rmSync(baseline, { recursive: true, force: true });
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}

const lines: string[] = new Array(mutations.length);
let next = 0;
await Promise.all(
	Array.from({ length: Math.min(availableParallelism(), mutations.length) }, async () => {
		while (next < mutations.length) {
			const i = next++;
			lines[i] = await mutant(mutations[i] as Mutation);
		}
	}),
);
console.log(lines.join("\n"));
const failed = lines.filter(failsSuite).length;
const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(failed ? `${failed} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught in ${seconds}s`);
process.exit(failed ? 1 : 0);
