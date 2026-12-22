// The brain cycles' plants: each breaks one rule in place and must fail a named test. Run it from a
// `git archive` snapshot with node_modules installed, never in a worktree a test run reads, with DATABASE_URL set:
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/brain/mutations.ts [name...]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerCheck, caught, type Failure, failsSuite, failure, judged } from "../../core/mutants.ts";

type Plant = { name: string; file: string; from: string; to: string; test: string };
const CYCLES = "packages/control/brain/cycles.ts";
const CYCLES_TEST = "packages/control/brain/cycles.db.test.ts";
const BRAIN_UNIT = "packages/control/brain/brain.unit.test.ts";
const CLAIM = "packages/control/brain/claim.ts";
const REPO = "packages/control/brain/repo.ts";
const BRAIN = "packages/control/brain/brain.ts";
const BRAIN_DB = "packages/control/brain/brain.db.test.ts";
const PURGE = "packages/control/brain/purge.db.test.ts";
const CLAIM_TOOL = "packages/control/tools/claim.db.test.ts";
const WORKER = "packages/control/brain/worker.ts";
const PLANTS: readonly Plant[] = [
	{ name: "sample the oldest claims, not the most retrieved", file: CYCLES, from: "group by claim order by sum(retrievals) desc, claim", to: "group by claim order by claim", test: CYCLES_TEST },
	{ name: "L136: the token request names no identity", file: WORKER, from: 'if (env.AZURE_CLIENT_ID) url.searchParams.set("client_id", env.AZURE_CLIENT_ID);', to: "", test: "packages/control/brain/brain.unit.test.ts" },
	{ name: "bundle without the latest commit", file: CYCLES, from: "x.name.endsWith(`-${b.commit}.bundle`)", to: "x.name.startsWith(prefixOf(cfg.entity))", test: CYCLES_TEST },
	{ name: "skip recording the rebuild stats", file: CYCLES, from: "\t\tawait cfg.pool.query(\n\t\t\t`insert into brain_rebuild", to: "\t\tif (scopes.length < 0) await cfg.pool.query(\n\t\t\t`insert into brain_rebuild", test: CYCLES_TEST },
	{ name: "G-45: the nightly rebuild expires nothing", file: CYCLES, from: "\t\tconst { expired } = await expire(cfg)(at);\n\t\tconst r = await cfg.worker.rebuild();", to: "\t\tconst expired: string[] = [];\n\t\tconst r = await cfg.worker.rebuild();", test: CYCLES_TEST },
	{ name: "G-47: a scope's p95 is not kept", file: CYCLES, from: "p95_ms: s.p95_ms ?? null", to: "p95_ms: null", test: CYCLES_TEST },
	{ name: "read Date.now() instead of the clock", file: CYCLES, from: "[cfg.entity, dayOf(at), REVERIFY_DAYS]", to: "[cfg.entity, dayOf(new Date(Date.now()).toISOString() as Instant), REVERIFY_DAYS]", test: CYCLES_TEST },
	{ name: "count a historical read as a retrieval", file: "packages/control/brain/brain.ts", from: 'if (c.mode !== "historical") await retrieved([claim.id], c.at);', to: "await retrieved([claim.id], c.at);", test: CYCLES_TEST },
	// PR-17 C2: the claim rules, the repository's compare-and-swap, bundle and restore, and the worker's token.
	{ name: "L132: QA reads and writes no worker claim", file: CLAIM, from: ' || (title === "worker" && r.title === "qa")', to: "", test: BRAIN_UNIT },
	{ name: "claim: a venture's role reads another venture's scope", file: CLAIM, from: '(of === "own" && s.kind === "venture" && r.business === s.business)', to: '(of === "own" && s.kind === "venture")', test: BRAIN_UNIT },
	{ name: "claim: a GM verifies a worker claim of another business", file: CLAIM, from: '(of === "author" && author !== undefined && r.business !== null && author.business === r.business)', to: '(of === "author" && author !== undefined && r.business !== null)', test: BRAIN_UNIT },
	{ name: "claim: a venture's worker holds a department's grant", file: CLAIM, from: '(of === "none" && r.business === null)', to: '(of === "none")', test: BRAIN_UNIT },
	{ name: "claim: control's monthly sweep may not contest a superseded claim", file: CLAIM, from: 'contest: { from: ["verified"], to: "contested", by: ["verifier", "control"] },', to: 'contest: { from: ["verified"], to: "contested", by: ["verifier"] },', test: CYCLES_TEST },
	{ name: "claim: a role may expire a claim", file: CLAIM, from: 'expire: { from: ["verified"], to: "expired", by: ["control"] },', to: 'expire: { from: ["verified"], to: "expired", by: ["verifier", "control"] },', test: "packages/control/brain/brain.db.test.ts" },
	{ name: "claim: review_by may fall past its kind's window", file: CLAIM, from: "c.review_by > from && c.review_by <= addDays(from, KIND_WINDOW_DAYS[c.kind])", to: "c.review_by > from", test: BRAIN_UNIT },
	{ name: "lint: a read-write mount of the models share passes outside infra/brain", file: "packages/control/brain/lint.ts", from: "if (isModelsShare(shareOf(t, r)) &&", to: "if (file === BRAIN_FILE && isModelsShare(shareOf(t, r)) &&", test: BRAIN_UNIT },
	{ name: "claim: the pre-commit scan misses a card number", file: CLAIM, from: 'RULES.filter((r) => redact(text, "store", [r]) !== text)', to: 'RULES.filter((r) => r.name !== "card-number" && redact(text, "store", [r]) !== text)', test: BRAIN_UNIT },
	{ name: "claim: a verified claim need not name its verifier", file: CLAIM, from: "if (reviewed !== (", to: "if (false && reviewed !== (", test: BRAIN_UNIT },
	{ name: "repo: a write moves the branch without its compare-and-swap", file: REPO, from: '["update-ref", BRANCH, commit, parent ?? "0000000000000000000000000000000000000000"]', to: '["update-ref", BRANCH, commit]', test: "packages/control/brain/brain.db.test.ts" },
	// PR-17 D: an agent's claim moves the branch back when its call's transaction does not commit (G-70).
	{ name: "PR-17: the publisher leaves a call's claim on the branch when the call does not commit", file: BRAIN, from: "if (tx) tx.onRollback(async (inDoubt) => (inDoubt && !(await missing(write.event))) || (parent !== null && (await git.unwrite(id, parent))) || (await remove(id, write, at)));", to: "", test: CLAIM_TOOL },
	// PR-17 G: a call whose COMMIT failed may have committed: its undo looks for the claim's event first.
	{ name: "PR-17: an undo after a failed COMMIT takes the claim off without looking for its event", file: BRAIN, from: "(inDoubt && !(await missing(write.event))) || ", to: "", test: CLAIM_TOOL },
	{ name: "PR-17: an undo after a failed COMMIT finds the claim's event missing when it looks", file: BRAIN, from: 'return !(await pool.query("select from event where id = $1", [event])).rowCount;', to: "return true;", test: CLAIM_TOOL },
	// PR-17 E: a call's claim reads only on the call's connection and skips the publisher's queue, so it waits on nothing
	// that waits on the chain heads its transaction holds.
	{ name: "PR-17: a call's claim reads its author's role through the pool", file: BRAIN, from: "const reader = await readerOf(role, tx?.db);", to: "const reader = await readerOf(role);", test: CLAIM_TOOL },
	{ name: "PR-17: a call's claim reads its owner's role through the pool", file: BRAIN, from: "await roleOf(d.owner, tx?.db)", to: "await roleOf(d.owner)", test: CLAIM_TOOL },
	{ name: "PR-17: a call's claim waits in the publisher's queue", file: BRAIN, from: "(tx ? retried(() => proposeIn(c.role, c.draft, c.at, tx)) :", to: "(tx ? serial(() => retried(() => proposeIn(c.role, c.draft, c.at, tx))) :", test: CLAIM_TOOL },
	// PR-17 E: a call's claim whose call did not commit comes off the branch, and its event is never appended.
	{ name: "repo: unwrite moves the branch back without its compare-and-swap", file: REPO, from: 'return (await git(["update-ref", BRANCH, parent, commit], { allow: [1, 128] })).code === 0;', to: 'return (await git(["update-ref", BRANCH, parent], { allow: [1, 128] })).code === 0;', test: CLAIM_TOOL },
	{ name: "PR-17: a call's claim stays when another write landed on it", file: BRAIN, from: " || (await remove(id, write, at))", to: "", test: CLAIM_TOOL },
	{ name: "PR-17: a call's write takes the chain heads only at its event", file: BRAIN, from: 'if (tx) await tx.db.query("select lock_chain_heads()");', to: "", test: BRAIN_DB },
	{ name: "PR-17: a call's commit does not say it is a call's", file: BRAIN, from: "if (w.call) lines.push(`${CALL}: yes`);", to: "", test: BRAIN_DB },
	{ name: "PR-17: the replay appends a call's claim event as any other", file: BRAIN, from: "if (!r.value.call) writes.push({ w: r.value, commit });\n\t\t\t\t\telse if (!removed.has(commit))", to: "writes.push({ w: r.value, commit });\n\t\t\t\t\tif (r.value.call && !removed.has(commit))", test: BRAIN_DB },
	{ name: "PR-17: the replay does not wait for an open call", file: BRAIN, from: "\t\t\tawait headsFree();\n\t\t\tconst landed", to: "\t\t\tconst landed", test: BRAIN_DB },
	{ name: "PR-17: the replay leaves a call's claim on the branch once the call ended without it", file: BRAIN, from: "for (const x of calls) if (!landed.has(x.w.event)) await remove(x.commit, x.w, now);", to: "", test: BRAIN_DB },
	{ name: "G-45: a removal the replay makes renders its READMEs at the removed write's time", file: BRAIN, from: "await remove(x.commit, x.w, now);", to: "await remove(x.commit, x.w, log.find((l) => l.commit === x.commit)?.at ?? now);", test: BRAIN_DB },
	// PR-17 G: the replay leaves a commit the general purge may have reached as it is.
	{ name: "spec 17: the replay acts on a commit whose event the general purge may have deleted", file: BRAIN, from: "return kept && Number(kept.seq) > 1 ? (kept.at as Date).getTime() + PURGE_MARGIN_MS : -Infinity;", to: "return -Infinity;", test: PURGE },
	{ name: "spec 17: the replay's horizon leaves no margin for control's clock", file: BRAIN, from: "(kept.at as Date).getTime() + PURGE_MARGIN_MS", to: "(kept.at as Date).getTime()", test: PURGE },
	{ name: "spec 17: the replay passes over every commit once the general chain is purged", file: BRAIN, from: "+ PURGE_MARGIN_MS : -Infinity", to: "+ Infinity : -Infinity", test: PURGE },
	// PR-17 H: the horizon and the events the replay checks come from one snapshot.
	{ name: "spec 17: the replay reads its horizon and the events it checks in separate snapshots", file: BRAIN, from: 'await c.query("begin isolation level repeatable read read only");', to: 'await c.query("begin");', test: PURGE },
	{ name: "PR-17: a removal leaves its directory's README listing the claim", file: BRAIN, from: "const files = { [w.path]: was, ...(await readmes(s, { [w.path]: was }, at)) };", to: "const files = { [w.path]: was };", test: CLAIM_TOOL },
	{ name: "L126: undoing a call's move takes the claim off the branch", file: BRAIN, from: 'const was = w.act === "propose" ? null : await', to: "const was = w ? null : await", test: BRAIN_DB },
	{ name: "L126: a move in a call queues behind the publisher's other writes", file: BRAIN, from: "(tx ? retried(() => transitionIn(m, tx)) : ", to: "(", test: BRAIN_DB },
	{ name: "L126: a call's move is no row of the lifecycle", file: BRAIN, from: "(!w.call || w.actor !== null)", to: '(!w.call || w.act === "propose")', test: BRAIN_DB },
	{ name: "repo: unwrite leaves the branch where it is", file: REPO, from: '["update-ref", BRANCH, parent, commit]', to: '["update-ref", BRANCH, commit, commit]', test: "packages/control/tools/claim.db.test.ts" },
	{ name: "repo: a bundle names its ref, not its commit", file: REPO, from: '.out.trim().split(" ")[0] ?? ""', to: '.out.trim().split(" ")[1] ?? ""', test: CYCLES_TEST },
	{ name: "repo: a restore leaves the branch unset", file: REPO, from: "file, `${BRANCH}:${BRANCH}`]", to: "file, BRANCH]", test: CYCLES_TEST },
	{ name: "worker: control sends the worker no token", file: WORKER, from: "...(token ? { authorization: `Bearer ${await token()}` } : {})", to: "...{}", test: BRAIN_UNIT },
	{ name: "worker: control keeps the worker's token past its expiry", file: WORKER, from: "if (cached && now() < cached.until) return cached.token;", to: "if (cached) return cached.token;", test: BRAIN_UNIT },
	{ name: "worker: control keeps the token until it expires, not five minutes before", file: WORKER, from: "until: expires - 300_000", to: "until: expires", test: BRAIN_UNIT },
	{ name: "L154: a claim's id finds no claim", file: BRAIN, from: 'const byId = parseId("memory_claim", c.path).ok;', to: "const byId = false;", test: BRAIN_DB },
	{ name: "L154: an id tells a caller that a claim it may not read exists", file: BRAIN, from: 'refuse(byId ? "unknown_claim" : "forbidden_scope")', to: 'refuse("forbidden_scope")', test: BRAIN_DB },
	{ name: "L154: an id tells a manager that a hidden claim of its role exists", file: BRAIN, from: 'perClaim && !byId ? "forbidden_scope"', to: 'perClaim ? "forbidden_scope"', test: BRAIN_DB },
	{ name: "worker: the identity endpoint is asked without its header", file: WORKER, from: '{ headers: { "X-IDENTITY-HEADER": header } }', to: "{ headers: {} }", test: BRAIN_UNIT },
];

// A child `node --test` that inherits NODE_TEST_CONTEXT reports to a parent runner that is not there, runs nothing and
// exits 0, so the child's environment drops it.
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const tests = (file: string): Failure | null => {
	try {
		execFileSync(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", join(process.cwd(), file)], { encoding: "utf8", stdio: "pipe", timeout: 600_000, maxBuffer: 64 << 20, env });
		return null;
	} catch (e) {
		return failure(e);
	}
};

answerCheck(".", PLANTS);
const only = process.argv.slice(2);
const chosen = PLANTS.filter((x) => !only.length || only.includes(x.name));
const lines: string[] = [];
// The unmutated baseline: each suite must pass as it stands, or a red run below proves nothing.
for (const file of new Set(chosen.map((p) => p.test))) {
	const started = performance.now();
	const f = await judged(async () => tests(file));
	if (f) {
		console.log(`BROKEN baseline ${file}: fails unmutated, ${f.text}; it ends: ${f.output.slice(-1500)}`);
		process.exit(1);
	}
	console.log(`ok   baseline ${file}: passes unmutated in ${((performance.now() - started) / 1000).toFixed(1)} s`);
}
for (const p of chosen) {
	const text = readFileSync(p.file, "utf8");
	const n = text.split(p.from).length - 1;
	if (n !== 1) {
		lines.push(`BROKEN ${p.name}: its target occurs ${n} times in ${p.file}`);
		continue;
	}
	writeFileSync(p.file, text.replace(p.from, () => p.to));
	try {
		const f = await judged(async () => tests(p.test));
		// RED_DIR keeps each plant's red log, to read.
		if (f && process.env.RED_DIR) writeFileSync(join(process.env.RED_DIR, `${p.name.replaceAll(/[^a-z0-9]+/gi, "-")}.log`), f.output);
		lines.push(f ? caught(p.name, f) : `FAIL ${p.name}: no test failed`);
	} finally {
		writeFileSync(p.file, text);
	}
}
for (const l of lines) console.log(l);
process.exit(lines.some(failsSuite) ? 1 : 0);
