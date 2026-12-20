// The executor entry (build plan PR-09a): how the executor process starts, and how it makes a mail connector's inbound
// calls, its delta reads and its subscription writes, each with its provider.called row committed first (G-70).
//
//   start      the executor, its live connectors, then recover() before it takes any capability, so a write a crash left
//              claimed with no final receipt is resolved by lookup, and what it left, such as a reply draft, is deleted
//   inbound    PR-11's deltaRound, createSubscription and renewSubscription, each handed the executor's graph(): its
//              `record` commits the call's provider.called row and checks the holds and stops, and its `send` sends
//              only what was recorded. The two subscription writes run without a capability, as the mail adapter's
//              writesWithoutCapability lists them; migration 0020 drops their capability_operation rows.
//   backfill   the processor.backfill cycle's port: PR-12's feedCycle, through each receiver's executor `call`
import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { Manifest } from "../core/connector/manifest.ts";
import type { BusinessId, CapabilityId, ConnectorId, LegalEntityId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { createSubscription, deltaRound, renewSubscription, type Wake } from "../connectors/m365-mail/inbound.ts";
import { sha256 } from "../connectors/m365-mail/mail.ts";
import { cursorOf, recordRound, tx } from "../connectors/m365-mail/store.ts";
import type { ProcessorBackfill } from "../control/loop/store.ts";
import { feedCycle } from "../runner/feed.ts";
import type { Adapter } from "./connector.ts";
import { type Config, type Executor, executor, type Outcome, Unrecovered } from "./executor.ts";

// The mail writes the executor sends without a capability: they change only the business's own subscriptions.
export const MAIL_FREE_WRITES: readonly string[] = ["subscription.create", "subscription.renew"];

export const withInboundWrites = <A extends Adapter>(a: A): A => ({ ...a, writesWithoutCapability: [...(a.writesWithoutCapability ?? []), ...MAIL_FREE_WRITES] });

// The process start. The executor takes no capability before recover() has run. A capability whose recovery threw
// stays claimed for the next start, and the others are recovered, so the process starts with the failures reported.
export async function start(cfg: Config): Promise<{ executor: Executor; refused: { connector: ConnectorId; problems: string[] }[]; recovered: { capability: CapabilityId; outcome: Outcome }[]; failed: Error[] }> {
	const ex = executor(cfg);
	const { refused } = await ex.load();
	try {
		return { executor: ex, refused, recovered: await ex.recover(), failed: [] };
	} catch (e) {
		if (e instanceof Unrecovered) return { executor: ex, refused, recovered: e.recovered, failed: e.errors as Error[] };
		throw e;
	}
}

export type Folder = { connector: ConnectorId; mailbox: string; folder: string };
export type Kept = { id: string; connector: ConnectorId; business?: string | null; mailbox: string; folder: string; expires_at: Instant; client_state_sha256: string };

export type InboundConfig = {
	// office_executor.
	pool: pg.Pool;
	executor: Pick<Executor, "graph">;
	// The mail adapter's parsed manifest, whose operations deltaRound's links are parsed against.
	manifest: Manifest;
	// The public URL of the host's notification route (host.ts), for notificationUrl and lifecycleNotificationUrl.
	notificationUrl: string;
	now: () => Instant;
	maxPages?: number;
	// Each mail connector the executor serves with the shared mailbox its business's app reads (spec 07: one app and one
	// mailbox per business). Customer mail arrives in each one's inbox, through that business's own connector.
	mailboxes: () => Promise<readonly { connector: ConnectorId; mailbox: string }[]>;
};

const answered = (a: unknown): { id: string; expires_at: Instant } => {
	const r = a as { id?: unknown; expirationDateTime?: unknown } | null;
	if (typeof r?.id !== "string" || !r.id || typeof r.expirationDateTime !== "string" || Number.isNaN(Date.parse(r.expirationDateTime))) throw new Error("Graph answered a subscription without its id and expiry");
	return { id: r.id, expires_at: new Date(Date.parse(r.expirationDateTime)).toISOString() as Instant };
};

export function mailInbound(cfg: InboundConfig) {
	const { pool } = cfg;
	const iso = (t: unknown) => new Date(t instanceof Date ? t.getTime() : Date.parse(String(t))).toISOString() as Instant;

	// The inbox of each served connector's own mailbox.
	async function folders(): Promise<Folder[]> {
		return (await cfg.mailboxes()).map((m) => ({ connector: m.connector, mailbox: m.mailbox, folder: "inbox" }));
	}

	async function subscriptions(): Promise<Kept[]> {
		// Each with its connector's business, which a run that skips an unserved connector records (L74).
		const rows = (await pool.query("select s.id, s.connector, k.business, s.mailbox, s.folder, s.expires_at, s.client_state_sha256 from mail_subscription s left join connector k on k.id = s.connector order by s.connector, s.mailbox, s.folder, s.expires_at, s.id")).rows;
		return rows.map((r) => ({ id: String(r.id), connector: r.connector as ConnectorId, business: r.business == null ? null : String(r.business), mailbox: String(r.mailbox), folder: String(r.folder), expires_at: iso(r.expires_at), client_state_sha256: String(r.client_state_sha256) }));
	}

	// One delta round of a folder, stored with its cursor. Returns how many messages were new.
	async function resync(f: Folder): Promise<number> {
		const business = (await pool.query("select business from connector where id = $1", [f.connector])).rows[0]?.business as BusinessId | undefined;
		if (!business) throw new Error(`no connector ${f.connector}`);
		const at = cfg.now();
		const round = await deltaRound(cfg.manifest, cfg.executor.graph(f.connector), await cursorOf(pool, f.connector, f.mailbox, f.folder), at, cfg.maxPages);
		return recordRound(pool, { connector: f.connector, business, messages: round.messages, cursor: round.cursor, at });
	}

	// A new subscription for a folder, with a fresh clientState of which only the SHA-256 is stored.
	async function subscribe(f: Folder): Promise<Kept> {
		const client_state = randomBytes(32).toString("base64url");
		const a = answered(await createSubscription(cfg.executor.graph(f.connector), { mailbox: f.mailbox, folder: f.folder, notification_url: cfg.notificationUrl, client_state, at: cfg.now() }));
		const kept: Kept = { ...f, ...a, client_state_sha256: sha256(client_state) };
		await tx(pool, async (c) => {
			await c.query("select lock_chain_heads()");
			await c.query("insert into mail_subscription (id, connector, mailbox, folder, expires_at, client_state_sha256) values ($1, $2, $3, $4, $5, $6)", [kept.id, kept.connector, kept.mailbox, kept.folder, kept.expires_at, kept.client_state_sha256]);
		});
		return kept;
	}

	async function renew(s: Kept): Promise<void> {
		const a = answered(await renewSubscription(cfg.executor.graph(s.connector), s, cfg.now()));
		await tx(pool, async (c) => {
			await c.query("select lock_chain_heads()");
			await c.query("update mail_subscription set expires_at = $2 where id = $1", [s.id, a.expires_at]);
		});
	}

	// What a verified notification asks for, in order: a renewal, a new subscription for a removed one, a delta round.
	async function wake(w: Wake & { subscription: Kept }): Promise<void> {
		const s = w.subscription;
		for (const step of w.steps) {
			if (step === "renew") await renew(s);
			else if (step === "recreate") await subscribe({ connector: s.connector, mailbox: s.mailbox, folder: s.folder });
			else await resync({ connector: s.connector, mailbox: s.mailbox, folder: s.folder });
		}
	}

	return { folders, subscriptions, resync, subscribe, renew, wake };
}

export type MailInbound = ReturnType<typeof mailInbound>;

// The processor.backfill cycle's port (packages/control/loop/store.ts): PR-12's feedCycle on each live processor
// connector's receiver, whose `call` is the executor's, so every backfill read is recorded first (G-70).
export const processorBackfill = (cfg: Parameters<typeof feedCycle>[0]): ProcessorBackfill => () => feedCycle(cfg);
