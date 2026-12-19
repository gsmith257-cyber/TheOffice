// The night's executor (lead decision L23). It reads packages/executor/main.ts's environment, plus OFFICE_CLOCK_FILE
// and REHEARSAL_REQUESTS (the file the fakes' request log is appended to), builds every provider as an in-process fake
// and starts the executor on the offset clock:
//   - Stripe, Graph with its token host, and SendGrid answer through fakeFetch, so the real HTTPS transports build
//     each request as in production;
//   - the internal GitLab and Azure (compute and Container Apps) go in through startExecutor's `transports`, since the
//     GitLab transport is not fetch.
// The adapters are the launch adapters, with the Microsoft 365 and SendGrid manifests marked for development. Its one ready line is
// the entry's executor.started line. Over the IPC channel the driver acts as a customer, or a person at a provider's
// dashboard, would: pay, dispute, mail, and a customer record at Stripe. For the pilot it also builds the venture's
// stack as an applied launch plan would leave it, pushes a commit and runs its CI on the venture's runner, and reads an
// app's live revision.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Environment, parseManifest } from "../../packages/core/connector/manifest.ts";
import type { BusinessId, ConnectorId, CustomerId, LegalEntityId } from "../../packages/core/ids.ts";
import { calls, gitlab, MANIFEST as GITLAB_MANIFEST, projectPath } from "../../packages/connectors/gitlab/gitlab.ts";
import { FakeGitLab } from "../../packages/connectors/gitlab/fake.ts";
import { FakeGraph } from "../../packages/connectors/m365-mail/fake.ts";
import { GRAPH_APP_ID } from "../../packages/connectors/m365-mail/isolation.ts";
import { m365Mail } from "../../packages/connectors/m365-mail/mail.ts";
import { approvedBody, mailIdentity } from "../../packages/connectors/m365-mail/store.ts";
import pg from "pg";
import { FakeStripe } from "../../packages/connectors/processor/fake.ts";
import { openCheckout } from "../../packages/connectors/processor/receive.ts";
import { MANIFEST as STRIPE, Stripe } from "../../packages/connectors/processor/stripe.ts";
import { FakeSendGrid } from "../../packages/connectors/sendgrid/fake.ts";
import { MANIFEST as SENDGRID, sendgrid } from "../../packages/connectors/sendgrid/sendgrid.ts";
import type { Adapter, Request, Transport } from "../../packages/executor/connector.ts";
import { ciImage, FakeContainerApps } from "../../packages/executor/deploy/fake.ts";
import { withInboundWrites } from "../../packages/executor/entry.ts";
import { FakeAzure } from "../../packages/executor/infra/fake.ts";
import { runnerJob } from "../../packages/executor/infra/runners.ts";
import { type ExecutorEnv, executorPorts, INTERNAL_KEY, NOTIFY_PATH, SIGNUP_PATH, STRIPE_PATH, StartRefused, startExecutor } from "../../packages/executor/main.ts";
import { fileVault, PROCESS_SCOPE } from "../../packages/executor/vault.ts";
import { executorClock, offsetClock } from "../clock.ts";
import { fakeFetch, withControl } from "../fetch.ts";
import { DISPUTE_DAYS } from "../policy.ts";
import { answer, need } from "./ipc.ts";

const e = process.env;
const c = offsetClock(need("OFFICE_CLOCK_FILE"));
const clock = { ...executorClock(c), every: c.every };
const requests = need("REHEARSAL_REQUESTS");
const mailbox = e.M365_MAILBOX ?? "";
// The fakes' own tokens. Each is a fake's, not a provider's, and none leaves this process.
const GRAPH_TOKEN = "graph-token-rehearsal";
const SCAN_TOKEN = "graph-scan-token-rehearsal";
// The fake Stripe signs its webhooks with the endpoint secret the vault holds for the connector, as Stripe signs with
// the secret the operator copied into the vault, and sends each to the executor's public host (STRIPE_PATH).
const HOOKS = (JSON.parse(readFileSync(need("VAULT"), "utf8")) as { connector: string; ref: string; secret: string }[]).find((x) => x.ref === "stripe-webhook-secret");
const stripe = new FakeStripe(HOOKS?.secret ?? "webhook-secret-rehearsal", c.nowMs);
const graph = new FakeGraph(new Map([[GRAPH_TOKEN, [mailbox]]]), c.nowMs);
// Entra mints one token per app: the business app's reads only its mailbox, and the isolation test's scan app reads
// the tenant's directory.
const entra: Transport = { send: async (r: Request) => ({ token_type: "Bearer", expires_in: 3599, access_token: r.body?.client_id === e.M365_SCAN_CLIENT_ID ? SCAN_TOKEN : GRAPH_TOKEN }) };
// Graph: mail goes to FakeGraph. The weekly isolation test (G-27) reads one page of the business's inbox with the
// business app's token, which lists nothing here, and FakeGraph denies that token every other mailbox. The directory
// the scan reads is a tenant set up by the runbook: Graph's own service principal, with no application permission
// assigned on it, and no role-assignable group or Entra role, so every other read of it lists nothing.
const MAIL_PATHS = /^\/v1\.0\/(users|subscriptions)(\/|$)/;
const INBOX_READ = /^\/v1\.0\/users\/([^/]+)\/mailFolders\/inbox\/messages$/;
const directory = (r: Request): unknown => (r.path === "/v1.0/servicePrincipals" && r.query.$filter === `appId eq '${GRAPH_APP_ID}'` ? { value: [{ id: "sp-graph-rehearsal", appRoles: [] }] } : { value: [] });
const graphHost: Transport = {
	send: async (r: Request) => {
		const box = INBOX_READ.exec(r.path)?.[1];
		if (box !== undefined && r.credential === GRAPH_TOKEN && decodeURIComponent(box) === mailbox) return { value: [] };
		return MAIL_PATHS.test(r.path) ? graph.send(r) : directory(r);
	},
};
const azure = new FakeAzure(clock, "arm-token-rehearsal");
const apps = new FakeContainerApps("arm-token-rehearsal", c.nowMs);
// GitLab keeps its data when the executor restarts, as at the day-10 restore drill (L40): this main saves the fake in
// the night's work folder, beside the vault, when it stops, and the next start loads it.
const GITLAB_SAVED = join(dirname(need("OFFICE_CLOCK_FILE")), "work", "gitlab.json");
const gl = new FakeGitLab({ automationToken: "gitlab-token-rehearsal" });
if (existsSync(GITLAB_SAVED)) gl.load(readFileSync(GITLAB_SAVED, "utf8"));
// Each venture's runner job runs its CI jobs on ciImage with its runner's token.
const runnerTokens = new Map<string, string>();
const runCi = ciImage(gl, runnerTokens);
// With GITLAB_VM, the internal GitLab's VM exists on the fake Azure, deallocated, and the executor's managed identity
// answers through fakeFetch with the fake Azure's token. gitlab.com answers the version check's release list.
const IDENTITY = "identity.rehearsal.internal";
if (e.GITLAB_VM) {
	azure.addVm(e.GITLAB_VM.split("/").pop()!);
	e.AZURE_CLIENT_ID ??= "00000000-0000-4000-8000-0000000000c1";
	e.IDENTITY_ENDPOINT ??= `http://${IDENTITY}/msi/token`;
}
const identity: Transport = { send: async () => ({ access_token: "arm-token-rehearsal", expires_on: String(Math.floor(c.nowMs() / 1000) + 3600) }) };
const releases: Transport = { send: async () => [{ tag_name: "v17.6.0", released_at: "2026-12-10T00:00:00.000Z" }] };
// One ARM host: Container Apps' paths go to its fake, the rest to compute's.
const arm: Transport = { send: (r: Request) => (r.path.includes("/providers/Microsoft.App/") ? apps : azure).send(r) };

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
	...(mailbox ? { M365_MAILBOX: mailbox } : {}),
	...(e.OFFICE_CONTROL_URL ? { CONTROL_URL: e.OFFICE_CONTROL_URL } : {}),
	...(e.VENTURE_APPS ? { VENTURE_APPS: e.VENTURE_APPS } : {}),
	...(e.M365_TENANT && e.M365_CLIENT_ID ? { M365_TENANT: e.M365_TENANT, M365_CLIENT_ID: e.M365_CLIENT_ID } : {}),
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
// The fake SendGrid account, whose sent messages hold a contact change's confirmation link for the customer to post.
const sendgridHost = new FakeSendGrid("sendgrid-key-rehearsal");
const CONFIRM_LINK = /\/confirm\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;
// The GitLab VM's idle minutes in the night: runners.dispatch's night deadline (CADENCE in mains/control.ts), 30 minutes
// past its hourly interval, so the VM outlasts one dispatch interval after its last work.
const NIGHT_IDLE_MINUTES = 90;
// The fake Stripe's terms: its dispute window is the rehearsal policy's 7 days (L10), so the start check that a
// holdback covers the window (G-14) still runs, and a venture can close inside one night.
class NightStripe extends Stripe {
	override readonly manifest: unknown = { ...STRIPE, environment: "development", account: { ...(STRIPE.account as object), owner_recoverable_verified_at: VERIFIED }, disputes: { ...(STRIPE.disputes as object), window_days: DISPUTE_DAYS } };
}

try {
	const x = await startExecutor(env, {
		clock,
		fetchFn: withControl(e.OFFICE_CONTROL_URL, fakeFetch({ "api.stripe.com": stripe, "graph.microsoft.com": graphHost, "login.microsoftonline.com": entra, "api.sendgrid.com": sendgridHost, [IDENTITY]: identity, "gitlab.com": releases }, (l) => appendFileSync(requests, `${JSON.stringify(l)}\n`), c.nowMs)),
		transports: { "gitlab.office.internal": gl, "management.azure.com": arm },
		// A new venture runner's token goes into the night's keeper, as the executor's vault scope for the business holds
		// it in production (L17), and the venture's CI jobs run with it.
		runnerTokens: async (business, token) => void runnerTokens.set(runnerJob(business), token),
		// The GitLab VM's idle minutes, longer than the night's hourly runners.dispatch (rehearsal/mains/control.ts), as
		// production's 30 are longer than its minute, so a dispatch run falls inside each idle window and reads CI (L39).
		idleMinutes: NIGHT_IDLE_MINUTES,
		adapters: (b) => {
			const body = approvedBody(b.pool);
			// Each business's footer and sender, from the mail_footer view as office_executor (B2).
			const { footer, sender } = mailIdentity(b.pool);
			return new Map<string, Adapter>([
				["stripe", new NightStripe()],
				["m365-mail", withInboundWrites(m365Mail({ body, footer, unsubscribe: b.unsubscribe, manifest: m365Manifest, ...(b.mailbox === null ? {} : { mailbox: b.mailbox }) }))],
				["sendgrid", sendgrid({ body, footer, sender, unsubscribe: b.unsubscribe, confirm: b.confirm, manifest: sendgridManifest })],
				["gitlab", gitlab({ now: c.nowMs })],
			]);
		},
	});
	console.log(JSON.stringify({ type: "executor.started", url: x.url, internal: x.internal, refused: x.refused, failed: x.failed.map((f) => f.message), egress: await x.egress() }));
	let mails = 0;
	const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
	// The executor's internal port, with the internal key its vault holds, as control's ports reach it: a developer's
	// change asks it for a sandbox token, as control's /runner/mint does for a sandboxed task (L30).
	const internal = executorPorts(x.internal, async () => (await fileVault(env.VAULT, env.OFFICE_ENV)(PROCESS_SCOPE, INTERNAL_KEY)).secret, fetch);
	const stripeConnector = async (): Promise<ConnectorId> => {
		const id = (await pool.query("select c.id from connector c join business b on b.id = c.business where b.entity = $1 and c.provider = 'stripe' and c.state = 'live' order by c.id limit 1", [env.ENTITY])).rows[0]?.id;
		if (!id) throw new Error("no live Stripe connector");
		return id;
	};
	// Stripe sends each event's signed webhook to the connector's endpoint on the executor's public host.
	const signed = async <D extends { header: string; body: string }>(d: D): Promise<D> => {
		const r = await fetch(`${x.url}${STRIPE_PATH}/${await stripeConnector()}`, { method: "POST", headers: { "stripe-signature": d.header, "content-type": "application/json" }, body: d.body });
		if (r.status !== 200) throw new Error(`the executor's host answered ${r.status} to Stripe's webhook: ${await r.text()}`);
		return d;
	};
	answer({
		// A customer pays at the hosted checkout the executor opened for the order through its `call` on the business's
		// Stripe connector (receive.ts openCheckout), so the call's provider.called row keeps `checkout/<order>` and the
		// reconcile explains the sale. With a null order a person charges a card in Stripe's dashboard, with no checkout.
		pay: async (a) => {
			const amount = Number(a.amount_cents);
			if (a.order === null) return (await signed(stripe.pay(amount, "US", null))).charge;
			const order = String(a.order);
			// A known customer's checkout names them, and Stripe carries the session's metadata onto the charge.
			const customer = typeof a.customer === "string" ? (a.customer as CustomerId) : null;
			await openCheckout(x.receiver(await stripeConnector()), { order, customer, name: "Rehearsal order", amount_cents: amount, success_url: "https://sites.rehearsal.example.com/paid", cancel_url: "https://sites.rehearsal.example.com/cancelled" });
			return (await signed(stripe.pay(amount, "US", order, customer ? { customer } : {}))).charge;
		},
		dispute: async (a) => (await signed(stripe.dispute(String(a.charge), Number(a.amount_cents)))).body,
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
		// A customer's mail lands in the mailbox, and Graph notifies each subscription on it at the executor's public
		// host, as Graph does, with the subscription's clientState. The host answers and then runs the delta round.
		mail: async (a) => {
			const id = `msg-${++mails}-rehearsal`;
			graph.deliver(mailbox, { id, internetMessageId: `<${id}@customers.example.com>`, from: String(a.from), subject: String(a.subject), body: String(a.body), receivedDateTime: c.now() });
			const subs = [...graph.subscriptions].filter(([, s]) => s.resource.includes(mailbox));
			for (const [subscriptionId, s] of subs) {
				const r = await fetch(`${x.url}${NOTIFY_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: [{ subscriptionId, clientState: s.clientState, changeType: "created", resource: s.resource }] }) });
				if (r.status !== 202) throw new Error(`the executor's host answered ${r.status} to Graph's notification`);
			}
			return `${id}, ${subs.length} notification${subs.length === 1 ? "" : "s"}`;
		},
		// The venture's app as its launch plan's applied app step would leave it (the night's owner question
		// deploy-path/connector-rows: no change plan applies in the night): on Container Apps in multiple revision mode,
		// serving a base revision, tagged with its business (A10). The project and its runner come from the executed
		// gitlab.create_project, whose runner token the keeper above holds.
		app: async (a) => {
			apps.addApp(String(a.app), String(a.image), "base", { "office-business": String(a.business) });
			return { app: String(a.app), live: apps.live(String(a.app)), runner: runnerTokens.has(runnerJob(String(a.business) as BusinessId)) };
		},
		// The venture's project at the fake GitLab, its project runners and the CI template on main, once they exist.
		project: async (a) => {
			const path = projectPath(String(a.business) as BusinessId).split("/").pop();
			const p = [...gl.projects.values()].find((x) => x.namespace === gl.group.id && x.path === path);
			return p ? { project: p.id, runners: gl.runners.filter((r) => r.projects.includes(p.id)).map((r) => r.id), ci: Object.hasOwn(p.branches.get("main") ?? {}, ".gitlab-ci.yml") } : null;
		},
		// A developer's change: its files pushed on a branch with a sandbox token, a merge request to main, and every CI
		// job it starts run to its end on the venture's runner. Answers the pipeline's commit and status. The executor's
		// internal port mints the token, so the mint starts the GitLab VM as a session's mint does (L39). No task drives a
		// venture's code change in the night, so the branch names the token, and control's task check does not run.
		change: async (a) => {
			const business = String(a.business) as BusinessId;
			const path = projectPath(business);
			const token = (await internal.sandboxToken({ business, task: String(a.branch) })).value;
			gl.push(token, path, String(a.branch), { ...gl.clone(token, path).get("main"), ...(a.files as Record<string, string>) });
			const mr = (await gl.api(token, "POST", `/api/v4/projects/${encodeURIComponent(path)}/merge_requests`, {}, { source_branch: String(a.branch), target_branch: "main", title: String(a.title) })) as { iid: number };
			for (let i = 0; i < 10 && gl.jobs.some((j) => j.status === "pending" || j.status === "running"); i++) await runCi(runnerJob(business));
			const p = gl.pipelines.at(-1)!;
			// A green change merges to main, fast-forward, so main's head is the commit whose CI the executor reads (L39).
			if (p.status === "success") await gl.api(token, "PUT", `/api/v4/projects/${encodeURIComponent(path)}/merge_requests/${mr.iid}/merge`, {}, {});
			return { commit: p.sha, status: p.status };
		},
		live: async (a) => apps.live(String(a.app)),
	});
	const quit = () => void x.stop().then(() => (writeFileSync(GITLAB_SAVED, gl.save()), process.exit(0)));
	process.once("SIGTERM", quit);
	process.once("SIGINT", quit);
} catch (err) {
	console.error(err instanceof StartRefused ? err.message : `executor: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
