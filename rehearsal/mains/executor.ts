// The night's executor (lead decision L23). It reads packages/executor/main.ts's environment, plus OFFICE_CLOCK_FILE
// and REHEARSAL_REQUESTS (the file the fakes' request log is appended to), builds every provider as an in-process fake
// and starts the executor on the offset clock:
//   - Stripe, Mercury, Graph with its token host, and SendGrid answer through fakeFetch, so the real HTTPS transports build
//     each request as in production;
//   - the internal GitLab and Azure (compute and Container Apps) go in through startExecutor's `transports`, since the
//     GitLab transport is not fetch.
// The adapters are the launch adapters, with the Microsoft 365 and SendGrid manifests marked for development. Its one ready line is
// the entry's executor.started line. Over the IPC channel the driver acts as a customer, or a person at a provider's
// dashboard, would: pay, dispute, mail, and a customer record at Stripe. For the pilot it also builds the venture's
// stack as an applied launch plan would leave it, pushes a commit and runs its CI on the venture's runner, and reads an
// app's live revision.
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { type Environment, parseManifest } from "../../packages/core/connector/manifest.ts";
import type { BusinessId, ConnectorId, CustomerId, LegalEntityId } from "../../packages/core/ids.ts";
import { calls, gitlab, MANIFEST as GITLAB_MANIFEST, projectPath } from "../../packages/connectors/gitlab/gitlab.ts";
import { FakeGitLab } from "../../packages/connectors/gitlab/fake.ts";
import { gitOf } from "../../packages/connectors/gitlab/fake-git.ts";
import { FakeGraph, GraphError } from "../../packages/connectors/m365-mail/fake.ts";
import { GRAPH_APP_ID } from "../../packages/connectors/m365-mail/isolation.ts";
import { m365Mail } from "../../packages/connectors/m365-mail/mail.ts";
import { approvedBody, mailIdentity } from "../../packages/connectors/m365-mail/store.ts";
import pg from "pg";
import { FakeMercury } from "../../packages/connectors/mercury/fake.ts";
import { BANK_FEED_TOKEN, MERCURY_SANDBOX_HOST } from "../../packages/connectors/mercury/feed.ts";
import { FakeStripe } from "../../packages/connectors/processor/fake.ts";
import { MANIFEST as STRIPE, Stripe } from "../../packages/connectors/processor/stripe.ts";
import { FakeSendGrid } from "../../packages/connectors/sendgrid/fake.ts";
import { MANIFEST as SENDGRID, sendgrid } from "../../packages/connectors/sendgrid/sendgrid.ts";
import type { Adapter, Request, Transport } from "../../packages/executor/connector.ts";
import { refundWebhooks } from "../night.ts";
import { ciImage, FakeContainerApps, FakeRegistry } from "../../packages/executor/deploy/fake.ts";
import { registryOf } from "../../packages/executor/deploy/image.ts";
import { withInboundWrites } from "../../packages/executor/entry.ts";
import { FakeAzure } from "../../packages/executor/infra/fake.ts";
import type { Get } from "../../packages/executor/web/get.ts";
import { SEARCHES } from "../../packages/core/web/sites.ts";
import { runnerJob } from "../../packages/core/infra/runner-job.ts";
import { CHECKOUT_PATH, type ExecutorEnv, executorPorts, INTERNAL_KEY, NOTIFY_PATH, SIGNUP_PATH, STRIPE_PATH, StartRefused, startExecutor } from "../../packages/executor/main.ts";
import { type FileEntry, fileVault, PROCESS_SCOPE } from "../../packages/executor/vault.ts";
import { executorClock, offsetClock } from "../clock.ts";
import { fakeFetch, withControl } from "../fetch.ts";
import { DISPUTE_DAYS } from "../policy.ts";
import { answer, need } from "./ipc.ts";

const e = process.env;
const c = offsetClock(need("OFFICE_CLOCK_FILE"));
const clock = { ...executorClock(c), every: c.every };
const requests = need("REHEARSAL_REQUESTS");
// The fakes' own tokens. Each is a fake's, not a provider's, and none leaves this process.
const SCAN_TOKEN = "graph-scan-token-rehearsal";
// The fake Stripe signs its webhooks with the endpoint secret the vault holds for the connector, as Stripe signs with
// the secret the operator copied into the vault, and sends each to the executor's public host (STRIPE_PATH).
const VAULTED = JSON.parse(readFileSync(need("VAULT"), "utf8")) as FileEntry[];
const HOOKS = VAULTED.find((x) => x.ref === "stripe-webhook-secret");
const stripe = new FakeStripe(HOOKS?.secret ?? "webhook-secret-rehearsal", c.nowMs);
// A venture's own stripe connector, which its launch plan's Stripe step writes, has an account of its own at the fake,
// with its own restricted key and webhook secret, since the processor's code reads one account per connector: receive.ts
// stores each delivery under its connector's business, and the backfill and the effects read the whole account. Its
// calls reach it by their key. After a restart the accounts come back from the vault, without their charges.
// Each account answers through refundWebhooks, which sends Stripe's charge.refunded to the connector's endpoint for a
// refund made there (L69), once the executor's public host is up.
const accounts = new Map<string, Transport>();
let deliverRefund = async (connector: string, _d: { header: string; body: string }): Promise<unknown> => {
	throw new Error(`the executor's host is not up for ${connector}'s charge.refunded`);
};
const ventureStripe = new Map<string, FakeStripe>();
// The fake account behind each key, so a checkout session records the account its customer pays at.
const accountOf = new Map<string, FakeStripe>();
const openAccount = (connector: string, key: string, account: FakeStripe) => (accounts.set(key, refundWebhooks(account, (d) => deliverRefund(connector, d))), accountOf.set(key, account), ventureStripe.set(connector, account), account);
for (const k of VAULTED.filter((x) => x.ref === "stripe-restricted-key" && x.connector !== HOOKS?.connector)) {
	const hook = VAULTED.find((x) => x.connector === k.connector && x.ref === "stripe-webhook-secret");
	if (hook) openAccount(k.connector, k.secret, new FakeStripe(hook.secret, c.nowMs));
}
// Each hosted checkout session the executor opens, by the page Stripe answers, with the account it opened at and what
// it charges, so the customer the host sends to that page pays at that account for that order.
const sessions = new Map<string, { account: FakeStripe; amount: number; metadata: Record<string, string> }>();
const stripeHost: Transport = {
	send: async (r: Request) => {
		const answer = await (accounts.get(r.credential) ?? stripe).send(r);
		const account = accountOf.get(r.credential) ?? stripe;
		if (r.method === "POST" && r.path === "/v1/checkout/sessions") {
			const b = r.body as { metadata?: Record<string, string>; line_items?: { price_data?: { unit_amount?: number } }[] };
			sessions.set(String((answer as { url?: unknown }).url), { account, amount: Number(b.line_items?.[0]?.price_data?.unit_amount), metadata: b.metadata ?? {} });
		}
		return answer;
	},
};
// The fake tenant (L61 D). Each business has its own Entra app and shared mailbox, which the operator registers and
// writes into the vault under the business's m365-mail connector: its client id, client secret and mailbox. Entra mints
// a token only for an app's own id and secret, and FakeGraph serves each app's token its own mailbox alone, as the
// app's Exchange RBAC scope does. A venture's app the operator registers in the night (`mailboxApp` below) joins it, and
// after a restart every app comes back from the vault.
const tenantApps = new Map<string, { secret: string; mailbox: string }>();
const scopes = new Map<string, string[]>();
const tokenOf = (clientId: string) => `graph-token-${clientId}`;
const registerApp = (clientId: string, secret: string, mailbox: string) => (tenantApps.set(clientId, { secret, mailbox }), scopes.set(tokenOf(clientId), [mailbox]));
for (const id of VAULTED.filter((x) => x.ref === "m365-mail/client-id")) {
	const of = (ref: string) => VAULTED.find((x) => x.connector === id.connector && x.ref === ref)?.secret;
	const [secret, box] = [of("m365-mail/client-secret"), of("m365-mail/mailbox")];
	if (secret && box) registerApp(id.secret, secret, box);
}
const SCAN_SECRET = VAULTED.find((x) => x.connector === PROCESS_SCOPE && x.ref === "m365/scan-client-secret")?.secret;
const graph = new FakeGraph(scopes, c.nowMs);
// Entra mints one token per app, for its own client id and secret: a business app's reads only its mailbox, and the
// isolation test's scan app reads the tenant's directory. Any other id or secret is refused, as invalid_client.
const entra: Transport = {
	send: async (r: Request) => {
		const [id, secret] = [String(r.body?.client_id ?? ""), String(r.body?.client_secret ?? "")];
		const own = id === e.M365_SCAN_CLIENT_ID ? SCAN_SECRET : tenantApps.get(id)?.secret;
		if (own === undefined || secret !== own) throw new GraphError(401, "invalid_client");
		return { token_type: "Bearer", expires_in: 3599, access_token: id === e.M365_SCAN_CLIENT_ID ? SCAN_TOKEN : tokenOf(id) };
	},
};
// Graph: mail goes to FakeGraph. The weekly isolation test (G-27) reads one page of each business's inbox with that
// business's app's token, which lists nothing here, and FakeGraph denies that token every other mailbox. The directory
// the scan reads is a tenant set up by the runbook: Graph's own service principal, with no application permission
// assigned on it, and no role-assignable group or Entra role, so every other read of it lists nothing.
const MAIL_PATHS = /^\/v1\.0\/(users|subscriptions)(\/|$)/;
const INBOX_READ = /^\/v1\.0\/users\/([^/]+)\/mailFolders\/inbox\/messages$/;
const directory = (r: Request): unknown => (r.path === "/v1.0/servicePrincipals" && r.query.$filter === `appId eq '${GRAPH_APP_ID}'` ? { value: [{ id: "sp-graph-rehearsal", appRoles: [] }] } : { value: [] });
const graphHost: Transport = {
	send: async (r: Request) => {
		const box = INBOX_READ.exec(r.path)?.[1];
		if (box !== undefined && (scopes.get(r.credential) ?? []).includes(decodeURIComponent(box))) return { value: [] };
		return MAIL_PATHS.test(r.path) ? graph.send(r) : directory(r);
	},
};
const azure = new FakeAzure(clock, "arm-token-rehearsal");
// A deployment still runs at its first poll and has ended at its second. The driver waits real seconds for each poll, so
// the three minutes a unit test gives one would cost the night a minute and a half each.
azure.deployMs = 10_000;
const apps = new FakeContainerApps("arm-token-rehearsal", c.nowMs);
// One Resource Manager: a template deployment that succeeds on the fake Azure makes its container apps, as control's
// apply of a launch plan's app step through the executor's /infra/apply deploys it (L32, L48).
// Azure's registrar and DNS (L64, L156): a deployment's Microsoft.DomainRegistration/domains resource registers its domain
// with the tags, auto-renew and privacy the template gives, as an App Service domain purchase does, once the DNS zone of
// that name stands. A deployment of a runner job makes the job, with the values its plan gave.
const zones = new Set<string>();
const domains = new Map<string, { tags: Record<string, string>; autoRenew: boolean; privacy: boolean }>();
const jobs = new Map<string, Record<string, string>>();
const register = (body: unknown): void => {
	type Resource = { type?: unknown; name?: unknown; tags?: Record<string, unknown>; properties?: { autoRenew?: unknown; privacy?: unknown } };
	const p = (body as { properties?: { template?: { resources?: Resource[] }; parameters?: Record<string, { value?: unknown }> } } | null)?.properties ?? {};
	const given = Object.fromEntries(Object.entries(p.parameters ?? {}).map(([k, v]) => [k, String(v.value)]));
	const value = (x: unknown): string => {
		const m = typeof x === "string" ? /^\[parameters\('([^']+)'\)\]$/.exec(x) : null;
		return String(m ? given[m[1]!] : x);
	};
	for (const r of p.template?.resources ?? []) {
		const name = value(r.name);
		if (r.type === "Microsoft.Network/dnsZones") zones.add(name);
		if (r.type === "Microsoft.App/jobs") jobs.set(runnerJob(given.business as BusinessId), given);
		if (r.type === "Microsoft.DomainRegistration/domains" && zones.has(name) && !domains.has(name))
			domains.set(name, { tags: Object.fromEntries(Object.entries(r.tags ?? {}).map(([k, v]) => [k, value(v)])), autoRenew: r.properties?.autoRenew === true, privacy: r.properties?.privacy === true });
	}
};
azure.onDeployed = (body) => {
	register(body);
	void apps.deploy(body);
};
// GitLab keeps its data when the executor restarts, as at the day-10 restore drill (L40): this main saves the fake in
// the night's work folder, beside the vault, when it stops, and the next start loads it.
const GITLAB_SAVED = join(dirname(need("OFFICE_CLOCK_FILE")), "work", "gitlab.json");
const gl = new FakeGitLab({ automationToken: "gitlab-token-rehearsal", libraryToken: "gitlab-library-token-rehearsal" });
if (existsSync(GITLAB_SAVED)) gl.load(readFileSync(GITLAB_SAVED, "utf8"));
// The operator's step 3 of the library group (docs/runbooks/gitlab.md): the project of the company's first code item.
else gl.libraryProject("site-starter", { "index.html": "<h1>{{business_name}}</h1>\n", ".gitlab-ci.yml": "pages: true\n" });
// Its git side, which the night's sandboxed sessions clone from and push to (mains/sandbox.ts).
const git = gitOf(gl);
await new Promise<void>((r) => git.server.listen(0, "127.0.0.1", () => r()));
// The entity's checking account, which the bank.feed cycle reads with the read-only token the vault holds (L121). The
// bank keeps its transactions through a restart, as GitLab keeps its data.
const BANK_SAVED = join(dirname(GITLAB_SAVED), "bank.json");
const bank = new FakeMercury(VAULTED.find((x) => x.connector === PROCESS_SCOPE && x.ref === BANK_FEED_TOKEN)?.secret ?? "");
if (existsSync(BANK_SAVED)) bank.load(readFileSync(BANK_SAVED, "utf8"));
// Each venture's runner job runs its CI jobs on ciImage with its runner's token.
const runnerTokens = new Map<string, string>();
const runCi = ciImage(gl, runnerTokens);
azure.onExecution = runCi;
// With GITLAB_VM, the internal GitLab's VM exists on the fake Azure, deallocated, and the executor's managed identity
// answers through fakeFetch with the fake Azure's token. gitlab.com answers the version check's release list.
const IDENTITY = "identity.rehearsal.internal";
if (e.GITLAB_VM) {
	azure.addVm(e.GITLAB_VM.split("/").pop()!);
	e.AZURE_CLIENT_ID ??= "00000000-0000-4000-8000-0000000000c1";
	e.IDENTITY_ENDPOINT ??= `http://${IDENTITY}/msi/token`;
}
// The company's subscription, which the owner's Azure account exception names (L82 D1 a): VENTURE_APPS's, or a fixed id.
azure.addSubscription(String(e.VENTURE_APPS ?? "00000000-0000-4000-8000-0000000000a1").split("/")[0]!, "Office company");
const identity: Transport = { send: async () => ({ access_token: "arm-token-rehearsal", expires_on: String(Math.floor(c.nowMs() / 1000) + 3600) }) };
const releases: Transport = { send: async () => [{ tag_name: "v17.6.0", released_at: "2026-12-10T00:00:00.000Z" }] };
// The ventures' registry (L141) builds each venture's image from its commit, and a built image is the site its app serves.
const registry = e.VENTURE_REGISTRY ? new FakeRegistry({ token: "arm-token-rehearsal", now: c.nowMs, sites: apps.sites, name: registryOf(e.VENTURE_REGISTRY).registry }) : null;
// One ARM host: the ventures' apps and their registry go to their fakes, and the VM and the runners' jobs to compute's.
const arm: Transport = { send: (r: Request) => (r.path.includes("/providers/Microsoft.App/containerApps/") ? apps : registry && r.path.includes("/providers/Microsoft.ContainerRegistry/") ? registry : azure).send(r) };

const env: ExecutorEnv = {
	OFFICE_ENV: need("OFFICE_ENV") as Environment,
	DATABASE_URL: need("DATABASE_URL"),
	ENTITY: need("ENTITY") as LegalEntityId,
	VAULT: need("VAULT"),
	HOST_PORT: Number(e.HOST_PORT ?? 0),
	INTERNAL_PORT: Number(need("INTERNAL_PORT")),
	PUBLIC_BASE: need("PUBLIC_BASE"),
	// The fake GitLab's ventures group, where an executed gitlab.create_project makes each venture's project (A14).
	GITLAB_VENTURES_GROUP: gl.group.id,
	...(e.GITLAB_VM ? { GITLAB_VM: e.GITLAB_VM, GITLAB_LOCATION: e.GITLAB_LOCATION ?? "" } : {}),
	...(e.OFFICE_CONTROL_URL ? { CONTROL_URL: e.OFFICE_CONTROL_URL } : {}),
	...(e.VENTURE_APPS ? { VENTURE_APPS: e.VENTURE_APPS } : {}),
	...(e.VENTURE_REGISTRY ? { VENTURE_REGISTRY: e.VENTURE_REGISTRY } : {}),
	...(e.VENTURE_PULL_IDENTITY ? { VENTURE_PULL_IDENTITY: e.VENTURE_PULL_IDENTITY } : {}),
	...(e.M365_TENANT ? { M365_TENANT: e.M365_TENANT } : {}),
	...(e.M365_SCAN_CLIENT_ID ? { M365_SCAN_CLIENT_ID: e.M365_SCAN_CLIENT_ID } : {}),
	...(e.M365_SCOPE_CHANGED_AT ? { M365_SCOPE_CHANGED_AT: e.M365_SCOPE_CHANGED_AT } : {}),
	...(e.M365_DENY ? { M365_DENY: e.M365_DENY.split(",").filter(Boolean) } : {}),
	...(e.M365_OUTSIDE ? { M365_OUTSIDE: e.M365_OUTSIDE.split(",").filter(Boolean) } : {}),
};

// The repository's Microsoft 365 manifest is for production; the night's is for development, its recovery check done.
const VERIFIED = "2026-12-01T00:00:00.000Z";
const M365 = JSON.parse(readFileSync(new URL("../../packages/connectors/m365-mail/manifest.json", import.meta.url), "utf8"));
const m365Manifest = { environment: "development", account: { ...M365.account, owner_recoverable_verified_at: VERIFIED } };
// SendGrid's too (L44 E4): a development manifest sends each new message in SendGrid's sandbox mode, as the fake checks.
const sendgridManifest = { environment: "development", account: { ...(SENDGRID.account as object), owner_recoverable_verified_at: VERIFIED } };
// The key the night's fake SendGrid account takes: run.ts puts it in the operating venture's connector scope, and
// sendgridAccount in a new venture's. The account's sent messages hold a contact change's confirmation link for the
// customer to post.
const SENDGRID_KEY = "sendgrid-key-rehearsal";
const sendgridHost = new FakeSendGrid(SENDGRID_KEY);
const CONFIRM_LINK = /\/confirm\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;
// The GitLab VM's idle minutes in the night: runners.dispatch's night deadline (CADENCE in mains/control.ts), 30 minutes
// past its hourly interval, so the VM outlasts one dispatch interval after its last work.
const NIGHT_IDLE_MINUTES = 90;
// The fake Stripe's terms: its dispute window is the rehearsal policy's 7 days (L10), so the start check that a
// holdback covers the window (G-14) still runs, and a venture can close inside one night.
class NightStripe extends Stripe {
	override readonly manifest: unknown = { ...STRIPE, environment: "development", account: { ...(STRIPE.account as object), owner_recoverable_verified_at: VERIFIED }, disputes: { ...(STRIPE.disputes as object), window_days: DISPUTE_DAYS } };
}

// Every public site the web reader asks (L143). Each offers an AI its text in robots.txt, answers a search with one
// result and a page with one paragraph, so no read leaves the machine.
const publicSite: Get = async (url) => {
	const answer = (type: string, body: string) => ({ status: 200, type, charset: "utf-8", location: null, body: Buffer.from(body), cut: false });
	if (url.pathname === "/robots.txt") return answer("text/plain", "User-agent: *\nContent-Signal: ai-input=yes");
	const search = SEARCHES.find((s) => s.host === url.hostname && s.path === url.pathname);
	if (search) return answer("application/json", JSON.stringify({ [search.items]: [Object.fromEntries(search.keep.map((k) => [k, `${k} of ${url.searchParams.get(search.words)}`]))] }));
	return answer("text/html", `<title>${url.pathname}</title><main><h1>Fees</h1><p>A card payment costs 2.9% and 30 cents.</p></main>`);
};

try {
	const x = await startExecutor(env, {
		clock,
		fetchFn: withControl(e.OFFICE_CONTROL_URL, fakeFetch({ "api.stripe.com": stripeHost, "graph.microsoft.com": graphHost, "login.microsoftonline.com": entra, "api.sendgrid.com": sendgridHost, [MERCURY_SANDBOX_HOST]: bank, [IDENTITY]: identity, "gitlab.com": releases }, (l) => appendFileSync(requests, `${JSON.stringify(l)}\n`), c.nowMs)),
		transports: { "gitlab.office.internal": gl, "management.azure.com": arm },
		...(registry ? { blobs: registry.blobs } : {}),
		webGet: publicSite,
		// A new venture runner's token goes into the night's keeper, as the executor's vault scope for the business holds
		// it in production (L17), and the venture's CI jobs run with it.
		runnerTokens: async (business, token) => void runnerTokens.set(runnerJob(business), token),
		runnerTokenHeld: async (business) => runnerTokens.has(runnerJob(business)),
		// The GitLab VM's idle minutes, longer than the night's hourly runners.dispatch (rehearsal/mains/control.ts), as
		// production's 30 are longer than its minute, so a dispatch run falls inside each idle window and reads CI (L39).
		idleMinutes: NIGHT_IDLE_MINUTES,
		adapters: (b) => {
			const body = approvedBody(b.pool);
			// Each business's footer and sender, from the mail_footer view as office_executor (B2).
			const { footer, sender } = mailIdentity(b.pool);
			return new Map<string, Adapter>([
				["stripe", new NightStripe()],
				["m365-mail", withInboundWrites(m365Mail({ body, footer, unsubscribe: b.unsubscribe, manifest: m365Manifest, mailboxOf: b.mailboxOf }))],
				["sendgrid", sendgrid({ body, footer, sender, unsubscribe: b.unsubscribe, confirm: b.confirm, manifest: sendgridManifest })],
				["gitlab", gitlab({ now: c.nowMs })],
			]);
		},
	});
	console.log(JSON.stringify({ type: "executor.started", url: x.url, internal: x.internal, refused: x.refused, failed: x.failed.map((f) => f.message), egress: await x.egress(), git: `http://127.0.0.1:${(git.server.address() as AddressInfo).port}/` }));
	let mails = 0;
	const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
	// The executor's internal port, with the internal key its vault holds, as control's ports reach it: a developer's
	// change asks it for a sandbox token, as control's /runner/mint does for a sandboxed task (L30).
	const internal = executorPorts(x.internal, async () => (await fileVault(env.VAULT, env.OFFICE_ENV)(PROCESS_SCOPE, INTERNAL_KEY)).secret, fetch);
	// The operating venture's live connector, at the night's first account: a venture's own account is not it.
	const stripeConnector = async (): Promise<ConnectorId> => {
		const id = (await pool.query("select c.id from connector c join business b on b.id = c.business where b.entity = $1 and c.provider = 'stripe' and c.state = 'live' and c.id <> all($2) order by c.id limit 1", [env.ENTITY, [...ventureStripe.keys()]])).rows[0]?.id;
		if (!id) throw new Error("no live Stripe connector");
		return id;
	};
	// Stripe sends each event's signed webhook to the connector's endpoint on the executor's public host.
	const signed = async <D extends { header: string; body: string }>(d: D, connector?: ConnectorId): Promise<D> => {
		const r = await fetch(`${x.url}${STRIPE_PATH}/${connector ?? (await stripeConnector())}`, { method: "POST", headers: { "stripe-signature": d.header, "content-type": "application/json" }, body: d.body });
		if (r.status !== 200) throw new Error(`the executor's host answered ${r.status} to Stripe's webhook: ${await r.text()}`);
		return d;
	};
	deliverRefund = (connector, d) => signed(d, connector as ConnectorId);
	answer({
		// A customer posts the business's checkout form, with their address, to the executor's public host at
		// /checkout/<business>, which forwards it to control's gated /checkout (L61 B). Control asks the internal /checkout
		// to open the session on the business's own Stripe connector, so the call's provider.called row keeps
		// `checkout/<order>` and the reconcile explains the sale, and the host answers 303 to Stripe's page. The customer
		// pays there, at the account the session was opened at, and Stripe carries the session's metadata (order, offer,
		// customer) onto the charge. With a null order a person charges a card in Stripe's dashboard, with no checkout.
		pay: async (a) => {
			const amount = Number(a.amount_cents);
			if (a.order === null) return (await signed(stripe.pay(amount, "US", null))).charge;
			const email = typeof a.email === "string" ? a.email : "";
			const r = await fetch(`${x.url}${CHECKOUT_PATH}/${encodeURIComponent(String(a.business))}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(email ? { email } : {}).toString() });
			const page = r.headers.get("location");
			if (r.status !== 303 || !page) throw new Error(`the executor's host answered ${r.status} to the checkout of ${String(a.business)}: ${await r.text()}`);
			const session = sessions.get(page);
			if (!session) throw new Error(`no checkout session at the fake Stripe serves ${page}`);
			if (session.amount !== amount) throw new Error(`the checkout charges ${session.amount}, and the customer came to pay ${amount}`);
			const { order, offer, customer } = session.metadata;
			const connector = ([...ventureStripe].find(([, account]) => account === session.account)?.[0] as ConnectorId | undefined) ?? (await stripeConnector());
			return (await signed(session.account.pay(amount, "US", String(order), { ...(offer ? { offer } : {}), ...(customer ? { customer } : {}), ...(email ? { email } : {}) }), connector)).charge;
		},
		dispute: async (a) => (await signed(stripe.dispute(String(a.charge), Number(a.amount_cents)))).body,
		// The operator's setup of a venture's stripe connector once its launch plan's Stripe step wrote it: a restricted key
		// and a webhook endpoint at the executor's STRIPE_PATH/<connector>, whose signing secret goes into the vault with the
		// key, each under the connector's scope (spec 07). The executor reads the vault file at each load. Answers the
		// connector, never a secret.
		stripeAccount: async (a) => {
			const connector = String(a.connector);
			if (ventureStripe.has(connector)) return connector;
			const key = `rk_test_${randomBytes(12).toString("hex")}`;
			const account = openAccount(connector, key, new FakeStripe(`whsec_${randomBytes(16).toString("hex")}`, c.nowMs));
			const entry = (ref: string, secret: string): FileEntry => ({ connector, ref, environment: env.OFFICE_ENV, secret });
			const entries = JSON.parse(readFileSync(env.VAULT, "utf8")) as FileEntry[];
			writeFileSync(env.VAULT, JSON.stringify([...entries, entry("stripe-restricted-key", key), entry("stripe-webhook-secret", account.secret)]), { mode: 0o600 });
			return connector;
		},
		// The operator's setup of a venture's sendgrid connector once its launch plan's SendGrid step wrote it (L66): the
		// connector's API key goes into the vault under the connector's scope (spec 07), as stripeAccount puts Stripe's. The
		// night's one fake SendGrid account takes one key, so the venture's subuser key is that account's key. Answers the
		// connector, never a secret.
		sendgridAccount: async (a) => {
			const connector = String(a.connector);
			const entries = JSON.parse(readFileSync(env.VAULT, "utf8")) as FileEntry[];
			if (entries.some((x) => x.connector === connector && x.ref === "sendgrid/api-key")) return connector;
			writeFileSync(env.VAULT, JSON.stringify([...entries, { connector, ref: "sendgrid/api-key", environment: env.OFFICE_ENV, secret: SENDGRID_KEY }]), { mode: 0o600 });
			return connector;
		},
		// A visitor signs up on a venture's form, which posts to the executor's public host (A1), as a browser would.
		signup: async (a) => {
			const r = await fetch(`${x.url}${SIGNUP_PATH}/${String(a.business)}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: String(a.email) }).toString() });
			return `${r.status} ${await r.text()}`;
		},
		// A customer opens the confirmation link SendGrid delivered to the old address, a development send kept in sandbox
		// mode, and posts its form to the executor's public host, which forwards it to control (G-23), as a browser would.
		confirm: async () => {
			const links = [...sendgridHost.delivered, ...sendgridHost.validated].flatMap((m) => [...m.content.matchAll(CONFIRM_LINK)].map((x) => x[1]!));
			const link = links.at(-1);
			if (!link) return { links: 0, status: null };
			const r = await fetch(`${x.url}/confirm/${link}`, { method: "POST" });
			return { links: links.length, status: r.status };
		},
		customer: async (a) => (await signed(stripe.delivery("customer.created", { object: "customer", email: String(a.email), phone: String(a.phone), description: String(a.description) }))).body,
		// A customer's mail lands in the business's mailbox `to`, and Graph notifies each subscription on it at the
		// executor's public host, as Graph does, with the subscription's clientState. The host answers and then runs the
		// delta round with that business's app.
		mail: async (a) => {
			const id = `msg-${++mails}-rehearsal`;
			const mailbox = String(a.to);
			graph.deliver(mailbox, { id, internetMessageId: `<${id}@customers.example.com>`, from: String(a.from), subject: String(a.subject), body: String(a.body), receivedDateTime: c.now() });
			const subs = [...graph.subscriptions].filter(([, s]) => s.resource.includes(mailbox));
			for (const [subscriptionId, s] of subs) {
				const r = await fetch(`${x.url}${NOTIFY_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: [{ subscriptionId, clientState: s.clientState, changeType: "created", resource: s.resource }] }) });
				if (r.status !== 202) throw new Error(`the executor's host answered ${r.status} to Graph's notification`);
			}
			return `${id}, ${subs.length} notification${subs.length === 1 ? "" : "s"}`;
		},
		// A venture's runner job, with the values its deployment gave it, or null.
		job: async (a) => {
			const name = runnerJob(String(a.business) as BusinessId);
			const parameters = jobs.get(name);
			return parameters ? { name, parameters } : null;
		},
		// The registrar's record of a venture's domain once its deployment succeeded, or null.
		domain: async (a) => {
			const d = domains.get(String(a.domain));
			return d ? { domain: String(a.domain), ...d } : null;
		},
		// The operator's setup of a venture's m365-mail connector once its launch plan's mailbox step wrote it (m365
		// bootstrap step 1): the owner's tenant registers the venture's own Entra app, scoped to its shared mailbox, and the
		// operator writes the app's id, a client secret and the mailbox into the vault under the connector's scope. The
		// executor reads them at its next load of the connector's app. Answers the connector, never a secret.
		mailboxApp: async (a) => {
			const connector = String(a.connector);
			const mailbox = String(a.mailbox).toLowerCase();
			const entries = JSON.parse(readFileSync(env.VAULT, "utf8")) as FileEntry[];
			if (entries.some((x) => x.connector === connector && x.ref === "m365-mail/client-id")) return connector;
			const [clientId, secret] = [randomUUID(), randomBytes(24).toString("base64url")];
			registerApp(clientId, secret, mailbox);
			const entry = (ref: string, value: string): FileEntry => ({ connector, ref, environment: env.OFFICE_ENV, secret: value });
			writeFileSync(env.VAULT, JSON.stringify([...entries, entry("m365-mail/client-id", clientId), entry("m365-mail/client-secret", secret), entry("m365-mail/mailbox", mailbox)]), { mode: 0o600 });
			return connector;
		},
		// The venture's app at the fake Container Apps, as the applied app step's deployment left it: the revision it serves
		// and its tags (A10), or null before it exists. The runner's token is the keeper's, from the executed
		// gitlab.create_project.
		app: async (a) => {
			const app = apps.apps.get(String(a.app));
			return app ? { app: String(a.app), live: apps.live(String(a.app)), tags: { ...app.tags }, runner: runnerTokens.has(runnerJob(String(a.business) as BusinessId)) } : null;
		},
		// The venture's project at the fake GitLab, its project runners and the CI template on main, once they exist.
		project: async (a) => {
			const path = projectPath(String(a.business) as BusinessId).split("/").pop();
			const p = [...gl.projects.values()].find((x) => x.namespace === gl.group.id && x.path === path);
			return p ? { project: p.id, runners: gl.runners.filter((r) => r.projects.includes(p.id)).map((r) => r.id), ci: Object.hasOwn(p.branches.get("main") ?? {}, ".gitlab-ci.yml") } : null;
		},
		// A library project at the fake GitLab: its main's commit, and the commit and creators' access level of the tag asked
		// for, once it exists and is protected (L106).
		library: async (a) => {
			const p = [...gl.projects.values()].find((x) => x.namespace === gl.library.id && x.path === String(a.slug));
			const repo = p && gl.repos.get(p.id);
			return repo ? { commit: repo.heads.get("main") ?? null, tag: repo.tags.get(String(a.tag)) ?? null, creators: repo.protectedTags.get(String(a.tag)) ?? null } : null;
		},
		// A developer's change: its files pushed on a branch with a sandbox token, a merge request to main, and every CI
		// job it starts run to its end on the venture's runner. Answers the pipeline's commit and status. The executor's
		// internal port mints the token, so the mint starts the GitLab VM as a session's mint does (L39). No task drives a
		// venture's code change in the night, so the branch names the token, and control's task check does not run.
		change: async (a) => {
			const business = String(a.business) as BusinessId;
			const path = projectPath(business);
			const minted = await internal.sandboxToken({ business, task: String(a.branch) });
			if ("ok" in minted) throw new Error(`venture ${business} has no GitLab project, so the change has nowhere to go`);
			const token = minted.value;
			gl.push(token, path, String(a.branch), { ...gl.clone(token, path).get("main"), ...(a.files as Record<string, string>) });
			const mr = (await gl.api(token, "POST", `/api/v4/projects/${encodeURIComponent(path)}/merge_requests`, {}, { source_branch: String(a.branch), target_branch: "main", title: String(a.title) })) as { iid: number };
			for (let i = 0; i < 10 && gl.jobs.some((j) => j.status === "pending" || j.status === "running"); i++) await runCi(runnerJob(business));
			const p = gl.pipelines.at(-1)!;
			// A green change merges to main, fast-forward, so main's head is the commit whose CI the executor reads (L39). A
			// sandbox's own token merges nothing (L140), so the merge is a Maintainer's.
			if (p.status === "success") await gl.api("gitlab-token-rehearsal", "PUT", `/api/v4/projects/${encodeURIComponent(path)}/merge_requests/${mr.iid}/merge`, {}, {});
			return { commit: p.sha, status: p.status };
		},
		// A venture's merge request at the fake GitLab, with the files its branch adds or changes and main's head commit. Null
		// when there is none.
		mergeRequest: async (a) => {
			const p = [...gl.projects.values()].find((x) => projectPath(String(a.business) as BusinessId).endsWith(`/${x.path}`));
			const mr = p && gl.mergeRequests.find((x) => x.project === p.id && x.iid === Number(a.iid));
			if (!p || !mr) return null;
			// Against the commit it was opened on, since main holds its files once it is merged.
			const [from, branch] = [p.commits?.get(mr.base) ?? {}, p.branches.get(mr.source_branch) ?? {}];
			return { title: mr.title, state: mr.state, changed: Object.keys(branch).filter((f) => branch[f] !== from[f]), main: ((await gl.api("gitlab-token-rehearsal", "GET", `/api/v4/projects/${p.id}/repository/branches/main`)) as { commit: { id: string } }).commit.id };
		},
		// The revision with the traffic, and what it runs: its image, its start command and the page it serves (L141).
		live: async (a) => {
			const live = apps.live(String(a.app));
			const [web] = apps.apps.get(String(a.app))!.revisions.find((r) => r.name === live)?.containers ?? [];
			return { revision: live, image: web?.image ?? null, command: web?.command ?? null, page: apps.serve(String(a.app))["index.html"] ?? null };
		},
		// A transaction that settles in the entity's checking account now, as the owner's transfer does.
		bankLine: async (a) => bank.add(String(a.id), Number(a.cents), new Date(c.nowMs()).toISOString(), String(a.counterparty)).id,
	});
	const quit = () => void x.stop().then(() => (writeFileSync(GITLAB_SAVED, gl.save()), writeFileSync(BANK_SAVED, bank.save()), git.close())).finally(() => process.exit(0));
	process.once("SIGTERM", quit);
	process.once("SIGINT", quit);
} catch (err) {
	console.error(err instanceof StartRefused ? err.message : `executor: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
