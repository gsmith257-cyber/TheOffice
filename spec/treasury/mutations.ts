// Prove the vectors can fail. Each entry breaks one rule in a temporary copy of model.ts, and the vectors must reject it.
// The working tree is never changed.
//   node spec/treasury/mutations.ts
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { answerCheck } from "../../packages/core/mutants.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const model = readFileSync(join(here, "model.ts"), "utf8");

const loose = "!(Number.isInteger(e.amount) && e.amount > 0)";

const mutations: [name: string, from: string, to: string][] = [
	["cent residuals go to pilot", "env.unallocated += gap - given;", "env.pilot += gap - given;"],
	["the reserve share rounds down", "ceilDiv(Math.max(cleared, 0)", "Math.floor(Math.max(cleared, 0)"],
	["shrink runs in reverse order", "for (const c of p.shrink_order) {", "for (const c of [...p.shrink_order].reverse()) {"],
	["replayed events apply again", "if (s0.seen.includes(e.id)) return", "if (false) return"],
	["an under-run is not returned", "(r.amount - actual)", "0"],
	["ceilings never record use", "for (const id of ids) next[id].used += delta;", "for (const id of ids) next[id].used += 0;"],
	["cuts are never restored", "const back = Math.min(cuts[c], gap);", "const back = 0;"],
	["receipts do not raise the reserve", "reserveShare: Math.max(s.reserveShare, shareOf(cleared, p))", "reserveShare: s.reserveShare"],
	["settlement lowers the reserve", "cleared: s.cleared - actual,", "cleared: s.cleared - actual, reserveShare: shareOf(s.cleared - actual, p),"],
	["limits follow live free cash", "Math.floor((s.limitBasis * l.share_of_free_cash_bps)", "Math.floor((freeCash(s, p) * l.share_of_free_cash_bps)"],
	["no velocity cap", "agentVelocity(s, p, e.at) + e.amount > p.velocity_cap.max_cents", "false"],
	["recheck ignores missing cash", "if (s.cleared < committed(s)) return", "if (false) return"],
	["owner spend counts toward the agent velocity cap", 'x.approver !== "owner" && within', "within"],
	["a release keeps the money out of its envelope", 'const actual = e.type === "reservation.settled" ? e.amount : 0;', 'const actual = e.type === "reservation.settled" ? e.amount : r.amount;'],
	[
		"a release leaves its ceilings used",
		"ceilings: moveCeilings(s.ceilings, r.ceilings, actual - r.amount),",
		'ceilings: e.type === "reservation.released" ? s.ceilings : moveCeilings(s.ceilings, r.ceilings, actual - r.amount),',
	],
	["paying an obligation leaves cleared cash unchanged", 'cleared: s.cleared - (e.type === "obligation.paid" ? e.amount : 0)', "cleared: s.cleared"],
	["no duplicate reservation check", 'if (e.reservation in s.reservations) return reject("duplicate_reservation");', ""],
	["no amount check on requests", 'if (!isAmount(e.amount)) return reject("invalid_amount");\n\t\t\tif (new Set', "if (new Set"],
	["a payment amount is not checked", 'if (e.type === "obligation.paid" && !isAmount(e.amount)) return reject("invalid_amount");', ""],
	["a settlement amount is not checked", 'if (e.type === "reservation.settled" && !isAmount(e.amount)) return reject("invalid_amount");', ""],
	["amounts need not be safe integers", "Number.isSafeInteger(n) && n > 0", "Number.isInteger(n) && n > 0"],
	["a zero deposit is accepted", 'case "deposit.cleared": {\n\t\t\tif (!isAmount(e.amount))', 'case "deposit.cleared": {\n\t\t\tif (!Number.isSafeInteger(e.amount) || e.amount < 0)'],
	["a ceiling limit need not be a safe integer", "!Number.isSafeInteger(e.limit)", "!Number.isInteger(e.limit)"],
	["a request amount need not be a safe integer", 'if (!isAmount(e.amount)) return reject("invalid_amount");\n\t\t\tif (new Set', `if (${loose}) return reject("invalid_amount");\n\t\t\tif (new Set`],
	["a settlement amount need not be a safe integer", 'e.type === "reservation.settled" && !isAmount(e.amount)', `e.type === "reservation.settled" && ${loose}`],
	["a payment amount need not be a safe integer", 'e.type === "obligation.paid" && !isAmount(e.amount)', `e.type === "obligation.paid" && ${loose}`],
	["an unmatched debit need not be a safe integer", 'case "debit.unmatched":\n\t\t\tif (!isAmount(e.amount))', `case "debit.unmatched":\n\t\t\tif (${loose})`],
	["an obligation need not be a safe integer", 'case "obligation.opened":\n\t\t\tif (!isAmount(e.amount))', `case "obligation.opened":\n\t\t\tif (${loose})`],
	["a suspense item need not be a safe integer", 'case "suspense.opened":\n\t\t\tif (!isAmount(e.amount))', `case "suspense.opened":\n\t\t\tif (${loose})`],
	["a move need not be a safe integer", "if (!isAmount(e.amount) || e.from === e.to)", `if (${loose} || e.from === e.to)`],
	["a zero ceiling limit is refused", "e.limit < 0) return reject", "e.limit <= 0) return reject"],
	["a zero move between envelopes is accepted", "if (!isAmount(e.amount) || e.from === e.to)", "if (!(Number.isSafeInteger(e.amount) && e.amount >= 0) || e.from === e.to)"],
	["a ceiling named twice is accepted", 'if (new Set(e.ceilings).size !== e.ceilings.length) return reject("duplicate_ceiling");', ""],
	[
		"the ceiling list is checked after the duplicate id",
		'if (new Set(e.ceilings).size !== e.ceilings.length) return reject("duplicate_ceiling");\n\t\t\tif (e.reservation in s.reservations) return reject("duplicate_reservation");',
		'if (e.reservation in s.reservations) return reject("duplicate_reservation");\n\t\t\tif (new Set(e.ceilings).size !== e.ceilings.length) return reject("duplicate_ceiling");',
	],
	["recheck ignores a stale feed", 'if (!feedIsFresh(s, p, at)) return { ok: false, reason: "stale_feed" };', ""],
	["recheck ignores a closed reservation", 'if (!s.reservations[reservation]) return { ok: false, reason: "unknown_reservation" };', ""],
	["a negative ceiling limit is accepted", 'if (!Number.isSafeInteger(e.limit) || e.limit < 0) return reject("invalid_amount");', ""],
	[
		"velocity is checked before the approver limit",
		'if (roleLimits(s, p)[e.approver] < aggregate) return reject("exceeds_approver_limit");\n\t\t\tif (e.approver !== "owner" && agentVelocity(s, p, e.at) + e.amount > p.velocity_cap.max_cents) return reject("velocity_cap");',
		'if (e.approver !== "owner" && agentVelocity(s, p, e.at) + e.amount > p.velocity_cap.max_cents) return reject("velocity_cap");\n\t\t\tif (roleLimits(s, p)[e.approver] < aggregate) return reject("exceeds_approver_limit");',
	],
	[
		"the feed is checked after the envelope",
		'if (!feedIsFresh(s, p, e.at)) return reject("stale_feed");\n\t\t\tif (Object.keys(s.suspense).length > 0) return reject("open_suspense");\n\t\t\tif (s.envelopes[e.category] < e.amount) return reject("category_exhausted");',
		'if (Object.keys(s.suspense).length > 0) return reject("open_suspense");\n\t\t\tif (s.envelopes[e.category] < e.amount) return reject("category_exhausted");\n\t\t\tif (!feedIsFresh(s, p, e.at)) return reject("stale_feed");',
	],
	["standing approvals skip the velocity cap", 'if (e.approver !== "owner" && agentVelocity', 'if (e.approver !== "owner" && e.approver !== "standing" && agentVelocity'],
	["requests ignore open suspense", 'return reject("stale_feed");\n\t\t\tif (Object.keys(s.suspense).length > 0) return reject("open_suspense");', 'return reject("stale_feed");'],
	["a review ignores open suspense", 'until suspense is empty.\n\t\t\tif (Object.keys(s.suspense).length > 0) return reject("open_suspense");', "until suspense is empty."],
	["recheck ignores open suspense", 'if (Object.keys(s.suspense).length > 0) return { ok: false, reason: "open_suspense" };', ""],
	["suspense clears an item that is not open", 'if (!(e.item in s.suspense)) return reject("unknown_suspense");', ""],
	["routing ignores inactive roles and the requester", "(active.includes(r) && r !== req.requester)", "true"],
	["policy shares are not summed", "if (sum(CATEGORIES.map((c) => p?.free_cash_shares_bps?.[c] ?? 0)) !== 10_000) errors.push", "if (false) errors.push"],
	["the shrink order is not checked", "if (order.length !== CATEGORIES.length || !CATEGORIES.every((c) => order.includes(c)))", "if (false)"],
	[
		"role limits are not checked for order",
		"if (lo && hi && (lo.share_of_free_cash_bps > hi.share_of_free_cash_bps || lo.max_cents > hi.max_cents))",
		"if (false)",
	],
	["a move leaves the source envelope full", "[e.from]: s.envelopes[e.from] - e.amount,", "[e.from]: s.envelopes[e.from],"],
	["anyone may move authority between envelopes", 'if (e.approver !== "ceo" && e.approver !== "owner") return reject("invalid_allocator");', ""],
	["the velocity window excludes its last instant", "within(x, at, p.velocity_cap.window_hours)", "hoursBetween(x.at, at) < p.velocity_cap.window_hours"],
	["the velocity window is one hour short", "within(x, at, p.velocity_cap.window_hours)", "within(x, at, p.velocity_cap.window_hours - 1)"],
	["the related-spend window is one hour short", "within(x, at, p.related_spend_window_hours)", "within(x, at, p.related_spend_window_hours - 1)"],
	["related spend ignores its window", " && within(x, at, p.related_spend_window_hours)", ""],
	// PR-09b decision D2: company hosting names no business, and its related spend is the entity's company spend with the vendor.
	["company reservations never relate to each other", "x.business === business && x.vendor", "x.business === business && business !== null && x.vendor"],
	["company spend relates to every venture's", "x.business === business && x.vendor", "(x.business === business || x.business === null || business === null) && x.vendor"],
	["a feed exactly at its maximum age is stale", "hoursBetween(s.feedAsOf, at) <= p.bank_feed_max_age_hours", "hoursBetween(s.feedAsOf, at) < p.bank_feed_max_age_hours"],
	["routing needs a limit above the aggregate", "limits[r] >= aggregate", "limits[r] > aggregate"],
	["a request at exactly its approver limit is refused", "if (roleLimits(s, p)[e.approver] < aggregate)", "if (roleLimits(s, p)[e.approver] <= aggregate)"],
	[
		"recheck checks the feed before the reservation",
		'if (!s.reservations[reservation]) return { ok: false, reason: "unknown_reservation" };\n\tif (!feedIsFresh(s, p, at)) return { ok: false, reason: "stale_feed" };',
		'if (!feedIsFresh(s, p, at)) return { ok: false, reason: "stale_feed" };\n\tif (!s.reservations[reservation]) return { ok: false, reason: "unknown_reservation" };',
	],
	[
		"recheck checks suspense before the feed",
		'if (!feedIsFresh(s, p, at)) return { ok: false, reason: "stale_feed" };\n\tif (Object.keys(s.suspense).length > 0) return { ok: false, reason: "open_suspense" };',
		'if (Object.keys(s.suspense).length > 0) return { ok: false, reason: "open_suspense" };\n\tif (!feedIsFresh(s, p, at)) return { ok: false, reason: "stale_feed" };',
	],
	[
		"recheck checks cash before suspense",
		'if (Object.keys(s.suspense).length > 0) return { ok: false, reason: "open_suspense" };\n\tif (s.cleared < committed(s)) return { ok: false, reason: "insufficient_cash" };',
		'if (s.cleared < committed(s)) return { ok: false, reason: "insufficient_cash" };\n\tif (Object.keys(s.suspense).length > 0) return { ok: false, reason: "open_suspense" };',
	],
	["recheck fails when cleared cash equals commitments", "if (s.cleared < committed(s)) return", "if (s.cleared <= committed(s)) return"],
	["a settlement keeps the reserved amount in recent spend", "{ ...x, amount: actual }", "x"],
	["an overrun drives its envelope negative", "Math.max(0, s.envelopes[r.category] + (r.amount - actual))", "s.envelopes[r.category] + (r.amount - actual)"],
	["a rejected event is not recorded as seen", "({ state: { ...s0, seen: [...s0.seen, e.id] }, outcome", "({ state: s0, outcome"],
];

answerCheck(here, mutations.map(([name, from, to]) => ({ name, file: "model.ts", from, to })));
let failed = 0;
for (const [name, from, to] of mutations) {
	const count = model.split(from).length - 1;
	if (count !== 1) {
		console.log(`FAIL ${name}: the target text appears ${count} times, not once`);
		failed++;
		continue;
	}
	const tmp = mkdtempSync(join(tmpdir(), "treasury-mutant-"));
	for (const f of ["vectors.ts", "vectors.json", "policy.launch.json"]) copyFileSync(join(here, f), join(tmp, f));
	writeFileSync(join(tmp, "model.ts"), model.replace(from, to));
	try {
		execFileSync(process.execPath, [join(tmp, "vectors.ts")], { stdio: "pipe" });
		console.log(`FAIL ${name}: the vectors still pass`);
		failed++;
	} catch (err) {
		const first = String((err as { stdout?: Buffer }).stdout ?? "").split("\n")[0];
		console.log(`ok   ${name}: ${first.slice(0, 110)}`);
	}
	rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `${failed} of ${mutations.length} mutations survived` : `all ${mutations.length} mutations caught`);
process.exit(failed ? 1 : 0);
