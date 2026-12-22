// A whole console on a throwaway database, for the database tests, the perf check and the live script: a funded
// entity with two businesses, the roles, the owner key and the owner's passkey, control as office_control, the console
// reading as office_console, and a fake Entra tenant. DATABASE_URL names a superuser, as in the other packages'
// database tests. The console listens on localhost, the passkey's relying party.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileStore, retentionOf } from "../audit/store.ts";
import { readTranscript } from "../audit/transcripts.ts";
import pg from "pg";
import { accountDirectory } from "../control/authority/accounts.ts";
import { authority } from "../control/authority/authority.ts";
import { close, fund, hoursAfter, scratch, vectors, type World } from "../control/treasury/fixture.ts";
import { openTreasury, treasury } from "../control/treasury/treasury.ts";
import { delivery, objectivePort } from "../control/delivery/delivery.ts";
import { connectorPort } from "../control/provisioning/connectors.ts";
import { improvementControl } from "../control/improvement/improvement.ts";
import { ownerCapitalLimits } from "../control/ventures/limits.ts";
import { consoleListener } from "../control/loop/console.ts";
import { depositPort } from "../control/ledger/deposit.ts";
import { BANKS, statementImport } from "../control/ledger/upload.ts";
import { accepting } from "../control/loop/main.ts";
import { loadTaskTypes } from "../control/tasks/load.ts";
import { showResult, waitingResults } from "../control/tasks/waiting.ts";
import { taskControl } from "../control/tasks/tasks.ts";
import { type RoleTitle } from "../core/authority/kinds.ts";
import { signDocument } from "../core/authority/signed.ts";
import { type Over, softPasskey } from "../core/authority/soft-passkey.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId, type TaskId } from "../core/ids.ts";
import type { Instant, VendorKey } from "../core/treasury/keys.ts";
import { entra } from "./entra.ts";
import { fakeEntra } from "./fake-entra.ts";
import { reads } from "./read.ts";
import { controlClient } from "./control.ts";
import { consoleServer } from "./server.ts";

const operating = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
export const OWNER = { oid: "00000000-0000-4000-8000-0000000000aa", name: "Fixture Owner" };
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "worker", "controller"];
// A $28 a month plan with a 12-month term commits $336, above the CEO's $250 limit, so it routes to the owner.
export const PLAN = { period: "month", unit_cents: 2800, min_term_months: 12, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 } as const;
// Monthly plans with 12-month terms, each above the CEO's limit: each vendor's price in cents.
export const VENDORS = { "example-hosting": 2800, "example-storage": 2600, "example-analytics": 3100, "example-backup": 2700, "example-search": 2900 } as const;
export type Vendor = keyof typeof VENDORS;

// The console's socket listens first, on a port the kernel picks, so the passkey's origin is known before the console
// starts. Picking a port, closing it and listening on it later let another socket's bind take it in between, and a
// listen error in a before() hook hangs node:test with no output (the owner.db flake). A listen error now rejects.
const listening = () =>
	new Promise<ReturnType<typeof createServer>>((done, fail) => {
		const l = createServer();
		l.once("error", fail);
		l.listen(0, "127.0.0.1", () => done(l));
	});

export async function harness(tag: string, opts: { cents?: number; now?: () => Instant; enrolled?: boolean } = {}) {
	const s = await scratch(`console_${tag}`);
	const consoleUrl = new URL(s.url);
	consoleUrl.username = "office_console";
	const consolePool = new pg.Pool({ connectionString: consoleUrl.toString(), max: 8 });
	const owner = generateKeyPairSync("ed25519");
	const signing = generateKeyPairSync("ed25519");
	const T0 = new Date(Date.now() - 3_600_000).toISOString() as Instant;
	const http = await listening();
	const { port } = http.address() as AddressInfo;
	const base = `http://localhost:${port}`;
	const entity = newId("legal_entity") as LegalEntityId;
	// The owner's passkey: a software authenticator here, Chromium's virtual one in the live script. The operator's
	// step enrolls it with the owner key unless `enrolled` is false.
	const authenticator = softPasskey("localhost", base, entity);
	// The console's clock. A test moves it forward to expire a session.
	let skewMs = 0;
	const now = opts.now ?? (() => new Date(Date.now() + skewMs).toISOString() as Instant);

	const names = ["Ledgerline Templates", "Quiet Hours Audio"];
	const businesses = names.map(() => newId("business") as BusinessId);
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	for (const [i, b] of businesses.entries()) await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, $3, 'operating')", [b, entity, names[i]]);
	const biz = businesses[0] as BusinessId;
	const role = Object.fromEntries(TITLES.map((t) => [t, newId("role") as RoleId])) as Record<RoleTitle, RoleId>;
	for (const t of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" || t === "worker" ? biz : null, t]);
	const tty = newId("task_type");
	const task = newId("task") as TaskId;
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, biz, tty, role.worker]);
	await openTreasury(s.control, entity);
	const t = treasury(s.control, entity);
	await fund({ entity, t } as World, opts.cents ?? 2_000_000, T0);
	// The secrets the executor's vault holds, as `<connector> <reference>`: what a connector's vault exception asks after.
	const vault = new Set<string>();
	const a = authority({
		pool: s.control,
		entity,
		ownerKey: owner.publicKey,
		signingKey: signing.privateKey,
		operating,
		claims: async () => new Map(),
		vaultAbsent: async ({ connector, names }) => ({ absent: names.filter((n) => !vault.has(`${connector} ${n}`)) }),
	});
	const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => {
		if (!r.ok) throw new Error(`fixture refused: ${r.reason}`);
		return r.value;
	};
	if (opts.enrolled !== false) ok(await a.enrollPasskey(signDocument(authenticator.record, owner.privateKey)));
	for (const title of ["gm", "director", "ceo", "controller"] as const) ok(await a.delegate(signDocument({ role: role[title], kind: "spend", scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const hosting = "example-hosting" as VendorKey;
	for (const [i, [vendor, unit]] of Object.entries(VENDORS).entries()) {
		ok(await a.registerVendor({ vendor: vendor as VendorKey, merchant: `Example ${vendor.slice(8, 9).toUpperCase()}${vendor.slice(9)}`, checkout_domain: `billing${i}.example.com`, payment_ref: `card-on-file-${i}`, at: T0 }));
		ok(await a.recordQuote({ vendor: vendor as VendorKey, quoted_at: T0, ...PLAN, unit_cents: unit, source: "billing page" }));
	}

	// G-18's owner-capital limits, which the owner signs in the weekly batch and the CEO changes with submit.
	const limits = ownerCapitalLimits({ pool: s.control, entity, ownerKey: owner.publicKey });
	// control's taskControl, built as control's main builds it, with the same acceptance effects: the registry the
	// Results page reads, and the owner's acceptance of a result.
	const registry = loadTaskTypes();
	// Each acceptance the console hands control, as the console passed it, so a test sees which run it named.
	const accepts: Parameters<ReturnType<typeof taskControl>["acceptByPerson"]>[0][] = [];
	const tasks: ReturnType<typeof taskControl> = taskControl({
		pool: s.control,
		registry,
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		tz: "America/Denver",
		caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
		now: () => Date.parse(now()),
		onAccept: accepting((o, c) => tasks.open(o, c), () => Date.parse(now())),
	});
	await tasks.sync();
	const idp = await fakeEntra(OWNER);
	// The transcript store, a write-once fake under the policy's retention, which the owner reads through control.
	const transcriptDir = mkdtempSync(join(tmpdir(), `console-${tag}-`));
	const transcriptStore = fileStore(transcriptDir, retentionOf(operating.audit));
	// Control's /console routes on their own listener with a console key, and the console calling them through its client,
	// as the console's production main does (D11 b, L88).
	const consoleKey = randomBytes(32).toString("base64url");
	const policyVersion = async () => String((await s.control.query("select id from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.id);
	const serveConsole = consoleListener(consoleKey, {
		accounts: accountDirectory({ pool: s.control, entity }),
		authority: a,
		financing: depositPort({ pool: s.control, entity, policyVersion }),
		objectives: objectivePort(delivery({ pool: s.control, tasks, policy: operating }), entity, role.owner),
		connectors: connectorPort(s.control, entity, role.owner),
		improvements: { close: (x) => improvementControl({ pool: s.control, policy: operating.loop.improvement }).close({ ...x, entity, by: role.owner }) },
		statement: statementImport({ pool: s.control, entity, banks: BANKS, controller: role.controller, owner: role.owner, policyVersion }),
		transcripts: { read: (by, run, reason) => readTranscript(s.control, transcriptStore, entity, { role: role.owner, session: by }, run, reason) },
		capital: limits,
		results: { waiting: () => waitingResults(s.control, entity, registry), accept: (x) => (accepts.push(x), tasks.acceptByPerson(x)) },
		withheld: { read: (by, task, run) => showResult(s.control, registry, entity, { task, run, by: role.owner, session: by }) },
	});
	const controlHttp = await listening();
	controlHttp.on("request", (req, res) => void serveConsole(new URL(req.url ?? "/", "http://control").pathname, req, res).catch((e) => (console.error("control:", e), res.headersSent || res.writeHead(500).end())));
	const controlUrl = `http://127.0.0.1:${(controlHttp.address() as AddressInfo).port}`;
	const ports = controlClient(controlUrl, consoleKey);
	const server = consoleServer({
		entity,
		owner: role.owner,
		reads: reads(consolePool, entity),
		...ports,
		uploadBanks: BANKS,
		entra: entra({ authority: idp.authority, tenantId: idp.tenantId, clientId: idp.clientId, clientSecret: idp.clientSecret, redirectUri: `${base}/auth/callback`, ownerObjectId: OWNER.oid }),
		rpId: "localhost",
		secureCookies: false,
		operating,
		tz: "America/Denver",
		now,
	});
	http.on("request", (req, res) => server.emit("request", req, res));

	// A purchase the owner must approve: the hosting plan's renewal, $336 over its term.
	const purchase = (over: Record<string, unknown> = {}) => ({ kind: "purchase", entity, business: biz, vendor: hosting, account: "5400", category: "tools", ceilings: [], experiment: null, terms: PLAN, expires_at: hoursAfter(new Date().toISOString() as Instant, 24 * 7), ...over });
	// A $20 one-off purchase, which routes to an agent approver.
	ok(await a.registerVendor({ vendor: "example-domains" as VendorKey, merchant: "Example Domains", checkout_domain: "pay.example.org", payment_ref: "card-on-file-d", at: T0 }));
	ok(await a.recordQuote({ vendor: "example-domains" as VendorKey, quoted_at: T0, period: "once", unit_cents: 2000, min_term_months: 0, source: "price API" }));
	const submitOnce = async () =>
		ok(await a.submit({ requester: role.worker, task, draft: purchase({ vendor: "example-domains", terms: { ...PLAN, period: "once", unit_cents: 2000, min_term_months: 0 } }), at: new Date().toISOString() as Instant }));
	const submit = async (vendor: Vendor = "example-hosting") =>
		ok(await a.submit({ requester: role.worker, task, draft: purchase({ vendor, terms: { ...PLAN, unit_cents: VENDORS[vendor] } }), at: new Date().toISOString() as Instant }));

	// Copies of one real owner-routed request, each with its own id, digest, expiry and first hop, until n wait on the
	// owner. Returns how many wait.
	async function fill(n: number): Promise<number> {
		const waiting = async () =>
			Number((await s.admin.query(`select count(*) as n from action_request r join approval_hop h on h.action_request = r.id where r.state = 'pending_approval' and 'owner' = any (h.approvers)`)).rows[0].n);
		const seed = await submit("example-backup");
		await s.admin.query(
			`with src as (select * from action_request where id = $1), made as (
				insert into action_request (id, task, requester, digest, action, state)
				select 'req_' || lpad((i + (select count(*) from action_request))::text, 26, '0'), src.task, src.requester, encode(sha256(convert_to(src.digest || i, 'UTF8')), 'hex'),
					jsonb_set(src.action, '{expires_at}', to_jsonb(to_char((now() + make_interval(mins => 60 * 24 + i)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))), 'pending_approval'
				from src, generate_series(1, $2::int) i returning id)
			insert into approval_hop (action_request, hop, approvers, reason) select id, 1, '{owner}', 'routed' from made`,
			[seed.request, n - (await waiting())],
		);
		return waiting();
	}

	return {
		fill,
		accepts,
		vault,
		s,
		consolePool,
		entity,
		businesses,
		names,
		role,
		a,
		t,
		idp,
		owner,
		hosting,
		task,
		base,
		authenticator,
		// The operator's step: sign the record the passkey page shows with the owner key.
		operatorSigns: (record: Record<string, unknown>) => signDocument(record, owner.privateKey),
		skew(ms: number) {
			skewMs = ms;
		},
		submit,
		submitOnce,
		purchase,
		transcriptStore,
		limits,
		tasks,
		consoleKey,
		controlUrl,
		ports,
		// What the console's browser code puts in the signature field: the passkey's assertion over the body.
		signBody: (body: string, over?: Over) => authenticator.sign(body, over),
		async close() {
			await new Promise<void>((done) => http.close(() => done()));
			http.closeAllConnections();
			controlHttp.closeAllConnections();
			await new Promise<void>((done) => controlHttp.close(() => done()));
			await idp.close();
			await close(consolePool);
			await s.drop();
			rmSync(transcriptDir, { recursive: true, force: true });
		},
	};
}
export type Harness = Awaited<ReturnType<typeof harness>>;

// A browser stand-in for the tests: it keeps cookies, follows the sign-in redirects and finds each form's CSRF field.
export function client(base: string) {
	const jar = new Map<string, string>();
	const keep = (r: Response) => {
		for (const c of r.headers.getSetCookie()) {
			const [pair] = c.split(";");
			const [k, v] = (pair as string).split("=") as [string, string];
			if (/Max-Age=0/.test(c)) jar.delete(k);
			else jar.set(k, v);
		}
	};
	const headers = () => ({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") });
	// One request as it is, with the jar's cookies and no redirect followed.
	async function raw(url: string, init: RequestInit = {}) {
		const r = await fetch(new URL(url, base), { ...init, headers: { ...headers(), ...(init.headers ?? {}) }, redirect: "manual" });
		keep(r);
		return r;
	}
	async function go(url: string, init: RequestInit = {}): Promise<{ status: number; url: string; html: string }> {
		let r = await raw(url, init);
		let at = url;
		for (let hops = 0; r.status >= 300 && r.status < 400 && hops < 5; hops++) {
			at = new URL(r.headers.get("location") ?? "", at).toString();
			r = await fetch(at, { headers: at.startsWith(base) ? headers() : {}, redirect: "manual" });
			keep(r);
		}
		return { status: r.status, url: at, html: await r.text() };
	}
	let csrf = "";
	return {
		async signIn() {
			const r = await go(`${base}/signin`);
			csrf = /name="csrf" value="([^"]+)"/.exec(r.html)?.[1] ?? "";
			return r;
		},
		get: (path: string) => go(`${base}${path}`),
		post: (path: string, fields: Record<string, string>) =>
			go(`${base}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...fields }).toString() }),
		// A multipart/form-data post with one file, as the Statement page sends it.
		upload: (path: string, fields: Record<string, string>, file: { field: string; name: string; text: string }) => {
			const body = new FormData();
			for (const [k, v] of Object.entries({ csrf, ...fields })) body.append(k, v);
			body.append(file.field, new Blob([file.text], { type: "text/csv" }), file.name);
			return go(`${base}${path}`, { method: "POST", body });
		},
		forgetCsrf(value = "stale") {
			csrf = value;
		},
		raw,
	};
}
