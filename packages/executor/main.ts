// The deployed executor process (build plan PR-17). It reads its own secrets from the vault, refuses to start on a
// credential problem (G-26), starts the executor and recovers every capability a crash left claimed before it takes
// another (entry.ts start), then serves two listeners:
//   public    the mail connectors' endpoints (host.ts): Graph's change notifications at /graph/notify, the unsubscribe
//             route at /unsubscribe, SendGrid's confirmation route at /confirm, and a venture's signup form at /signup
//   internal  the control process's port, which answers only a request carrying the internal key and signs each
//             answer with it, so control's client (executorPorts) refuses an answer that did not come from here
// and runs the daily effects read over every live connector whose adapter has an effects feed (G-71). It writes the
// egress list from the live manifests (G-26). Every time comes from `deps.clock`.
//   OFFICE_ENV=development DATABASE_URL=postgresql://office_executor@... ENTITY=ent_... VAULT=<file or Key Vault URL> \
//   HOST_PORT=8080 INTERNAL_PORT=8081 PUBLIC_BASE=https://hooks.example.com [OFFICE_CLOCK_FILE=...] node packages/executor/main.ts
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { type Environment, type Manifest, parseManifest } from "../core/connector/manifest.ts";
import type { ConnectorId, LegalEntityId } from "../core/ids.ts";
import { MAC_HEADER, macOf, same } from "../core/mac.ts";
import type { Instant } from "../core/treasury/keys.ts";
import type { FixMerge, FixRead, GitLabWork } from "../control/delivery/gitlab-work.ts";
import type { DispatchPort, GitLabPort, ProcessorBackfill } from "../control/loop/store.ts";
import { checkRetire, gitlab } from "../connectors/gitlab/gitlab.ts";
import { gitlabTransport } from "../connectors/gitlab/transport.ts";
import { m365Mail } from "../connectors/m365-mail/mail.ts";
import { BANK_FEED_TOKEN, mercuryFeed, mercuryManifest, mercuryTransport } from "../connectors/mercury/feed.ts";
import { approvedBody, mailIdentity } from "../connectors/m365-mail/store.ts";
import { type Receiver, receive } from "../connectors/processor/receive.ts";
import { Stripe } from "../connectors/processor/stripe.ts";
import { stripeTransport } from "../connectors/processor/transport.ts";
import { sendgrid } from "../connectors/sendgrid/sendgrid.ts";
import { sendgridTransport } from "../connectors/sendgrid/transport.ts";
import { keepSubscriptions } from "../control/loop/mail.ts";
import { type Isolation, isolation, mailApps } from "./mail/apps.ts";
import { armTransport } from "./arm.ts";
import { azureBlobs, BLOB_HOSTS, type Blobs } from "./blob.ts";
import { type Get, publicGet } from "./web/get.ts";
import { WEB, webReader } from "./web/reader.ts";
import { webReads } from "./web/store.ts";
import type { Adapter, Call, Clock, Transport } from "./connector.ts";
import type { ActionOf } from "../core/authority/action.ts";
import type { SignedCapability } from "../core/authority/capability.ts";
import type { BusinessId } from "../core/ids.ts";
import { headOf, setExceptions } from "./deploy/ci.ts";
import { CONTAINER_APPS, type Deployed, deployer } from "./deploy/deploy.ts";
import { imageBuilder, REGISTRY, registryOf } from "./deploy/image.ts";
import { buildRecord, deliveryCalled, deliveryRecord, deployedOf, imageOf, reviewedOf } from "./deploy/record.ts";
import { mailInbound, processorBackfill, start, withInboundWrites } from "./entry.ts";
import { type Answer, SERVES } from "./executor.ts";
import type { Applied, ApplyCall } from "../core/infra/grant.ts";
import { type HostRequest, mailHost, type Page, serve } from "./host.ts";
import { ARM_RESOURCE, managedIdentity } from "./identity.ts";
import { power } from "./infra/power.ts";
import { azureApplier } from "./infra/applier.ts";
import { infraPort } from "./infra/apply.ts";
import type { Reconciled } from "./infra/reconcile.ts";
import { latestBackup, backupRecord, toolCalled, toolsStop, toolsStopped } from "./infra/record.ts";
import { type NoProject, projectArchiver, projectMaker, type SandboxToken, sandboxTokenMinter } from "./infra/project.ts";
import { type LibraryPublished, libraryPublisher } from "./library/publish.ts";
import type { FilesPort, LibraryFiles } from "../control/library/library.ts";
import { SITES, type WebAnswer, type WebCall, type WebPort } from "../core/web/sites.ts";
import { librarySend, libraryTags } from "./library/tags.ts";
import { dispatchPort, gitlabWorker, headReads, runners, venturesOf } from "./infra/runners.ts";
import { COMPUTE, DEPLOYMENTS, type Direct, direct, OwnerStopped, RELEASES, SUBSCRIPTION } from "./infra/send.ts";
import { ACCOUNT_READ, type AccountVerified } from "../core/connector/account.ts";
import type { BankRead } from "../core/connector/bank.ts";
import { accountVerifier } from "./verify.ts";
import { versionCheck } from "./infra/version.ts";
import { publicRead, routeByHost } from "./route.ts";
import { startProblems } from "./start.ts";
import { absentOf, fileVault, KEY_VAULT_RESOURCE, keyVault, keyVaultKeeper, PLATFORM_SCOPE, PROCESS_SCOPE, type Vault, VaultMissing, VaultRefused } from "./vault.ts";

// The executor's clock: milliseconds, a sleep, and a repeating timer. The rehearsal's offset clock adapts to it.
export type MainClock = Clock & { every(ms: number, tick: () => void): () => void };

export type ExecutorEnv = {
	OFFICE_ENV: Environment;
	DATABASE_URL: string;
	ENTITY: LegalEntityId;
	// A Key Vault URL (https://...), or the path of a file vault.
	VAULT: string;
	HOST_PORT: number;
	INTERNAL_PORT: number;
	PUBLIC_BASE: string;
	// The company GitLab VM's resource id and region. Without them the GitLab ports answer that nothing ran.
	GITLAB_VM?: string;
	GITLAB_LOCATION?: string;
	// The id of the internal GitLab's ventures group, where gitlab.create_project makes each venture's project. Without
	// it /execute runs no gitlab.create_project.
	GITLAB_VENTURES_GROUP?: number;
	// The portfolio's Entra tenant, where each business's own app mints its Graph token with the client id and secret
	// the vault holds under its connector's scope, beside the shared mailbox its scope holds (mail/apps.ts, L61 D).
	// Without it, graph.microsoft.com has no transport. The company has no mailbox of its own that the executor reads.
	M365_TENANT?: string;
	// Control's port (the entry's OFFICE_CONTROL_URL), where the unsubscribe and confirmation routes forward and the
	// deployer asks for its release recheck. Without it they answer 503, and no deployer runs.
	CONTROL_URL?: string;
	// Where the ventures' Container Apps apps live, `<subscription id>/<resource group>`. With CONTROL_URL it gives the
	// deployer, whose rollback the /rollback route runs; without it /rollback answers that no deployer runs.
	VENTURE_APPS?: string;
	// The container registry their images are built in, `<subscription id>/<resource group>/<registry>`, and the managed
	// identity each app pulls them with, by its resource id (L141). VENTURE_APPS without both is refused at start, since no
	// preview or release could then have an image.
	VENTURE_REGISTRY?: string;
	VENTURE_PULL_IDENTITY?: string;
	// The weekly mailbox isolation test's Graph checks (G-27, docs/spec/07-security.md), once per business app: the scan
	// app's client id, whose secret the vault holds as m365/scan-client-secret, the tenant's mailboxes every app must be
	// denied beside every other business's (M365_DENY), the mailboxes outside the tenant, the owner's and the recovery
	// mailbox (M365_OUTSIDE), and when an app's scope last changed.
	M365_SCAN_CLIENT_ID?: string;
	M365_DENY?: readonly string[];
	M365_OUTSIDE?: readonly string[];
	M365_SCOPE_CHANGED_AT?: string;
	// The Key Vault where the keeper writes each venture runner's registration token under its business's scope, with the
	// executor's managed identity (L17, vault.ts keyVaultKeeper). Without it, and with no keeper in deps, every
	// gitlab.create_project is refused as no_token_store.
	KEY_VAULT_URL?: string;
};

export type ExecutorDeps = {
	clock: MainClock;
	fetchFn?: typeof fetch;
	// Replaces the transport of a host, such as graph.microsoft.com's (lane B) or a rehearsal fake.
	transports?: Readonly<Record<string, Transport>>;
	// Replaces the exchange of a build's source and log with Azure's storage, whose hosts Azure names per call.
	blobs?: Blobs;
	// Replaces the web reader's request to a public site.
	webGet?: Get;
	// Replaces the adapters by provider, such as the rehearsal's with development manifests.
	// `mailboxOf` answers each served mail connector's own mailbox, for the mail adapter's effects feed.
	adapters?: (base: { pool: pg.Pool; unsubscribe: { base: string; key: Buffer }; confirm: string; mailboxOf: (connector: ConnectorId) => string | null }) => ReadonlyMap<string, Adapter>;
	// Keeps a new venture runner's token in the executor's vault scope for its business (A14, spec 18). Tests and the
	// rehearsal may pass a fake keeper. Without one, KEY_VAULT_URL's keeper keeps it, and without that, every
	// gitlab.create_project is refused as no_token_store.
	runnerTokens?: (business: BusinessId, token: string) => Promise<void>;
	// Whether that keeper holds a runner token for the business, so a gitlab.create_project under a new approval makes no
	// second runner (L49). Without it, every run makes its runner.
	runnerTokenHeld?: (business: BusinessId) => Promise<boolean>;
	// The GitLab VM's idle minutes before its stop, in place of the policy's. Only the rehearsal's wrapper sets it, so the
	// VM outlasts one of the night's hourly dispatch runs, as the policy's 30 minutes outlast production's minute (L39).
	idleMinutes?: number;
};

// The executor's own secrets, in PROCESS_SCOPE. The first pilot runbook names each by its Key Vault name
// (tools/check-wired.ts).
export const INTERNAL_KEY = "executor/internal-key";
export const CONTROL_KEY = "executor/capability-public-key";
export const UNSUBSCRIBE_KEY = "executor/unsubscribe-key";
export const GITLAB_AUTOMATION = "platform/gitlab-automation-token";
export const M365_SCAN_SECRET = "m365/scan-client-secret";
// The entity's key for a sale's payer (docs/spec/10-research-and-ventures.md#capital-review): `payer` is the
// HMAC-SHA256 of the billing address under it, so G-18 counts distinct payers and no address is stored. It is read once
// at the start, kept in this process's memory and never logged. The executor does not start without it: every sale would
// have no payer, so no market test could pass and no venture would show a paying customer (L165).
export const PAYER_KEY = "executor/payer-key";
// The internal GitLab's certificate, in PLATFORM_SCOPE, where the ventures' runner jobs read the same secret (L156).
export const GITLAB_CA = "gitlab-ca";
export const NOTIFY_PATH = "/graph/notify";
// Each live Stripe connector's webhook endpoint is <PUBLIC_BASE>/stripe/<connector>, set in Stripe by the operator.
export const STRIPE_PATH = "/stripe";
// A venture's signup form posts to <PUBLIC_BASE>/signup/<business>, which the host forwards to control's /signup.
export const SIGNUP_PATH = "/signup";
// A customer's checkout posts to <PUBLIC_BASE>/checkout/<business>, which the host forwards to control's /checkout with
// the absolute URL, so the session's return pages, /checkout/<business>/paid and /cancelled, are on this host (L61 B).
export const CHECKOUT_PATH = "/checkout";
export const DAY_MS = 86_400_000;
// audit.reconcile_interval_hours (17): how often the effects feeds are read and reconciled.
const RECONCILE_MS = (JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8")) as { audit: { reconcile_interval_hours: number } }).audit.reconcile_interval_hours * 3_600_000;
const MINUTE_MS = 60_000;
// provisioning.open_source_allowed: the licenses venture CI's license job allows with no compliance case.
const OPEN_SOURCE_ALLOWED: readonly string[] = (JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8")) as { provisioning: { open_source_allowed: string[] } }).provisioning.open_source_allowed;

// The process did not start: its environment or a credential was refused. The message names a reference, never a secret.
export class StartRefused extends Error {}

const PULL_IDENTITY = /^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/providers\/microsoft\.managedidentity\/userassignedidentities\/[^/]+$/i;

// G-26: every host the live manifests may reach, once each, sorted.
export const egressList = (manifests: readonly Manifest[]): string[] => [...new Set(manifests.flatMap((m) => m.endpoints))].sort();

export type Route = (body: Record<string, unknown>) => Promise<unknown>;
// A route's typed refusal: the port answers it with its own status, such as the mint's 409 `no_project` (L79).
export class StatusAnswer {
	readonly status: number;
	readonly value: unknown;
	constructor(status: number, value: unknown) {
		this.status = status;
		this.value = value;
	}
}

async function readBody(req: IncomingMessage): Promise<string | null> {
	let text = "";
	for await (const chunk of req) {
		text += String(chunk);
		if (text.length > 1 << 20) return null;
	}
	return text;
}

// The control process's port. A request without the key is answered 401 with nothing else; every other answer is
// signed with the key.
export function internalServer(key: string, routes: Readonly<Record<string, Route>>, failed: (e: unknown) => void): Server {
	return createServer((req, res) => {
		const path = new URL(req.url ?? "/", "http://internal.invalid").pathname;
		if (!same(req.headers.authorization ?? "", `Bearer ${key}`)) return void res.writeHead(401).end();
		const answer = (status: number, value: unknown) => {
			const text = JSON.stringify(value);
			res.writeHead(status, { "content-type": "application/json", [MAC_HEADER]: macOf(key, path, text) }).end(text);
		};
		(async () => {
			const route = req.method === "POST" && Object.hasOwn(routes, path) ? routes[path] : undefined;
			if (!route) return answer(404, { error: "no such route" });
			const text = await readBody(req);
			if (text === null) return answer(413, { error: "too large" });
			const body = text ? JSON.parse(text) : {};
			const value = await route(typeof body === "object" && body !== null ? body : {});
			if (value instanceof StatusAnswer) answer(value.status, value.value);
			else answer(200, value);
		})().catch((e: unknown) => {
			failed(e);
			if (!res.headersSent) answer(500, { error: e instanceof Error ? e.message : String(e) });
		});
	});
}

// Control's client for the internal port (packages/control/loop/store.ts's ports). It sends the key and refuses an
// answer whose signature is not the key's for that route.
export function executorPorts(base: string, key: () => Promise<string>, fetchFn: typeof fetch = fetch) {
	// refused: a route's typed refusal, read from its own status and body; any other error answer throws.
	const post = async <T>(path: string, body: object = {}, refused?: (status: number, value: unknown) => T | undefined): Promise<T> => {
		const k = await key();
		const r = await fetchFn(`${base.replace(/\/+$/, "")}${path}`, { method: "POST", headers: { authorization: `Bearer ${k}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10 * MINUTE_MS) });
		const text = await r.text();
		if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(k, path, text))) throw new Error(`the executor's answer to ${path} does not carry the key`);
		const typed = r.ok ? undefined : refused?.(r.status, JSON.parse(text));
		if (typed !== undefined) return typed;
		if (!r.ok) throw new Error(`the executor answered ${path} with ${r.status}: ${text}`);
		return JSON.parse(text) as T;
	};
	const backfill: ProcessorBackfill = () => post("/backfill");
	const versions: GitLabPort = () => post("/versions");
	const dispatch: DispatchPort = (work) => post("/dispatch", work);
	const effects = (since: Instant, until: Instant) => post<readonly { connector: ConnectorId; ok: boolean; effects?: number }[]>("/effects", { since, until });
	// The synthetic checks' rollback of a release whose check failed (delivery's Rollback), by the executor's deployer.
	const rollback = (r: { business: string; release: string; check: string; at: string }) => post<{ revision: string }>("/rollback", r);
	// The deployer's other calls, for a venture's own app: a preview of a CI-green commit, and an approved
	// deploy.release's capability, which the executor runs once.
	const preview = (r: { business: string; app: string; commit: string }) => post<Deployed>("/deploy/preview", r);
	// A sandboxed task's project token on its venture's project, for the runner's sandbox (L30).
	const sandboxToken = (r: { business: string; task: string }) =>
		post<SandboxToken | NoProject>("/sandbox/token", r, (status, v) => (status === 409 && (v as { code?: unknown }).code === "no_project" ? { ok: false, reason: "no_project" } : undefined));
	const execute = (capability: SignedCapability) => post<Deployed>("/execute", { capability });
	// An approved library.publish's capability (B3), which the executor runs once.
	const libraryPublish = (capability: SignedCapability) => post<LibraryPublished>("/library/publish", { capability });
	// A design or code version's files at the commit its card pins, for the session that reviews or reuses it.
	const libraryFiles: FilesPort = (x) => post<LibraryFiles>("/library/files", x);
	// A research run's read of a public page, or its search of a public source (L143).
	const web: WebPort = (x) => post<WebAnswer>("/web/read", x);
	// The mail.subscriptions cycle: each folder's subscription renewed or made again as it falls due.
	const mailSubscriptions = (at: Instant) => post<{ renewed: number; created: number; skipped?: { connector: string; business: string | null }[] }>("/mail/subscriptions", { at });
	// The mail.isolation_test cycle: the isolation report of each business app the executor serves.
	const mailIsolation = (at: Instant) => post<Isolation>("/mail/isolation", { at });
	// A hosted checkout session, which control asks for once the launch gate and the checkout hold let the offer sell (L61 B).
	const checkout = (x: { connector: ConnectorId; call: Call }) => post<Answer>(CHECKOUT_PATH, x);
	// control/infra's apply driver (L45, L48): one resource's change, and the lookups of changes whose answer was lost.
	const infraApply = {
		apply: (call: ApplyCall) => post<Applied>("/infra/apply", { call }),
		reconcile: (attempts: readonly { call: ApplyCall; started_at: number }[]) => post<Reconciled[]>("/infra/reconcile", { attempts }),
	};
	// provisioning's verify of an owner exception's account (L82 D1 a). The packet stays in control: the executor reads the
	// provider's account with the provider's own credential. An executor that does not answer verifies nothing.
	const verifyAccount = (x: { provider: string; business: BusinessId | null; packet: unknown }) =>
		post<AccountVerified>("/verify/account", { provider: x.provider, business: x.business }).catch((): AccountVerified => ({ ok: false, reason: "executor_unavailable" }));
	// The names among a connector's vault secrets that the executor's vault does not hold, never a value (L67, L82).
	const vaultAbsent = (x: { connector: ConnectorId; names: string[] }) => post<{ absent: string[] }>("/vault/absent", x);
	// The bank.feed cycle's read of the entity's checking account (05's bank feed).
	const bankFeed = () => post<BankRead>("/bank/feed");
	return { backfill, versions, dispatch, effects, rollback, preview, sandboxToken, execute, libraryPublish, libraryFiles, web, mailSubscriptions, mailIsolation, infraApply, checkout, verifyAccount, vaultAbsent, bankFeed };
}

// Control's port as the executor calls it. Every answer must carry the internal key's signature for its route, or the
// caller throws and acts on nothing: a forward serves no page, and the deployer switches no traffic.
export function controlPort(control: string, key: string, fetchFn: typeof fetch = fetch) {
	const post = async <T>(path: string, body: object): Promise<T> => {
		const r = await fetchFn(`${control.replace(/\/+$/, "")}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(MINUTE_MS) });
		const text = await r.text();
		if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) throw new Error(`control's answer to ${path} does not carry the key`);
		if (!r.ok) throw new Error(`control answered ${path} with ${r.status}`);
		return JSON.parse(text) as T;
	};
	// G-60 at the switch: control's release_refusal() for the release's action request, or null when it may go.
	const recheck = async (action: object, release: string): Promise<string | null> => (await post<{ refusal: string | null }>("/releases/recheck", { action, release })).refusal;
	return { post, recheck };
}

// The public host's forward to control's port for the unsubscribe, confirmation and signup routes: control writes what a
// link or a form changes and answers its page, signed with the internal key. The forward carries the request's method,
// URL and body, which a signup form posts. An answer the key did not sign is refused, so the host answers 500 rather
// than serve it.
export function controlForward(control: string, key: string, path: string, fetchFn: typeof fetch = fetch) {
	const port = controlPort(control, key, fetchFn);
	return (req: { method: string; url: string; body?: string }): Promise<Page> => port.post<Page>(path, { method: req.method, url: req.url, body: req.body ?? "" });
}

const listen = (server: Server, port: number): Promise<number> =>
	new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, () => resolve((server.address() as AddressInfo).port));
	});
const close = (server: Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));
const unavailable = async (): Promise<Page> => ({ status: 503, contentType: "text/plain; charset=utf-8", body: "unavailable" });

// What one daily effects round answers for a connector: how many effects it recorded, or why it read none.
export type EffectsRead = { connector: ConnectorId; ok: true; effects: number } | { connector: ConnectorId; ok: false; reason: string };

// One round of the daily effects read (G-71), each connector in turn. A read that throws, such as the Graph transport's
// error or a Stripe error answer, counts as that connector's failure, and the round goes on with the rest.
export async function effectsRound(connectors: readonly ConnectorId[], read: (c: ConnectorId) => Promise<{ ok: true; effects: number } | { ok: false; reason: string }>): Promise<EffectsRead[]> {
	const out: EffectsRead[] = [];
	for (const connector of connectors) {
		const r = await read(connector).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
		out.push(r.ok ? { connector, ok: true, effects: r.effects } : { connector, ok: false, reason: r.reason });
	}
	return out;
}

// The venture's Container Apps connector, a business of this entity's, which a preview's rows name
// (docs/spec/03-domain-model.md#connector-lifecycle). Its launch plan's app step writes it approved, and its first
// preview that lands makes it tested, so a preview takes it approved, tested or live.
export const previewConnector =
	(pool: pg.Pool, entity: LegalEntityId) =>
	async (business: BusinessId): Promise<ConnectorId | null> =>
		(
			await pool.query("select c.id from connector c join business b on b.id = c.business where c.business = $1 and b.entity = $2 and c.provider = $3 and c.state in ('approved', 'tested', 'live') order by c.id limit 1", [
				business,
				entity,
				CONTAINER_APPS.provider,
			])
		).rows[0]?.id ?? null;

// The launch adapters by provider. Until signed bundles (PR-18), each carries its repository manifest; the rehearsal
// passes its own. The mail adapters read each business's footer and sender from the mail_footer view (B2), and refuse a
// send for a business with neither on file.
function launchAdapters(base: Parameters<NonNullable<ExecutorDeps["adapters"]>>[0], now: () => number): ReadonlyMap<string, Adapter> {
	const body = approvedBody(base.pool);
	const { footer, sender } = mailIdentity(base.pool);
	return new Map<string, Adapter>([
		["stripe", new Stripe()],
		// Each business's own mailbox, from its app in the vault, for each connector's effects feed.
		["m365-mail", withInboundWrites(m365Mail({ body, footer, unsubscribe: base.unsubscribe, mailboxOf: base.mailboxOf }))],
		["sendgrid", sendgrid({ body, footer, sender, unsubscribe: base.unsubscribe, confirm: base.confirm })],
		["gitlab", gitlab({ now })],
	]);
}

export async function startExecutor(env: ExecutorEnv, deps: ExecutorDeps) {
	const problems = startProblems(env.OFFICE_ENV, []);
	if (problems.length) throw new StartRefused(problems.join("; "));
	if (env.VENTURE_APPS && !(env.VENTURE_REGISTRY && env.VENTURE_PULL_IDENTITY)) throw new StartRefused("VENTURE_APPS needs VENTURE_REGISTRY and VENTURE_PULL_IDENTITY: without them no venture's app has an image to run");
	if (env.VENTURE_PULL_IDENTITY && !PULL_IDENTITY.test(env.VENTURE_PULL_IDENTITY)) throw new StartRefused("VENTURE_PULL_IDENTITY is a user-assigned managed identity's resource id");
	const registry = ((setting) => {
		try {
			return setting ? registryOf(setting) : null;
		} catch (e) {
			throw new StartRefused((e as Error).message);
		}
	})(env.VENTURE_REGISTRY);
	const { clock } = deps;
	const fetchFn = deps.fetchFn ?? fetch;
	const environment = env.OFFICE_ENV;
	const now = () => clock.now();
	const iso = (ms: number) => new Date(ms).toISOString() as Instant;
	const vaultToken = managedIdentity({ resource: KEY_VAULT_RESOURCE, now, fetchFn });
	const vault: Vault = /^https:\/\//.test(env.VAULT) ? keyVault({ url: env.VAULT, token: vaultToken, environment, fetchFn }) : fileVault(env.VAULT, environment);
	// The runner tokens' keeper (L17): a fake one from deps, else Key Vault's under KEY_VAULT_URL, else none.
	const keeper = deps.runnerTokens
		? { keep: deps.runnerTokens, held: deps.runnerTokenHeld }
		: env.KEY_VAULT_URL
			? keyVaultKeeper({ url: env.KEY_VAULT_URL, token: vaultToken, environment, fetchFn })
			: null;
	const own = async (ref: string) => (await vault(PROCESS_SCOPE, ref)).secret;
	const refused = (e: unknown): never => {
		throw e instanceof VaultRefused ? new StartRefused(`executor: ${e.message}`) : e;
	};
	const internalKey = await own(INTERNAL_KEY).catch(refused);
	const controlKey = createPublicKey(await own(CONTROL_KEY).catch(refused));
	const unsubscribe = { base: `${env.PUBLIC_BASE}/unsubscribe`, key: Buffer.from(await own(UNSUBSCRIBE_KEY).catch(refused), "utf8") };
	const payerKey = Buffer.from(await own(PAYER_KEY).catch(refused), "utf8");

	const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 8 });
	const timers: (() => void)[] = [];
	const servers: Server[] = [];
	const stop = async () => {
		for (const t of timers.splice(0)) t();
		await Promise.all(servers.splice(0).map(close));
		await pool.end();
	};
	try {
		// Each business's own mail app and mailbox (L61 D), read from the vault under its connector's scope.
		const mail = mailApps({ pool, entity: env.ENTITY, vault });
		await mail.load();
		const adapters = (deps.adapters ?? ((b) => launchAdapters(b, now)))({ pool, unsubscribe, confirm: `${env.PUBLIC_BASE}/confirm`, mailboxOf: mail.mailboxOf });
		const arm = armTransport({ fetchFn });
		const bank = mercuryManifest(environment);
		let gl: Transport | null = null;
		const transport = routeByHost({
			"api.stripe.com": stripeTransport(fetchFn),
			"api.sendgrid.com": sendgridTransport({ environment, fetchFn }),
			"management.azure.com": arm,
			...Object.fromEntries(bank.endpoints.map((host) => [host, mercuryTransport(fetchFn)])),
			"gitlab.com": publicRead(fetchFn),
			"gitlab.office.internal": { send: async (r) => (gl ??= gitlabTransport({ ca: (await vault(PLATFORM_SCOPE, GITLAB_CA)).secret })).send(r) },
			// Graph, through the business app whose secret a request carries, which fetches its token from
			// login.microsoftonline.com itself, through fetchFn.
			...(env.M365_TENANT ? { "graph.microsoft.com": mail.transport({ tenant: env.M365_TENANT, now, fetchFn }) } : {}),
			...deps.transports,
		});
		const started = await start({ pool, entity: env.ENTITY, environment, controlKey, adapters, vault, transport, clock }).catch(refused);
		const ex = started.executor;
		const failed = (e: unknown) => console.error(`executor: ${e instanceof Error ? e.message : String(e)}`);

		const live = async () => (await pool.query("select c.id, c.provider from connector c join business b on b.id = c.business where b.entity = $1 and c.state = 'live' order by c.id", [env.ENTITY])).rows as { id: ConnectorId; provider: string }[];
		const manifestOf = (provider: string): Manifest | null => {
			const a = adapters.get(provider);
			const p = a ? parseManifest(a.manifest) : null;
			return p?.ok ? p.value : null;
		};
		const infra = env.GITLAB_VM ? [COMPUTE, DEPLOYMENTS, CONTAINER_APPS, RELEASES, ...(registry ? [REGISTRY] : [])] : [];
		// The bank feed's token, or null while the vault holds none. A token tagged for another environment, or a live one in
		// development, is refused as every other credential is (G-26).
		const bankToken = () => vault(PROCESS_SCOPE, BANK_FEED_TOKEN).catch((e: unknown) => (e instanceof VaultMissing ? null : Promise.reject(e)));
		// A build's source and log go through Azure's blob hosts, whose account Azure names per call. The web reader asks
		// only the sites of core's list.
		const egress = async () => [...egressList([...(await live()).flatMap((c) => manifestOf(c.provider) ?? []), ...infra, ...((await bankToken()) ? [bank] : [])]), ...(env.GITLAB_VM && registry ? [BLOB_HOSTS] : []), ...SITES.map((s) => s.host)];

		// The scheduled effects read (G-71): each live connector whose adapter lists an effects feed, once every
		// audit.reconcile_interval_hours, over the last two intervals. A reconcile run covers the two intervals before it
		// from the latest read that reaches back to its start (17), so each read overlaps the last by an interval, and no
		// effect falls between two reads however late a timer fires.
		const effects = async (since: Instant, until: Instant) => {
			await mail.load();
			const feeds = (await live()).filter((c) => adapters.get(c.provider)?.effects).map((c) => c.id);
			return effectsRound(feeds, async (c) => {
				const r = await ex.readEffects(c, since, until);
				return r.ok ? r : { ok: false, reason: r.reason };
			});
		};
		const daily = async () => {
			for (const r of await effects(iso(now() - 2 * RECONCILE_MS), iso(now()))) if (!r.ok) failed(new Error(`effects read of ${r.connector}: ${r.reason}`));
		};
		timers.push(clock.every(RECONCILE_MS, () => void daily().catch(failed)));

		// The processor.backfill cycle's port, through each processor connector's executor `call`.
		// A processor connector's receiver, whose `call` is the executor's, so every read and checkout is recorded first (G-70).
		const receiver = (connector: ConnectorId): Receiver => ({ pool, connector, webhookSecret: "", call: (c) => ex.call(connector, c), environment, now: () => Math.floor(now() / 1000), payerKey });
		const backfill = processorBackfill({ pool, entity: env.ENTITY, nowS: () => Math.floor(now() / 1000), receiver });
		// Stripe's signed webhooks (08): the endpoint of each Stripe connector the executor serves (SERVES: a live one, or an
		// incubating venture's for its launch tests) is STRIPE_PATH/<connector>, verified with that connector's
		// stripe-webhook-secret from the vault and stored by receive.ts, which keys on Stripe's event id, so a replayed
		// delivery stores nothing twice and one past the signature's tolerance is refused as stale.
		const stripeWebhook = async (req: HostRequest): Promise<Page> => {
			const json = (status: number, body: unknown): Page => ({ status, contentType: "application/json", body: JSON.stringify(body) });
			if (req.method !== "POST") return json(405, { reason: "method" });
			const connector = new URL(req.url, "https://host.invalid").pathname.slice(STRIPE_PATH.length + 1) as ConnectorId;
			const served = await pool.query(`select from connector c join business b on b.id = c.business where c.id = $1 and b.entity = $2 and c.provider = 'stripe' and ${SERVES}`, [connector, env.ENTITY]);
			if (!served.rowCount) return json(404, { reason: "no_connector" });
			const r = await receive({ ...receiver(connector), webhookSecret: (await vault(connector, "stripe-webhook-secret")).secret }, req.signature ?? "", req.body);
			return json(r.status, r);
		};

		// The company GitLab's ports: power with its minute's check, the runners poll and the version check.
		let dispatch: DispatchPort = async () => ({ started: [], running: false });
		let held = false;
		let versions: GitLabPort = async () => [];
		const stopped = toolsStopped({ pool, entity: env.ENTITY });
		const armToken = managedIdentity({ resource: ARM_RESOURCE, now, fetchFn });
		// L45 and L48: control's apply driver hands over one resource's change at a time, with its infra template, and the
		// applier deploys it with the executor's ARM credential. Each deployment call is a provider.called row of the
		// entity. The applier gives up waiting before control's port does, and reconciliation finds the rest.
		const changes = infraPort({
			applier: azureApplier({
				send: direct(DEPLOYMENTS, transport, { credential: armToken, stopped, record: toolCalled({ pool, entity: env.ENTITY, tool: DEPLOYMENTS.provider }) }),
				clock,
				record: async (d) => console.log(`executor: deployment ${d.name} of ${d.idempotency_key} ended ${d.state}`),
				timeoutMs: 8 * MINUTE_MS,
			}),
			stop: toolsStop({ pool, entity: env.ENTITY }),
			now,
		});
		// The bank feed (05): the checking account's settled transactions and balance, read with a Read Only token of its own,
		// never the bank token that may touch cards (O-12). Each call is a provider.called row of the entity.
		const statement = mercuryFeed({ send: direct(bank, transport, { credential: () => vault(PROCESS_SCOPE, BANK_FEED_TOKEN), stopped, record: toolCalled({ pool, entity: env.ENTITY, tool: bank.provider }) }), now });
		const webCalled = toolCalled({ pool, entity: env.ENTITY, tool: WEB });
		const web = webReader({
			get: deps.webGet ?? publicGet(),
			reads: webReads(pool, env.ENTITY, now),
			record: (operation, url) => webCalled({ method: "GET", host: url.hostname, path: url.pathname, query: Object.fromEntries(url.searchParams), body: null, key: null, credential: "" }, { operation, params: {}, query: {}, body: null, key: null }),
			stopped,
			now,
			wait: (ms) => clock.sleep(ms),
		});
		const bankFeed = async (): Promise<BankRead> => ((await bankToken()) ? statement() : { ok: false, reason: "no_token" });
		// The account verify behind control's provisioning (L82 D1 a): the company subscription under the managed identity,
		// recorded as the executor's own call, and a business's account through the business's connector this executor
		// serves, whose call the core records. The answer names the account, never a credential.
		const subscriptionRead = direct(SUBSCRIPTION, transport, { credential: armToken, stopped, record: toolCalled({ pool, entity: env.ENTITY, tool: SUBSCRIPTION.provider }) });
		const verifyAccount = accountVerifier(async (provider, business) => {
			if (provider === SUBSCRIPTION.provider) return { send: subscriptionRead, params: {} };
			if (!manifestOf(provider)?.operations[ACCOUNT_READ]) return "no_reader";
			const k = business
				? ((await pool.query(`select c.id from connector c join business b on b.id = c.business where c.business = $1 and b.entity = $2 and c.provider = $3 and ${SERVES} order by c.id limit 1`, [business, env.ENTITY, provider])).rows[0]?.id as ConnectorId | undefined)
				: undefined;
			if (!k) return null;
			const mailbox = provider === "m365-mail" ? ((await mail.load(), mail.mailboxOf(k)) ?? "") : null;
			return { send: async (c) => ((a) => (a.ok ? a.answer : undefined))(await ex.call(k, c)), params: mailbox === null ? {} : { mailbox } };
		});
		const glAdapter = gitlab({ now });
		const glManifest = manifestOf("gitlab") ?? glAdapter.parsed;
		const glSend = direct(glManifest, transport, { credential: () => vault(PROCESS_SCOPE, GITLAB_AUTOMATION), stopped, check: glAdapter.check, record: toolCalled({ pool, entity: env.ENTITY, tool: "gitlab" }) });
		// A sandboxed task's project token (L30), minted with the automation token on the venture's own project, after the
		// company GitLab's VM is started when GITLAB_VM names one.
		let inUse: <T>(holder: string, body: () => Promise<T>) => Promise<T> = (_holder, body) => body();
		const mintSandbox = sandboxTokenMinter({ pool, entity: env.ENTITY, send: glSend, now, use: (holder, body) => inUse(holder, body) });
		// The ventures' releases (PR-12e): the deployer asks control's port for G-60's recheck right before a switch, and
		// acts only on control's signed answer. Its rollback is the synthetic checks' (/rollback).
		const [appsSubscription, appsGroup] = (env.VENTURE_APPS ?? "").split("/");
		// The ventures' CI reads and the CI template's install, which are no company tool's call.
		const ventureGitlab = direct(glManifest, transport, { credential: () => vault(PROCESS_SCOPE, GITLAB_AUTOMATION), stopped, check: glAdapter.check });
		const deploy =
			env.CONTROL_URL && appsSubscription && appsGroup
				? deployer({
						arm: direct(CONTAINER_APPS, transport, { credential: armToken, stopped }),
						gitlab: ventureGitlab,
						// Every venture's apps live in VENTURE_APPS's resource group; each call names its app.
						app: () => ({ subscription: appsSubscription, group: appsGroup, app: "" }),
						connector: previewConnector(pool, env.ENTITY),
						controlKey,
						now,
						recheck: controlPort(env.CONTROL_URL, internalKey, fetchFn).recheck,
						deployedOf: (release) => deployedOf(pool, release),
						called: deliveryCalled({ pool, entity: env.ENTITY }),
						record: deliveryRecord({ pool, entity: env.ENTITY }),
						reviewed: (review) => reviewedOf(pool, env.ENTITY, review),
						image: (business, commit) => imageOf(pool, business, commit),
						pullIdentity: env.VENTURE_PULL_IDENTITY ?? "",
					})
				: null;
		const deployed = () => {
			if (!deploy) throw new Error("no deployer runs here: VENTURE_APPS or OFFICE_CONTROL_URL is unset");
			return deploy;
		};
		// A14 and A12: an approved gitlab.create_project, each call checked by the GitLab adapter for its action and recorded
		// under its request before it is sent.
		const makeProject = env.GITLAB_VENTURES_GROUP
			? projectMaker({
					pool,
					entity: env.ENTITY,
					controlKey,
					now,
					namespace: env.GITLAB_VENTURES_GROUP,
					gitlab: (record, action) => direct(glManifest, transport, { credential: () => vault(PROCESS_SCOPE, GITLAB_AUTOMATION), stopped, check: (r) => glAdapter.check?.(r, action), record }),
					allowed: OPEN_SOURCE_ALLOWED,
					keep: keeper?.keep ?? null,
					held: keeper?.held,
				})
			: null;
		// B3: an approved library.publish, through the library group's own token, each call recorded under the request.
		const librarySender = (record: Direct["record"]) => librarySend(glAdapter, transport, { vault: (ref) => vault(PROCESS_SCOPE, ref), stopped, record });
		const publishLibrary = libraryPublisher({ pool, entity: env.ENTITY, controlKey, now, send: librarySender });
		const readLibrary = libraryTags(librarySender(undefined)).read;
		if (env.GITLAB_VM) {
			const armSend = direct(COMPUTE, transport, { credential: armToken, stopped, record: toolCalled({ pool, entity: env.ENTITY, tool: COMPUTE.provider }) });
			const policy = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8")).provisioning;
			const ci = runners({ gitlab: glSend, arm: armSend, ventures: venturesOf({ pool, entity: env.ENTITY, vm: env.GITLAB_VM, gitlab: glSend }) });
			const tool = power({
				vm: env.GITLAB_VM,
				location: env.GITLAB_LOCATION ?? "",
				arm: armSend,
				gitlab: glSend,
				clock,
				idleMinutes: deps.idleMinutes ?? policy.self_hosted_idle_minutes_before_stop,
				backup: { script: "/usr/local/sbin/office-gitlab-backup", timeoutMs: 30 * MINUTE_MS },
				record: backupRecord({ pool, entity: env.ENTITY, tool: "gitlab", vm: env.GITLAB_VM }),
				lastBackup: await latestBackup({ pool, entity: env.ENTITY, tool: "gitlab" }),
				// A sandboxed session clones and pushes while it runs, and an approved fix waits for its merge. control says each
				// minute whether there is either.
				busy: () => ci.busy() || held,
			});
			timers.push(clock.every(MINUTE_MS, () => void tool.tick().catch(failed)));
			// L39: the dispatch minute also reads each venture's default-branch head, through the deployer's CI read.
			const heads = deploy ? headReads({ pool, entity: env.ENTITY, head: (b) => headOf(ventureGitlab, b), readCi: (b, c) => deploy.readCi(b, c) }) : undefined;
			// L138: and does control's GitLab work, each fix read and license setting recorded as the deployer records its own.
			const mine = async (b: BusinessId) => (await pool.query("select from business where id = $1 and entity = $2", [b, env.ENTITY])).rowCount === 1;
			const act = deploy
				? gitlabWorker({
						mine,
						readFix: (x) => deploy.readFix(x),
						mergeFix: (x) => deploy.mergeFix(x.review),
						archive: projectArchiver({
							pool,
							gitlab: (b) => direct(glManifest, transport, { credential: () => vault(PROCESS_SCOPE, GITLAB_AUTOMATION), stopped, check: (r) => checkRetire(r, b) }),
							record: deliveryRecord({ pool, entity: env.ENTITY }),
							now,
						}),
						setExceptions: async (business, exceptions) => {
							await setExceptions(ventureGitlab, business, exceptions);
							await deliveryRecord({ pool, entity: env.ENTITY })({ type: "ci.exceptions_set", business, payload: { exceptions: [...exceptions].sort(), at: iso(now()) } });
						},
					})
				: undefined;
			// L141: and builds the image of each venture's newest green commit in the ventures' registry. The two files of a
			// build go to the signed addresses Azure answers, each recorded before it is sent, as every call is.
			const called = toolCalled({ pool, entity: env.ENTITY, tool: REGISTRY.provider });
			const images =
				deploy && registry
					? imageBuilder({
							at: registry,
							registry: direct(REGISTRY, transport, { credential: armToken, stopped, record: called }),
							gitlab: ventureGitlab,
							blobs: deps.blobs ?? azureBlobs({ fetchFn }),
							recordBlob: (operation, host) => called({ method: operation === "source.upload" ? "PUT" : "GET", host, path: "/", query: {}, body: null, key: null, credential: "" }, { operation, params: {}, query: {}, body: null, key: null }),
							builds: buildRecord({ pool, entity: env.ENTITY, now }),
							now,
						})
					: undefined;
			dispatch = dispatchPort(ci, tool, heads, act, () => void tool.use("fix.merge", async () => {}).catch((e: unknown) => (e instanceof OwnerStopped ? undefined : failed(e))), images);
			inUse = (holder, body) => tool.use(holder, body);
			const releases = direct(RELEASES, transport, { credential: () => "", stopped, record: toolCalled({ pool, entity: env.ENTITY, tool: RELEASES.provider }) });
			const current = async () => tool.version() ?? (await tool.use("version_check", async () => tool.version())) ?? Promise.reject(new Error("GitLab did not report its version"));
			versions = versionCheck({ releases, current, policy: { max_minor_releases_behind: policy.self_hosted_max_minor_releases_behind, security_patch_days: policy.self_hosted_security_patch_days }, now });
		}

		const mailManifest = adapters.get("m365-mail") ? manifestOf("m365-mail") : null;
		// The inbox of each business's own mailbox, through that business's connector and app.
		const mailboxes = async () => (await mail.load()).apps.map((a) => ({ connector: a.connector, mailbox: a.mailbox }));
		const inbound = mailManifest ? mailInbound({ pool, executor: ex, manifest: mailManifest, notificationUrl: `${env.PUBLIC_BASE}${NOTIFY_PATH}`, now: () => iso(now()), mailboxes }) : null;
		const host = mailHost({
			notifyPath: NOTIFY_PATH,
			unsubscribePath: "/unsubscribe",
			subscriptions: inbound ? inbound.subscriptions : async () => [],
			wake: inbound ? inbound.wake : async () => undefined,
			// Without control's address the routes answer 503: nothing here may write a suppression or a confirmation.
			unsubscribe: env.CONTROL_URL ? controlForward(env.CONTROL_URL, internalKey, "/unsubscribe", fetchFn) : unavailable,
			confirm: { path: "/confirm", handle: env.CONTROL_URL ? controlForward(env.CONTROL_URL, internalKey, "/confirm", fetchFn) : unavailable },
			// A venture's signup form posts to SIGNUP_PATH/<business>; control's signupEndpoint records the address (A1).
			signup: { path: SIGNUP_PATH, handle: env.CONTROL_URL ? controlForward(env.CONTROL_URL, internalKey, SIGNUP_PATH, fetchFn) : unavailable },
			// A customer's checkout goes to control's checkoutEndpoint, which runs the launch gate first (L61 B).
			checkout: { path: CHECKOUT_PATH, handle: env.CONTROL_URL ? ((forward) => (req: HostRequest) => forward({ ...req, url: `${env.PUBLIC_BASE}${req.url}` }))(controlForward(env.CONTROL_URL, internalKey, CHECKOUT_PATH, fetchFn)) : unavailable },
			stripe: { path: STRIPE_PATH, handle: stripeWebhook },
			now: () => iso(now()),
			failed,
		});
		// The weekly isolation test (G-27), once per business app the executor serves: Graph's checks with that app's
		// token and the scan app's, each minted from the vault. The Exchange RBAC rows come from the operator's PowerShell
		// step, which no process here runs, so the report carries Graph's checks only.
		const isolated = async (at: Instant): Promise<Isolation> => {
			if (!env.M365_TENANT || !env.M365_SCAN_CLIENT_ID || !env.M365_SCOPE_CHANGED_AT) throw new Error("the isolation test needs M365_TENANT, M365_SCAN_CLIENT_ID and M365_SCOPE_CHANGED_AT");
			const { apps } = await mail.load();
			const scan = { clientId: env.M365_SCAN_CLIENT_ID, secret: await own(M365_SCAN_SECRET) };
			return isolation({ apps, tenant: env.M365_TENANT, scan, deny: env.M365_DENY ?? [], outside: env.M365_OUTSIDE ?? [], scopeChangedAt: env.M365_SCOPE_CHANGED_AT, at, fetchFn });
		};
		const pub = serve(host, failed);
		servers.push(pub);
		const hostPort = await listen(pub, env.HOST_PORT);
		const internal = internalServer(
			internalKey,
			{
				"/backfill": () => backfill(),
				"/versions": () => versions(),
				"/dispatch": (b) => {
					const work: GitLabWork = { fixes: (b.fixes ?? []) as FixRead[], merges: (b.merges ?? []) as FixMerge[], exceptions: (b.exceptions ?? []) as GitLabWork["exceptions"], archives: (b.archives ?? []) as BusinessId[], sandboxed: b.sandboxed === true };
					held = work.sandboxed || work.merges.length > 0 || work.archives.length > 0;
					return dispatch(work);
				},
				"/bank/feed": () => bankFeed(),
				"/effects": (b) => effects(String(b.since) as Instant, String(b.until) as Instant),
				"/egress": () => egress(),
				"/rollback": async (b) => deployed().rollback({ business: String(b.business), release: String(b.release), check: String(b.check), at: String(b.at) }),
				// A preview of a CI-green commit on one of the venture's apps. It takes no capability: no customer reaches it.
				"/deploy/preview": (b) => deployed().preview({ business: String(b.business) as BusinessId, app: String(b.app), commit: String(b.commit) }),
				// A sandboxed task's project token, which control asks for once it checked the task (L30).
				// A venture with no GitLab project yet answers 409 `no_project` (L79).
				"/sandbox/token": async (b) => {
					const t = await mintSandbox({ business: String(b.business) as BusinessId, task: String(b.task) });
					return "ok" in t ? new StatusAnswer(409, { code: t.reason }) : t;
				},
				// An approved action's capability, run on the action control stored for its request, which the handler checks
				// against the signed digest: a deploy.release through the deployer, a gitlab.create_project through makeProject.
				"/execute": async (b) => {
					const signed = b.capability as SignedCapability;
					const kind = signed?.payload?.kind;
					// L42: every other kind runs through the executor's core, which claims it and checks its digest itself.
					if (kind !== "deploy.release" && kind !== "gitlab.create_project") return ex.execute(signed);
					if (kind === "gitlab.create_project" && !makeProject) throw new Error("no gitlab.create_project runs here: GITLAB_VENTURES_GROUP is unset");
					const stored = (await pool.query("select action from action_request where id = $1", [signed.payload.request])).rows[0]?.action as ActionOf<"deploy.release"> | ActionOf<"gitlab.create_project"> | undefined;
					if (!stored) return { ok: false, reason: "unknown_capability" };
					if (stored.kind !== kind) return { ok: false, reason: "not_this_action" };
					// A project's create runs on the company GitLab, so it holds the VM, started first when it is deallocated (L45).
					return stored.kind === "deploy.release" ? deployed().release(signed, stored) : inUse("create_project", () => makeProject!(signed, stored));
				},
				// An approved library.publish's capability, run on the action control stored for its request (B3).
				"/library/publish": async (b) => {
					const signed = b.capability as SignedCapability;
					if (signed?.payload?.kind !== "library.publish") throw new Error(`no handler runs a ${String(signed?.payload?.kind)} capability here`);
					const stored = (await pool.query("select action from action_request where id = $1", [signed.payload.request])).rows[0]?.action as ActionOf<"library.publish"> | undefined;
					if (!stored) return { ok: false, reason: "unknown_capability" };
					if (stored.kind !== "library.publish") return { ok: false, reason: "not_this_action" };
					// The library group lives on the company GitLab too, so the tag's calls hold its VM (L45).
					return inUse("library_publish", () => publishLibrary(signed, stored));
				},
				// A library version's files, read at the commit its card pins, on the same VM.
				"/library/files": (b) => inUse("library_files", () => readLibrary({ slug: String(b.slug), commit: String(b.commit), ...(typeof b.path === "string" ? { path: b.path } : {}) })),
				// One page or search for a research run, whose task type's access control sends with it (L143).
				"/web/read": (b) => web(b as unknown as WebCall),
				// One resource's change of a delegated plan, after control's stops and recheck, and the lookups of changes whose
				// answer was lost (L45, L48).
				// One hosted checkout session on a Stripe connector this executor serves, through its `call`, for control's
				// checkoutEndpoint once the gate passed (L61 B). No other operation runs here.
				[CHECKOUT_PATH]: async (b) => ((b.call as Call | undefined)?.operation === "checkout" ? ex.call(String(b.connector) as ConnectorId, b.call as Call) : { ok: false, reason: "disallowed" }),
				"/infra/apply": (b) => changes.apply(b.call),
				"/infra/reconcile": (b) => changes.reconcile(b.attempts),
				// Without the mail connector there is nothing to keep.
				"/mail/subscriptions": (b) => (inbound ? keepSubscriptions(inbound, String(b.at) as Instant) : Promise.resolve({ renewed: 0, created: 0 })),
				"/mail/isolation": (b) => isolated(String(b.at) as Instant),
				// Whether the account an owner exception asked for answers at its provider (L82 D1 a).
				"/verify/account": (b) => verifyAccount({ provider: String(b.provider), business: typeof b.business === "string" ? (b.business as BusinessId) : null }),
				// Which of a connector's vault secrets the vault does not hold, before the owner clears its vault exception (L67,
				// L82). It answers names only, never a value.
				"/vault/absent": async (b) => ({ absent: await absentOf(vault, String(b.connector) as ConnectorId, Array.isArray(b.names) ? b.names.map(String) : []) }),
			},
			failed,
		);
		servers.push(internal);
		const internalPort = await listen(internal, env.INTERNAL_PORT);
		return { url: `http://127.0.0.1:${hostPort}`, internal: `http://127.0.0.1:${internalPort}`, refused: started.refused, failed: started.failed, egress, receiver, stop };
	} catch (e) {
		await stop();
		throw e;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const e = process.env;
	// The composition root's clock: the rehearsal's offset clock when OFFICE_CLOCK_FILE names its file, else the wall clock.
	const clock: MainClock = e.OFFICE_CLOCK_FILE
		? await import("../core/clock.ts").then((m) => ((c) => ({ ...m.executorClock(c), every: c.every }))(m.offsetClock(e.OFFICE_CLOCK_FILE as string)))
		: {
				now: () => Date.now(),
				sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
				every: (ms, tick) => {
					const t = setInterval(tick, ms);
					return () => clearInterval(t);
				},
			};
	const env: ExecutorEnv = {
		OFFICE_ENV: e.OFFICE_ENV as Environment,
		DATABASE_URL: e.DATABASE_URL ?? "",
		ENTITY: (e.ENTITY ?? "") as LegalEntityId,
		VAULT: e.VAULT ?? "",
		HOST_PORT: Number(e.HOST_PORT ?? 0),
		INTERNAL_PORT: Number(e.INTERNAL_PORT ?? 0),
		PUBLIC_BASE: e.PUBLIC_BASE ?? "",
		...(e.GITLAB_VM ? { GITLAB_VM: e.GITLAB_VM, GITLAB_LOCATION: e.GITLAB_LOCATION ?? "" } : {}),
		...(/^[1-9][0-9]{0,15}$/.test(e.GITLAB_VENTURES_GROUP ?? "") ? { GITLAB_VENTURES_GROUP: Number(e.GITLAB_VENTURES_GROUP) } : {}),
		...(e.OFFICE_CONTROL_URL ? { CONTROL_URL: e.OFFICE_CONTROL_URL } : {}),
		...(e.M365_TENANT ? { M365_TENANT: e.M365_TENANT } : {}),
		...(e.VENTURE_APPS ? { VENTURE_APPS: e.VENTURE_APPS } : {}),
		...(e.VENTURE_REGISTRY ? { VENTURE_REGISTRY: e.VENTURE_REGISTRY } : {}),
		...(e.VENTURE_PULL_IDENTITY ? { VENTURE_PULL_IDENTITY: e.VENTURE_PULL_IDENTITY } : {}),
		...(e.M365_SCAN_CLIENT_ID ? { M365_SCAN_CLIENT_ID: e.M365_SCAN_CLIENT_ID } : {}),
		...(e.M365_SCOPE_CHANGED_AT ? { M365_SCOPE_CHANGED_AT: e.M365_SCOPE_CHANGED_AT } : {}),
		...(e.M365_DENY ? { M365_DENY: e.M365_DENY.split(",").filter(Boolean) } : {}),
		...(e.M365_OUTSIDE ? { M365_OUTSIDE: e.M365_OUTSIDE.split(",").filter(Boolean) } : {}),
		...(e.KEY_VAULT_URL ? { KEY_VAULT_URL: e.KEY_VAULT_URL } : {}),
	};
	try {
		const x = await startExecutor(env, { clock });
		console.log(JSON.stringify({ type: "executor.started", url: x.url, internal: x.internal, refused: x.refused, failed: x.failed.map((f) => f.message), egress: await x.egress() }));
		const quit = () => void x.stop().then(() => process.exit(0));
		process.once("SIGTERM", quit);
		process.once("SIGINT", quit);
	} catch (err) {
		console.error(err instanceof StartRefused ? err.message : `executor: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
}
