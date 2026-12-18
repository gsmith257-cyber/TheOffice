// The night's executor (lead decision L23). It reads packages/executor/main.ts's environment, plus OFFICE_CLOCK_FILE
// and REHEARSAL_REQUESTS (the file the fakes' request log is appended to), builds every provider as an in-process fake
// and starts the executor on the offset clock:
//   - Stripe, Graph with its token host, and SendGrid answer through fakeFetch, so the real HTTPS transports build
//     each request as in production;
//   - the internal GitLab and Azure (compute and Container Apps) go in through startExecutor's `transports`, since the
//     GitLab transport is not fetch.
// The adapters are the launch adapters, with the Microsoft 365 manifest marked for development. Its one ready line is
// the entry's executor.started line. Over the IPC channel the driver acts as a customer, or a person at a provider's
// dashboard, would: pay, dispute, mail, and a customer record at Stripe.
import { appendFileSync, readFileSync } from "node:fs";
import type { Environment } from "../../packages/core/connector/manifest.ts";
import type { LegalEntityId } from "../../packages/core/ids.ts";
import { gitlab } from "../../packages/connectors/gitlab/gitlab.ts";
import { FakeGitLab } from "../../packages/connectors/gitlab/fake.ts";
import { FakeGraph } from "../../packages/connectors/m365-mail/fake.ts";
import { m365Mail } from "../../packages/connectors/m365-mail/mail.ts";
import { approvedBody } from "../../packages/connectors/m365-mail/store.ts";
import { FakeStripe } from "../../packages/connectors/processor/fake.ts";
import { MANIFEST as STRIPE, Stripe } from "../../packages/connectors/processor/stripe.ts";
import { FakeSendGrid } from "../../packages/connectors/sendgrid/fake.ts";
import { sendgrid } from "../../packages/connectors/sendgrid/sendgrid.ts";
import type { Adapter, Request, Transport } from "../../packages/executor/connector.ts";
import { FakeContainerApps } from "../../packages/executor/deploy/fake.ts";
import { withInboundWrites } from "../../packages/executor/entry.ts";
import { FakeAzure } from "../../packages/executor/infra/fake.ts";
import { type ExecutorEnv, StartRefused, startExecutor } from "../../packages/executor/main.ts";
import { executorClock, offsetClock } from "../clock.ts";
import { fakeFetch } from "../fetch.ts";
import { DISPUTE_DAYS } from "../policy.ts";
import { answer, need } from "./ipc.ts";

const e = process.env;
const c = offsetClock(need("OFFICE_CLOCK_FILE"));
const clock = { ...executorClock(c), every: c.every };
const requests = need("REHEARSAL_REQUESTS");
const mailbox = e.M365_MAILBOX ?? "";
// The fakes' own tokens. Each is a fake's, not a provider's, and none leaves this process.
const GRAPH_TOKEN = "graph-token-rehearsal";
const stripe = new FakeStripe("webhook-secret-rehearsal", c.nowMs);
const graph = new FakeGraph(new Map([[GRAPH_TOKEN, [mailbox]]]), c.nowMs);
const entra: Transport = { send: async () => ({ token_type: "Bearer", expires_in: 3599, access_token: GRAPH_TOKEN }) };
const azure = new FakeAzure(clock, "arm-token-rehearsal");
const apps = new FakeContainerApps("arm-token-rehearsal", c.nowMs);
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
	...(e.GITLAB_VM ? { GITLAB_VM: e.GITLAB_VM, GITLAB_LOCATION: e.GITLAB_LOCATION ?? "" } : {}),
	...(mailbox ? { M365_MAILBOX: mailbox } : {}),
	...(e.OFFICE_CONTROL_URL ? { CONTROL_URL: e.OFFICE_CONTROL_URL } : {}),
	...(e.M365_TENANT && e.M365_CLIENT_ID ? { M365_TENANT: e.M365_TENANT, M365_CLIENT_ID: e.M365_CLIENT_ID } : {}),
};

// The repository's Microsoft 365 manifest is for production; the night's is for development, its recovery check done.
const VERIFIED = "2026-12-01T00:00:00.000Z";
const M365 = JSON.parse(readFileSync(new URL("../../packages/connectors/m365-mail/manifest.json", import.meta.url), "utf8"));
const m365Manifest = { environment: "development", account: { ...M365.account, owner_recoverable_verified_at: VERIFIED } };
// The fake Stripe's terms: its dispute window is the rehearsal policy's 7 days (L10), so the start check that a
// holdback covers the window (G-14) still runs, and a venture can close inside one night.
class NightStripe extends Stripe {
	override readonly manifest: unknown = { ...STRIPE, environment: "development", account: { ...(STRIPE.account as object), owner_recoverable_verified_at: VERIFIED }, disputes: { ...(STRIPE.disputes as object), window_days: DISPUTE_DAYS } };
}

try {
	const x = await startExecutor(env, {
		clock,
		fetchFn: fakeFetch({ "api.stripe.com": stripe, "graph.microsoft.com": graph, "login.microsoftonline.com": entra, "api.sendgrid.com": new FakeSendGrid("sendgrid-key-rehearsal"), [IDENTITY]: identity, "gitlab.com": releases }, (l) => appendFileSync(requests, `${JSON.stringify(l)}\n`), c.nowMs),
		transports: { "gitlab.office.internal": new FakeGitLab({ automationToken: "gitlab-token-rehearsal" }), "management.azure.com": arm },
		adapters: (b) => {
			const body = approvedBody(b.pool);
			return new Map<string, Adapter>([
				["stripe", new NightStripe()],
				["m365-mail", withInboundWrites(m365Mail({ body, footer: () => null, unsubscribe: b.unsubscribe, manifest: m365Manifest, ...(b.mailbox === null ? {} : { mailbox: b.mailbox }) }))],
				["sendgrid", sendgrid({ body, footer: () => null, sender: () => null, unsubscribe: b.unsubscribe, confirm: b.confirm })],
				["gitlab", gitlab({ now: c.nowMs })],
			]);
		},
	});
	console.log(JSON.stringify({ type: "executor.started", url: x.url, internal: x.internal, refused: x.refused, failed: x.failed.map((f) => f.message), egress: await x.egress() }));
	let mails = 0;
	answer({
		// A customer pays at checkout, or, with a null order, a person charges a card in Stripe's dashboard.
		pay: async (a) => stripe.pay(Number(a.amount_cents), "US", a.order === null ? null : String(a.order)).charge,
		dispute: async (a) => stripe.delivery("charge.dispute.created", { object: "dispute", charge: String(a.charge), amount: Number(a.amount_cents), status: "needs_response" }).body,
		customer: async (a) => stripe.delivery("customer.created", { object: "customer", email: String(a.email), phone: String(a.phone), description: String(a.description) }).body,
		mail: async (a) => {
			const id = `msg-${++mails}-rehearsal`;
			graph.deliver(mailbox, { id, internetMessageId: `<${id}@customers.example.com>`, from: String(a.from), subject: String(a.subject), body: String(a.body), receivedDateTime: c.now() });
			return id;
		},
	});
	const quit = () => void x.stop().then(() => process.exit(0));
	process.once("SIGTERM", quit);
	process.once("SIGINT", quit);
} catch (err) {
	console.error(err instanceof StartRefused ? err.message : `executor: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
