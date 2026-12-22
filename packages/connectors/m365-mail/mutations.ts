// Plant one defect at a time in the Graph transport and the launch connectors' effects feeds (build plan PR-17, G-71)
// in a copy of the packages, and check that a named unit test fails: the transport's tests against a local server,
// with the mailbox's feed, or the processor's feed test against the fake Stripe. No database is needed.
// Arguments, if any, run only the mutations whose names contain one of them.
//   node packages/connectors/m365-mail/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const SUITES = { mail: ["packages/connectors/m365-mail", ["transport.unit.test.ts"]], processor: ["packages/connectors/processor", ["processor.unit.test.ts"]] } as const;
type Mutation = { name: string; file: string; from: string; to: string; suite: keyof typeof SUITES };

const T = "connectors/m365-mail/transport.ts";
const MAIL = "connectors/m365-mail/mail.ts";
const STRIPE = "connectors/processor/stripe.ts";
const all: Mutation[] = [
	{ name: "graph-drops-innererror", file: T, from: "e?.innererror, retryAfter(", to: "undefined, retryAfter(", suite: "mail" },
	{ name: "graph-token-never-expires", file: T, from: "held.secret === secret && o.now() < held.until", to: "held.secret === secret", suite: "mail" },
	{ name: "graph-401-resends-the-same-token", file: T, from: "\t\t\t\theld = null;\n", to: "", suite: "mail" },
	{ name: "graph-token-minted-every-call", file: T, from: "if (held && held.secret === secret && o.now() < held.until) return held.token;", to: "", suite: "mail" },
	{ name: "graph-token-shared-across-secrets", file: T, from: "held && held.secret === secret && ", to: "held && ", suite: "mail" },
	{ name: "graph-429-without-retry-after", file: T, from: `retryAfter(res.headers.get("retry-after"), o.now()));\n\t\t\t}`, to: "null);\n\t\t\t}", suite: "mail" },
	{ name: "mail-feed-stops-after-page-one", file: MAIL, from: `next: typeof link === "string" ? callFromLink(`, to: `next: false ? callFromLink(`, suite: "mail" },
	{ name: "mail-feed-stops-on-an-empty-page", file: MAIL, from: `next: typeof link === "string" ? callFromLink(`, to: `next: typeof link === "string" && a.value.length ? callFromLink(`, suite: "mail" },
	{ name: "mail-feed-wrong-kind", file: MAIL, from: `return { kind: "sent", ref:`, to: `return { kind: "received", ref:`, suite: "mail" },
	{ name: "mail-feed-names-no-key", file: MAIL, from: "ref: typeof key === \"string\" && key ? `sent:${key}`", to: "ref: false ? `sent:${key}`", suite: "mail" },
	{ name: "mail-feed-reads-before-the-window", file: MAIL, from: "sentDateTime ge ${filterTime(since)}", to: "sentDateTime ge ${filterTime(new Date(0).toISOString())}", suite: "mail" },
	{ name: "mail-feed-reads-past-the-window", file: MAIL, from: "sentDateTime lt ${filterTime(until)}", to: "sentDateTime lt ${filterTime(new Date(Date.parse(until) + 86_400_000).toISOString())}", suite: "mail" },
	{ name: "stripe-feed-stops-after-page-one", file: STRIPE, from: "return { effects, next: nextPage(PARSED, call, answer) };", to: "return { effects, next: null };", suite: "processor" },
	{ name: "stripe-feed-wrong-kind", file: STRIPE, from: `refund: "refund", payment_refund`, to: `refund: "charge", payment_refund`, suite: "processor" },
	{ name: "stripe-feed-reads-before-the-window", file: STRIPE, from: `"created[gte]": String(Math.floor(seconds(since))), "expand[]"`, to: `"created[gte]": "0", "expand[]"`, suite: "processor" },
	{ name: "stripe-feed-names-the-transaction", file: STRIPE, from: "PROVIDER_ID.test(source.id) ? source.id : String(t.id)", to: "PROVIDER_ID.test(source.id) ? String(t.id) : String(t.id)", suite: "processor" },
	{ name: "stripe-feed-reads-an-error-as-empty", file: STRIPE, from: "throw new Error(`stripe: ${call.operation} did not answer with a list`);", to: "return { effects: [], next: null };", suite: "processor" },
];

// Every package with each package's node_modules linked to the original.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "connectors-feed-mutant-"));
	cpSync(join(repo, "packages"), join(dir, "packages"), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
	for (const p of ["", "control", "connectors"].flatMap((p) => readdirSync(join(repo, "packages", p)).map((d) => join(p, d)))) {
		const modules = join(repo, "packages", p, "node_modules");
		if (existsSync(modules) && existsSync(join(dir, "packages", p))) symlinkSync(modules, join(dir, "packages", p, "node_modules"));
	}
	if (existsSync(join(repo, "node_modules"))) symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
	cpSync(join(repo, "spec"), join(dir, "spec"), { recursive: true });
	return dir;
}

async function suite(dir: string, m: Mutation): Promise<Failure | null> {
	const [folder, files] = SUITES[m.suite];
	try {
		await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...files], { cwd: join(dir, folder), env: process.env, maxBuffer: 1 << 26, timeout: 300_000 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

async function mutant(m: Mutation): Promise<string> {
	const source = readFileSync(join(repo, "packages", m.file), "utf8");
	const count = source.split(m.from).length - 1;
	if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
	const dir = copy();
	try {
		writeFileSync(join(dir, "packages", m.file), source.replace(m.from, () => m.to));
		const failed = await judged(() => suite(dir, m));
		return failed ? caught(m.name, failed) : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(join(repo, "packages"), all);
const only = process.argv.slice(2);
const chosen = only.length ? all.filter((m) => only.some((o) => m.name.includes(o))) : all;
let failed = 0;
for (const m of chosen) {
	const line = await mutant(m);
	console.log(line);
	if (failsSuite(line)) failed++;
}
console.log(failed ? `${failed} of ${chosen.length} mutations survived or broke the copy` : `ok: ${chosen.length} mutations caught`);
process.exit(failed ? 1 : 0);
