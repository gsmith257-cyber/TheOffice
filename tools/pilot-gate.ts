// The pilot gate (lead decision L10; build plan PR-18; docs/runbooks/rehearsal.md#the-pilot-gate). The first live pilot
// starts only when the latest seven completed scheduled nights on main all passed on their first attempt, every owner
// decision O-1 to O-22 reads `decided` in the charter's table, and the owner's signed decision record verifies under
// the owner key, holds all 22 decisions and none is past its review date. Nights on the fake CLI count. It fails
// closed and names every reason it refuses. The runs come from `gh` with the caller's own token, so this file never
// handles a credential:
//   gh api "repos/$GITHUB_REPOSITORY/actions/workflows/nightly.yml/runs?branch=main&event=schedule&exclude_pull_requests=true&per_page=50" \
//     | node tools/pilot-gate.ts --decisions record.json --owner-key owner.pem [--passkeys passkeys.json --entity <entity id>]
//   ... | node tools/pilot-gate.ts --before-record   before the owner has signed a record: skip only the record check,
//                                                    still check the nights and the charter, and never print `pass`
//   node tools/pilot-gate.ts --self-test   plant defects and fail unless each is refused
// record.json is the latest owner_decision_record's document for the entity, and passkeys.json, when the owner signed
// it with a passkey, the entity's owner_passkey documents in order, as a JSON array of strings.
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type IsoDay, OWNER_DECISION_IDS, parseOwnerDecisions, startRefusals } from "../packages/core/authority/owner-decisions.ts";
import type { OwnerKeys } from "../packages/core/authority/owner-key.ts";
import { passkeysOf, signDocument, verifyDocument } from "../packages/core/authority/signed.ts";
import { NIGHT_TITLE } from "../rehearsal/gate.ts";

export const NIGHTS = 7;
const CHARTER = new URL("../docs/spec/01-charter.md", import.meta.url);

type Run = { id: number; head_branch: string; event: string; status: string; conclusion: string | null; display_title?: string; run_attempt: number };
const isRun = (r: unknown): r is Run => {
	const x = r as Run;
	return !!x && typeof x.id === "number" && typeof x.head_branch === "string" && typeof x.event === "string" && typeof x.status === "string" && typeof x.run_attempt === "number";
};

// The latest seven completed scheduled nights on main, newest first by run id, each a success on its first attempt: a
// red night that a rerun turned green does not count.
export function nightRefusals(answer: string): string[] {
	let body: unknown;
	try {
		body = JSON.parse(answer);
	} catch {
		return [`the Actions API answer is not JSON: ${JSON.stringify(answer.slice(0, 200))}`];
	}
	const runs = (body as { workflow_runs?: unknown }).workflow_runs;
	if (!Array.isArray(runs) || !runs.every(isRun)) return [`the Actions API answered without a list of runs: ${JSON.stringify(body).slice(0, 200)}`];
	const nights = runs
		.filter((r) => r.head_branch === "main" && r.event === "schedule" && r.display_title === NIGHT_TITLE && r.status === "completed")
		.sort((a, b) => b.id - a.id)
		.slice(0, NIGHTS);
	const out = nights.flatMap((r) => (r.conclusion !== "success" ? [`night ${r.id} ended ${r.conclusion ?? "with no conclusion"}`] : r.run_attempt !== 1 ? [`night ${r.id} passed on attempt ${r.run_attempt}, and only a first attempt counts`] : []));
	if (nights.length < NIGHTS) out.push(`${nights.length} completed scheduled nights on main, and the pilot needs the latest ${NIGHTS} green`);
	return out;
}

// Each owner decision's Status cell in the charter's table reads exactly `decided`.
export function charterRefusals(charter: string): string[] {
	const status = new Map<string, string>();
	for (const line of charter.split("\n")) {
		const cells = line.split(/(?<!\\)\|/).map((c) => c.trim());
		if (/^O-\d+$/.test(cells[1] ?? "")) status.set(cells[1]!, cells[3] ?? "");
	}
	return OWNER_DECISION_IDS.flatMap((id) => (status.get(id) === "decided" ? [] : [`${id} is ${status.has(id) ? JSON.stringify(status.get(id)) : "missing"} in the charter's owner decisions, not "decided"`]));
}

// The owner's signed decision record: it verifies, holds all 22 decisions, and none is past its review date on `today`.
export function recordRefusals(text: string, owner: OwnerKeys, today: IsoDay): string[] {
	const body = verifyDocument(text.replace(/\n$/, ""), owner, ["decisions", "editor", "effective_at"]);
	if (!body.ok) return body.errors.map((e) => `the decision record: ${e}`);
	const decisions = parseOwnerDecisions(body.value.decisions);
	if (!decisions.ok) return decisions.errors.map((e) => `the decision record: ${e}`);
	return startRefusals(decisions.value, today);
}

type SignedRecord = { text: string; owner: OwnerKeys; today: IsoDay };

// The whole gate. `record` is null under --before-record, which skips the record check and nothing else.
export function gateRefusals(answer: string, charter: string, record: SignedRecord | null): string[] {
	return [...nightRefusals(answer), ...charterRefusals(charter), ...(record ? recordRefusals(record.text, record.owner, record.today) : [])];
}

// Fixtures with known answers: the good ones must pass and each planted defect must be refused for its reason.
function selfTest(): string[] {
	const run = (id: number, o: Partial<Run> = {}): Run => ({ id, head_branch: "main", event: "schedule", status: "completed", conclusion: "success", display_title: NIGHT_TITLE, run_attempt: 1, ...o });
	const answer = (...runs: object[]) => JSON.stringify({ total_count: runs.length, workflow_runs: runs });
	const seven = [16, 15, 14, 13, 12, 11, 10].map((id) => run(id));
	const six = seven.slice(0, 6);
	const row = (id: string, status: string) => `| ${id} | the decision | ${status} | the answer |`;
	const charter = (status: (id: string) => string) => ["## Owner decisions", "", "| Id | Decision | Status | Answer, or the default if still open |", "|---|---|---|---|", ...OWNER_DECISION_IDS.map((id) => row(id, status(id)))].join("\n");
	const today = "2027-02-01" as IsoDay;
	const owner = generateKeyPairSync("ed25519");
	const other = generateKeyPairSync("ed25519");
	const keys: OwnerKeys = { key: owner.publicKey, passkeys: [] };
	const decisions = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: "as the charter says", decided_on: "2026-11-30", review_on: "2027-11-30" }]));
	const record = (d: object, key = owner.privateKey) => signDocument({ editor: "owner", effective_at: "2027-01-31T00:00:00.000Z", decisions: d }, key);
	const { "O-6": _, ...without6 } = decisions;
	const good = record(decisions);
	const decided = charter(() => "decided");
	const cases: [string, () => string[], RegExp | null][] = [
		["seven green first attempts", () => nightRefusals(answer(...seven)), null],
		["seven green after an older red", () => nightRefusals(answer(...seven, run(9, { conclusion: "failure" }))), null],
		["a red night among the seven", () => nightRefusals(answer(...six, run(10, { conclusion: "failure" }))), /night 10 ended failure/],
		["a night green on its second attempt", () => nightRefusals(answer(run(16, { run_attempt: 2 }), ...seven.slice(1))), /night 16 passed on attempt 2/],
		["six nights", () => nightRefusals(answer(...six)), /6 completed scheduled nights on main/],
		["six nights and a branch's", () => nightRefusals(answer(...six, run(10, { head_branch: "w/b6" }))), /6 completed/],
		["six nights and a dispatched run", () => nightRefusals(answer(...six, run(10, { event: "workflow_dispatch" }))), /6 completed/],
		["six nights and the weekly suites' run", () => nightRefusals(answer(...six, run(10, { display_title: "Mutation suites" }))), /6 completed/],
		["six nights and one in progress", () => nightRefusals(answer(run(17, { status: "in_progress", conclusion: null }), ...six)), /6 completed/],
		["seven nights listed oldest first, the newest red", () => nightRefusals(answer(...[...seven].reverse(), run(17, { conclusion: "failure" }))), /night 17 ended failure/],
		["an API error", () => nightRefusals(JSON.stringify({ message: "Bad credentials", status: "401" })), /without a list of runs/],
		["a run with no attempt", () => nightRefusals(answer(...six, { ...run(10), run_attempt: undefined })), /without a list of runs/],
		["no answer", () => nightRefusals(""), /not JSON/],
		["every decision decided", () => charterRefusals(charter(() => "decided")), null],
		["O-6 decided in part", () => charterRefusals(charter((id) => (id === "O-6" ? "decided in part" : "decided"))), /O-6 is "decided in part"/],
		["O-22 open", () => charterRefusals(charter((id) => (id === "O-22" ? "open" : "decided"))), /O-22 is "open"/],
		["no O-22 row", () => charterRefusals(charter(() => "decided").replace(/\n\| O-22 .*$/, "")), /O-22 is missing/],
		["the signed record", () => recordRefusals(`${good}\n`, keys, today), null],
		["a record without O-6", () => recordRefusals(record(without6), keys, today), /owner_decision_missing:O-6/],
		["a decision due for review today", () => recordRefusals(record({ ...decisions, "O-3": { ...decisions["O-3"], review_on: today } }), keys, today), /owner_decision_stale:O-3/],
		["a record signed by another key", () => recordRefusals(record(decisions, other.privateKey), keys, today), /does not verify under the owner key/],
		["a record edited after signing", () => recordRefusals(good.replace('"answer":"as the charter says"', '"answer":"as I say"'), keys, today), /does not verify/],
		["a pretty-printed record", () => recordRefusals(JSON.stringify(JSON.parse(good), null, 1), keys, today), /not canonical JSON/],
		["a decision with a bad date", () => recordRefusals(record({ ...decisions, "O-1": { ...decisions["O-1"], decided_on: "30 November" } }), keys, today), /O-1 must hold exactly/],
		["the whole gate", () => gateRefusals(answer(...seven), decided, { text: good, owner: keys, today }), null],
		["the whole gate with a record signed by another key", () => gateRefusals(answer(...seven), decided, { text: record(decisions, other.privateKey), owner: keys, today }), /does not verify under the owner key/],
		["before the record, seven green nights and a decided charter", () => gateRefusals(answer(...seven), decided, null), null],
		["before the record, a red night among the seven", () => gateRefusals(answer(...six, run(10, { conclusion: "failure" })), decided, null), /night 10 ended failure/],
		["before the record, six nights", () => gateRefusals(answer(...six), decided, null), /6 completed scheduled nights on main/],
		["before the record, O-22 open", () => gateRefusals(answer(...seven), charter((id) => (id === "O-22" ? "open" : "decided")), null), /O-22 is "open"/],
	];
	return cases.flatMap(([label, refusals, why]) => {
		const r = refusals();
		if (why === null) return r.length ? [`FAIL self-test: ${label} was refused: ${r.join("; ")}`] : [];
		return r.some((x) => why.test(x)) ? [] : [`FAIL self-test: ${label} was not refused for ${why}: ${JSON.stringify(r)}`];
	});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({ options: { "self-test": { type: "boolean" }, "before-record": { type: "boolean" }, decisions: { type: "string" }, "owner-key": { type: "string" }, passkeys: { type: "string" }, entity: { type: "string" } } });
	if (values["self-test"]) {
		const failures = selfTest();
		for (const f of failures) console.log(f);
		if (!failures.length) console.log("ok: self-test passed the good fixtures and refused every planted defect");
		process.exit(failures.length ? 1 : 0);
	}
	const before = values["before-record"] === true;
	const recordArgs = values.decisions || values["owner-key"] || values.passkeys || values.entity;
	if (before ? recordArgs : !values.decisions || !values["owner-key"] || (values.passkeys && !values.entity)) {
		console.error("usage: gh api <runs> | node tools/pilot-gate.ts --decisions <record.json> --owner-key <owner.pem> [--passkeys <passkeys.json> --entity <entity id>]");
		console.error("       gh api <runs> | node tools/pilot-gate.ts --before-record   (with no record arguments)");
		process.exit(2);
	}
	let answer = "";
	try {
		answer = readFileSync(0, "utf8");
	} catch {}
	let record: SignedRecord | null = null;
	if (!before) {
		const key = createPublicKey(readFileSync(values["owner-key"]!));
		const owner: OwnerKeys = { key, passkeys: values.passkeys ? passkeysOf(key, values.entity!, JSON.parse(readFileSync(values.passkeys, "utf8")) as string[]) : [] };
		record = { text: readFileSync(values.decisions!, "utf8"), owner, today: new Date().toISOString().slice(0, 10) as IsoDay };
	}
	const refusals = gateRefusals(answer, readFileSync(CHARTER, "utf8"), record);
	for (const r of refusals) console.log(`refused: ${r}`);
	if (!refusals.length && before) console.log(`ready for the record: the latest ${NIGHTS} scheduled nights passed on their first attempts and the charter's 22 owner decisions are decided. The decision record was not checked, so this is not a pass: run the gate again with --decisions and --owner-key before the pilot starts`);
	if (!refusals.length && !before) console.log(`pass: the latest ${NIGHTS} scheduled nights passed on their first attempts, the charter's 22 owner decisions are decided, and the signed record holds all 22 in force`);
	process.exitCode = refusals.length ? 1 : 0;
}
