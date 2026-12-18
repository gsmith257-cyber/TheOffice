// Plant one PR-17 executor defect at a time in a copy of the repository, and check that the test named for it fails.
// `--check` only checks that each target text appears once. Arguments, if any, run only the mutations whose names
// contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/executor/mutations.ts [--check] [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { caught, type Failure, failsSuite, failure, judged } from "../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../..", import.meta.url));
const SUITES = {
	vault: ["packages/executor/vault.unit.test.ts"],
	arm: ["packages/executor/arm.unit.test.ts"],
	route: ["packages/executor/route.unit.test.ts"],
	send: ["packages/executor/infra/send.unit.test.ts"],
	reconcile: ["packages/executor/infra/reconcile.unit.test.ts"],
	runners: ["packages/executor/infra/runners.unit.test.ts"],
	main: ["packages/executor/main.unit.test.ts"],
	maindb: ["packages/executor/main.db.test.ts"],
	entry: ["packages/executor/entry.db.test.ts"],
	executordb: ["packages/executor/executor.db.test.ts"],
	processor: ["packages/connectors/processor/processor.unit.test.ts"],
	effectsdb: ["packages/connectors/processor/effects.db.test.ts"],
	processordb: ["packages/connectors/processor/processor.db.test.ts"],
	auditdb: ["packages/audit/audit.db.test.ts"],
	auditjobdb: ["packages/audit/job.db.test.ts"],
	pilotdb: ["packages/executor/deploy/pilot.db.test.ts"],
	maildb: ["packages/connectors/m365-mail/mail.db.test.ts"],
};
const PILOT_ROUTES = "PR-17: the executor's port previews a CI-green commit on the venture's own app, reads CI and a fix, and installs CI, and refuses a venture with no Container Apps connector";
const PILOT_PATH = "PR-17: a venture goes from preview through QA's check and an approved deploy.release to release.deployed, with control and the executor as processes";
type Suite = keyof typeof SUITES;
// The file is a path from the repository's root. `catches` is the name of the test that must fail.
type Mutation = { name: string; file: string; from: string; to: string; suite: Suite; catches: string };
const m = (name: string, file: string, from: string, to: string, suite: Suite, catches: string): Mutation => ({ name, file, from, to, suite, catches });
const VAULT = "packages/executor/vault.ts";
const ARM = "packages/executor/arm.ts";
const IDENTITY = "packages/executor/identity.ts";
const ROUTE = "packages/executor/route.ts";
const SEND = "packages/executor/infra/send.ts";
const RECONCILE = "packages/executor/infra/reconcile.ts";
const MAIN = "packages/executor/main.ts";
const ENTRY = "packages/executor/entry.ts";
const HOST = "packages/executor/host.ts";
const STRIPE_HOOK = "PR-17: the executor's public host takes a live Stripe connector's signed webhook, stores it once, and refuses a bad signature, a stale one and another connector";
const EXECUTOR = "packages/executor/executor.ts";
const TOOL_CALLS = "packages/db/migrations/0047_tool_calls.sql";
const STRIPE = "packages/connectors/processor/stripe.ts";
const AUDIT = "packages/audit/reconcile.ts";
const EXPLAINED = "G-71: a Stripe charge is explained only when its order names a hosted checkout its own connector opened";
const SALE_E2E = "G-71: a sale through the hosted checkout is explained, and a charge made at Stripe or naming an order no checkout opened is unexplained, within one window";

const all: Mutation[] = [
	m("the file vault accepts another environment's credential", VAULT, "return checked({ ref, environment: e.environment as Environment, secret: e.secret }, environment);", "return { ref, environment: e.environment as Environment, secret: e.secret };", "vault", "the file vault refuses another environment's credential and a live key in development"),
	m("Key Vault accepts another environment's credential", VAULT, "return checked({ ref, environment: environment as Environment, secret: body.value }, o.environment);", "return { ref, environment: environment as Environment, secret: body.value };", "vault", "Key Vault refuses another environment's credential and an untagged secret"),
	m("the file vault reads another scope's secret", VAULT, "x?.connector === connector && x.ref === ref", "x?.ref === ref", "vault", "the file vault returns a scope's secret with its environment tag"),
	m("an ARM error drops its code", ARM, 'throw new ArmError(res.status, typeof code === "string" ? code : "");', 'throw new ArmError(res.status, "");', "arm", "an ARM error answer throws its status and Resource Manager's code"),
	m("an ARM token is never sent", ARM, "{ authorization: `Bearer ${r.credential}` }", "{}", "arm", "ARM receives the request with the identity's token, and its answer comes back"),
	m("the identity's token is kept past its expiry", IDENTITY, "if (kept && o.now() < kept.until)", "if (kept)", "arm", "the managed identity's token is read with its header and client id, and kept until shortly before it expires"),
	m("the Send seam sends before the record", SEND, "await o.record?.(r, c);\n\t\treturn transport.send(r);", "const sent = transport.send(r);\n\t\tawait o.record?.(r, c);\n\t\treturn sent;", "send", "each call is recorded before it is sent, with the digest of the request that leaves"),
	m("the Send seam records under the owner stop", SEND, "\t\tif (await o.stopped()) throw new OwnerStopped(", "\t\tawait o.record?.(requestFor(m, c, \"\"), c);\n\t\tif (await o.stopped()) throw new OwnerStopped(", "send", "under an owner stop a call is neither recorded nor sent"),
	m("reconciliation withdraws a change that may still land", RECONCILE, "if (cfg.now() - a.started_at < landingMs) return", "if (false) return", "reconcile", "an ended deployment is recorded with its outcome, and one that can no longer land is withdrawn"),
	m("reconciliation records no ended deployment", RECONCILE, "const s: Settled = { call: a.call, outcome: found.outcome, receipt: found.receipt };\n\t\tawait cfg.record(s);", "const s: Settled = { call: a.call, outcome: found.outcome, receipt: found.receipt };", "reconcile", "an ended deployment is recorded with its outcome, and one that can no longer land is withdrawn"),
	m("one throwing lookup stops reconciliation", RECONCILE, "\t\t\t} catch (e) {\n\t\t\t\tthrew.push(", "\t\t\t} catch (e) {\n\t\t\t\tthrow e;\n\t\t\t\tthrew.push(", "reconcile", "one attempt whose lookup throws stops none after it, and the run reports it"),
	m("the internal port answers without its key", MAIN, 'if (!same(req.headers.authorization ?? "", `Bearer ${key}`)) return void res.writeHead(401).end();', "", "main", "the internal port answers only a request that carries its key"),
	m("control's client accepts an answer without the key", MAIN, 'if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(k, path, text)))', "if (false)", "main", "control's client refuses an answer that the key did not sign"),
	m("the forward to control serves an answer control did not sign", MAIN, 'if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) throw new Error(`control\'s answer to ${path} does not carry the key`);', "", "maindb", "PR-17: a confirmation or unsubscribe link the executor serves reaches control's port with the key and returns control's page, and an answer control did not sign is refused"),
	m("the confirmation route stays closed with control's address", MAIN, 'handle: env.CONTROL_URL ? controlForward(env.CONTROL_URL, internalKey, "/confirm", fetchFn) : unavailable', "handle: unavailable", "maindb", "PR-17: a confirmation or unsubscribe link the executor serves reaches control's port with the key and returns control's page, and an answer control did not sign is refused"),
	m("the main leaves the Graph host on the plain transport", MAIN, '"graph.microsoft.com": graphTransport({ tenant: env.M365_TENANT, clientId: env.M365_CLIENT_ID, now, fetchFn })', '"graph.microsoft.com": publicRead(fetchFn)', "maindb", "PR-17: with M365_TENANT and M365_CLIENT_ID the executor reads M365_MAILBOX's effects through Graph, its token minted from the vault's m365-mail/client-secret, and without them Graph has no transport"),
	m("the runner poll reads no ventures", MAIN, "ventures: venturesOf({ pool, entity: env.ENTITY, vm: env.GITLAB_VM, gitlab: glSend })", "ventures: () => []", "maindb", "PR-17: the runner poll reads its ventures from the database: a business with a live runner connector is polled, and one without is not"),
	m("the runner poll reads a runner connector that is not live", "packages/executor/infra/runners.ts", "c.provider = $2 and c.state = 'live' order by c.business", "c.provider = $2 order by c.business", "maindb", "PR-17: the runner poll reads its ventures from the database: a business with a live runner connector is polled, and one without is not"),
	m("a checkout opens for a venture winding down or closed", "packages/connectors/processor/receive.ts", "if (refused) throw new CheckoutRefused(refused);", "", "processordb", "G-43: a venture winding down or closed opens no checkout, refused by name before Stripe is called, and an operating one still opens"),
	m("the egress list misses a manifest host", MAIN, "manifests.flatMap((m) => m.endpoints)", "manifests.flatMap((m) => m.endpoints.slice(1))", "main", "the egress list holds every host of the live manifests, once each"),
	m("the main starts with a connector's credential of another environment", MAIN, "const started = await start({ pool, entity: env.ENTITY, environment, controlKey, adapters, vault, transport, clock }).catch(refused);", "const started = await start({ pool, entity: env.ENTITY, environment, controlKey, adapters, vault: async (c, r) => ({ ...(await vault(c, r).catch(() => ({ ref: r, secret: \"\" }))), environment }), transport, clock });", "maindb", "a live connector whose credential is tagged for another environment stops the start (G-26)"),
	m("the start skips recovery", ENTRY, "return { executor: ex, refused, recovered: await ex.recover(), failed: [] };", "return { executor: ex, refused, recovered: [], failed: [] };", "entry", "the entry's start runs recover() before any capability: a reply a crash left claimed is resolved and its draft deleted"),
	m("one throwing effects read stops the daily round", MAIN, "const r = await read(connector).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));", "const r = await read(connector);", "main", "one connector whose effects read throws is recorded as not read, and the round goes on with the rest"),
	m("a checkout row keeps only the digest of its key", EXECUTOR, "...(req.key === null ? {} : { key: req.key })", "", "executordb", "G-71: a hosted checkout's provider.called row keeps its call's key in plain, where the audit role reads it"),
	m("the migration accepts any tool name", TOOL_CALLS, "and exists (select from public.tool_operation o where o.provider = p_payload ->> 'tool' and o.operation = p_payload ->> 'operation'))", "and p_payload ? 'tool')", "maindb", "G-70: a company tool's call records its provider.called row only for a tool and operation that tool_operation lists, with no connector and no business"),
	m("a tool row with a business is accepted", TOOL_CALLS, "or not p_payload ? 'connector' and p_business is null", "or not p_payload ? 'connector'", "maindb", "G-70: a company tool's call records its provider.called row only for a tool and operation that tool_operation lists, with no connector and no business"),
	m("direct sends without recording", SEND, "\t\tawait o.record?.(r, c);\n", "", "send", "each call is recorded before it is sent, with the digest of the request that leaves"),
	m("the main's ARM sends are not recorded", MAIN, "armSend = direct(COMPUTE, transport, { credential: armToken, stopped, record: toolCalled({ pool, entity: env.ENTITY, tool: COMPUTE.provider }) });", "armSend = direct(COMPUTE, transport, { credential: armToken, stopped });", "maindb", "G-70: the executor with the company GitLab records each tool call's provider.called row before it sends it"),
	m("reconcile explains a charge by its order alone, without the checkout row", AUDIT, "where exists (\n\t\t\tselect from event p\n\t\t\twhere p.type = 'provider.called' and p.payload ->> 'connector' = w.connector and p.payload ->> 'operation' = 'checkout'\n\t\t\tand p.payload ->> 'key' = 'checkout/' || w.ord)`", "where w.ord is not null`", "auditdb", EXPLAINED),
	m("reconcile explains any charge", AUDIT, "return new Set([...sold.rows, ...r.rows].map((x) => x.k as string));", "return new Set([...sold.rows, ...r.rows].map((x) => x.k as string).concat(effects.filter((e) => e.kind === \"charge\").map(key)));", "auditdb", EXPLAINED),
	m("another connector's checkout explains a sale", AUDIT, "p.payload ->> 'connector' = w.connector and ", "", "auditdb", EXPLAINED),
	m("PR-17: the audit job lists a runner connector again", "packages/audit/job.ts", "c.state = 'live' and c.provider <> all($3)", "c.state = 'live' and $3::text[] is not null", "auditjobdb", "PR-17: reconcile leaves out a live connector whose provider has no effects feed, such as a venture's runner connector"),
	m("the Stripe feed drops the charge's order", STRIPE, ', ...(typeof order === "string" && ORDER.test(order) ? { order } : {}) }];', " }];", "processor", "G-71: the effects feed reads the window's balance transactions to the last page, as charges, refunds and payouts named by their source"),
	m("the Stripe feed asks for no expanded source", STRIPE, ', "expand[]": "data.source" }, body: null', " }, body: null", "effectsdb", SALE_E2E),
	m("the executor's effects read drops the order", EXECUTOR, "else if (t >= from && t < to) effects.push({ ...e, at: new Date(t).toISOString() });", "else if (t >= from && t < to) effects.push({ kind: e.kind, ref: e.ref, at: new Date(t).toISOString(), amount_cents: e.amount_cents });", "executordb", "G-71: the window read compares effect times as instants, whatever offset the provider writes them in, stores them in UTC, and keeps each effect's order"),
	m("an unknown host goes to some transport", ROUTE, "const t = Object.hasOwn(routes, r.host) ? routes[r.host] : undefined;", "const t = routes[r.host] ?? Object.values(routes)[0];", "route", "a host with no transport is refused before anything leaves"),
	// Stage B1: control's port as the executor calls it, and the executor's rollback and mail routes.
	m("the executor takes control's unsigned answer", MAIN, 'if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) throw new Error(`control\'s answer to ${path} does not carry the key`);', "", "main", "PR-17: the deployer's recheck asks control's port with the key and takes only control's signed answer"),
	m("the deployer's recheck asks control nothing", MAIN, '(await post<{ refusal: string | null }>("/releases/recheck", { action, release })).refusal', "null", "main", "PR-17: the deployer's recheck asks control's port with the key and takes only control's signed answer"),
	m("the rollback route answers without the deployer", MAIN, '"/rollback": async (b) => deployed().rollback({ business: String(b.business), release: String(b.release), check: String(b.check), at: String(b.at) }),', '"/rollback": async () => ({ revision: "" }),', "maindb", "PR-17: control's rollback, mail subscriptions and isolation ports reach the executor's deployer and Graph, and each answers only what it ran"),
	m("the mail subscriptions route keeps nothing", MAIN, "(inbound ? keepSubscriptions(inbound, String(b.at) as Instant) : Promise.resolve({ renewed: 0, created: 0 }))", "Promise.resolve({ renewed: 0, created: 0 })", "maindb", "PR-17: control's rollback, mail subscriptions and isolation ports reach the executor's deployer and Graph, and each answers only what it ran"),
	m("the isolation test reads with the scan app's token", MAIN, "const r = await isolationReport(get, { base: GRAPH, appToken, scanToken,", "const r = await isolationReport(get, { base: GRAPH, appToken: scanToken, scanToken,", "maindb", "PR-17: control's rollback, mail subscriptions and isolation ports reach the executor's deployer and Graph, and each answers only what it ran"),
	m("the scheduled effects read covers one interval, not two", MAIN, "iso(now() - 2 * RECONCILE_MS)", "iso(now() - RECONCILE_MS)", "maindb", "G-71: two scheduled effects reads a day apart, then a reconcile, list and judge a mail sent in the seconds between the two reads' last days"),
	m("PR-17: the public host mounts no Stripe webhook route", MAIN, "stripe: { path: STRIPE_PATH, handle: stripeWebhook },", "", "maindb", STRIPE_HOOK),
	m("PR-17: the public host drops Stripe's signature header", HOST, 'signature: [req.headers["stripe-signature"]].flat()[0] ?? ""', 'signature: ""', "maindb", STRIPE_HOOK),
	m("PR-17: the executor watches every entity's mail connectors", ENTRY, "where b.entity = $1 and c.provider = 'm365-mail'", "where $1::text is not null and c.provider = 'm365-mail'", "maindb", "PR-17: control's rollback, mail subscriptions and isolation ports reach the executor's deployer and Graph, and each answers only what it ran"),
	m("the load takes a runner connector for a provider to load", EXECUTOR, "and c.state = 'live' and c.provider <> all($2) order by c.id", "and c.state = 'live' and $2::text[] is not null order by c.id", "executordb", "PR-17: a venture's live runner connector is not the executor's to load, while a live connector of a provider with no adapter is still refused"),
	m("G-25: inbound mail is stored as Graph sent it", "packages/connectors/m365-mail/store.ts", "for (const m of r.messages.map(redacted))", "for (const m of r.messages)", "maildb", "G-25: an inbound mail's subject and body are stored through core's store redactor, so no token, card, address or phone lands in mail_message"),
	m("the runner job keeps the business id's prefix", "packages/executor/infra/runners.ts", 'business.slice(business.indexOf("_") + 1).toLowerCase()', "business.toLowerCase()", "runners", "PR-17: every business id maps to one valid Container Apps job name, the one infra/gitlab's template gives it"),
	// PR-17 B5: the new venture's deploy path in the running executor.
	m("a preview names a Container Apps connector that is not live", MAIN, "and c.provider = $3 and c.state = 'live' order by c.id limit 1", "and c.provider = $3 and c.state <> 'proposed' order by c.id limit 1", "pilotdb", PILOT_ROUTES),
	m("the install route drops control's license exceptions", MAIN, "const exceptions = Array.isArray(b.exceptions) ? b.exceptions.map(String) : [];", "const exceptions: string[] = [];", "pilotdb", PILOT_ROUTES),
	m("the preview route previews nothing", MAIN, '"/deploy/preview": (b) => deployed().preview(', '"/deploy/preview": async (b) => ({ ok: true, revision: String(b.app) }) ?? deployed().preview(', "pilotdb", PILOT_ROUTES),
	m("a preview goes out with no connector", "packages/executor/deploy/deploy.ts", 'if (connector === null) return { ok: false, reason: "no_connector", detail: `${x.business} has no live Container Apps connector` };', "", "pilotdb", PILOT_ROUTES),
	// Control's dispatch of an approved deploy.release, run from its tick, and QA's check through decide (PR-17's path).
	m("control's tick sends no approved release", "packages/control/loop/main.ts", "releasing ??= track(releaseDue(clock.now()).then(logDispatched).catch(failed)).finally(() => (releasing = null));", "", "pilotdb", PILOT_PATH),
	m("an approved release is issued without its reservation", "packages/control/delivery/release.ts", 'if (q.state === "approved") {', 'if (q.state === "none") {', "pilotdb", PILOT_PATH),
	m("the dispatch looks for another entity's releases", "packages/control/delivery/release.ts", "where q.action ->> 'entity' = $1 and", "where q.action ->> 'entity' <> $1 and", "pilotdb", PILOT_PATH),
	m("the executor's capability never reaches it", "packages/control/delivery/release.ts", "outcome: issued.ok ? await cfg.execute({ payload: issued.value.payload, signature: issued.value.signature }) :", "outcome: issued.ok ? { ok: true } :", "pilotdb", PILOT_PATH),
	m("QA's decide on a preview reaches no check", "packages/control/tools/server.ts", "const r = await cfg.delivery.checkPreview({", "const r = await (async (_: unknown) => ({ ok: true as const, preview_check: \"0\", tickets: [] }))({", "pilotdb", PILOT_PATH),
	// PR-17 (B6): control's own entry serves QA's release check and the GM's launch plan on its /tool route.
	m("control's /tool serves no release check", "packages/control/loop/main.ts", "delivery: { checkPreview: rel.checkPreview }, provisioning: prov", "provisioning: prov", "pilotdb", PILOT_PATH),
	m("control's /tool serves no launch plan", "packages/control/loop/main.ts", "delivery: { checkPreview: rel.checkPreview }, provisioning: prov", "delivery: { checkPreview: rel.checkPreview }", "pilotdb", PILOT_PATH),
];

// The repository without its git data, with each node_modules folder linked to the original's.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "executor-mutant-"));
	cpSync(repo, dir, { recursive: true, filter: (src) => ![".git", ".claude", "node_modules"].includes(basename(src)) });
	const linked = ["", ...["packages", "packages/control", "packages/connectors"].flatMap((p) => readdirSync(join(repo, p)).map((d) => join(p, d)))];
	for (const p of linked) if (existsSync(join(repo, p, "node_modules")) && existsSync(join(dir, p))) symlinkSync(join(repo, p, "node_modules"), join(dir, p, "node_modules"));
	return dir;
}

// What failed, or null when every suite passes. The runs are capped in time, since a kill is not a catch.
async function suites(dir: string, names: readonly Suite[]): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", "--test-timeout=120000", ...names.flatMap((n) => SUITES[n])], { cwd: dir, env: process.env, maxBuffer: 1 << 26, timeout: 15 * 60_000 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

function planted(x: Mutation): string {
	const source = readFileSync(join(repo, x.file), "utf8");
	const count = source.split(x.from).length - 1;
	if (count !== 1) throw new Error(`the target text appears ${count} times in ${x.file}, not once`);
	return source.replace(x.from, () => x.to);
}

async function mutant(x: Mutation): Promise<string> {
	let source: string;
	try {
		source = planted(x);
	} catch (e) {
		return `FAIL ${x.name}: ${(e as Error).message}`;
	}
	const dir = copy();
	try {
		writeFileSync(join(dir, x.file), source);
		const failed = await judged(() => suites(dir, [x.suite]));
		if (!failed) return `FAIL ${x.name}: the tests still pass`;
		if (!failed.broken && !failed.text.split("; ").includes(x.catches)) return `FAIL ${x.name}: "${x.catches}" passed, and only ${failed.text} failed`;
		return caught(x.name, failed);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const args = process.argv.slice(2);
const check = args.includes("--check");
const names = args.filter((a) => a !== "--check");
const mutations = names.length ? all.filter((x) => names.some((n) => x.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
if (check) {
	const bad = mutations.flatMap((x) => {
		try {
			planted(x);
			return [];
		} catch (e) {
			return [`FAIL ${x.name}: ${(e as Error).message}`];
		}
	});
	console.log(bad.length ? bad.join("\n") : `all ${mutations.length} targets appear once`);
	process.exit(bad.length ? 1 : 0);
}
const baseline = copy();
const broken = await suites(baseline, [...new Set(mutations.map((x) => x.suite))]).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(`FAIL the unmutated copy fails: ${broken.text}`);
	process.exit(1);
}
const lines: string[] = [];
for (const x of mutations) console.log((lines[lines.length] = await mutant(x)));
const survived = lines.filter(failsSuite).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught`);
process.exit(survived ? 1 : 0);
