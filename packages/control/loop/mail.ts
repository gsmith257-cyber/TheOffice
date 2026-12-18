// The mail cycles (build plan PR-09a): keeping each mailbox folder's Graph subscription alive, and the weekly mailbox
// isolation test (G-27). The executor entry makes every Graph call and records each first (G-70); these cycles only
// decide which calls to ask for, through the Inbound port that packages/executor/entry.ts implements.
import type { ConnectorId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { dueForRenewal, type Subscription } from "../../connectors/m365-mail/inbound.ts";
import type { Check } from "../../connectors/m365-mail/isolation.ts";
import { GraphError } from "../../connectors/m365-mail/transport.ts";

export type Folder = { connector: ConnectorId; mailbox: string; folder: string };
export type Kept = Subscription & { connector: ConnectorId };

export type Inbound = {
	// Every folder the live mail connectors read, so a folder with no subscription yet gets its first one.
	folders(): Promise<Folder[]>;
	subscriptions(): Promise<Kept[]>;
	renew(s: Kept): Promise<unknown>;
	subscribe(f: Folder): Promise<unknown>;
};

const folderOf = (s: Kept): string => `${s.connector}/${s.mailbox}/${s.folder}`;

// One run of the mail.subscriptions cycle: a first subscription for each read folder that has none, since change
// notifications reach only a subscribed folder (08's mail connector); for each folder's newest subscription, a new one
// when it has expired, since Graph then holds it no longer, and a renewal once dueForRenewal says so. A removed
// subscription is replaced at once, on its lifecycle notification, by the executor entry's wake.
export async function keepSubscriptions(inbound: Inbound, at: Instant): Promise<{ renewed: number; created: number }> {
	const newest = new Map<string, Kept>();
	for (const s of await inbound.subscriptions()) {
		const k = folderOf(s);
		if (!newest.has(k) || Date.parse((newest.get(k) as Kept).expires_at) < Date.parse(s.expires_at)) newest.set(k, s);
	}
	let renewed = 0;
	let created = 0;
	for (const f of await inbound.folders())
		if (!newest.has(`${f.connector}/${f.mailbox}/${f.folder}`)) {
			await inbound.subscribe(f);
			created++;
		}
	for (const s of newest.values()) {
		if (Date.parse(s.expires_at) <= Date.parse(at)) {
			await inbound.subscribe({ connector: s.connector, mailbox: s.mailbox, folder: s.folder });
			created++;
		} else if (dueForRenewal(s, at)) {
			// Graph answers 404 for a subscription it holds no longer, as it does for an expired one, so the folder gets a
			// new one (spec 14's mail subscriptions: "a new subscription for an expired one"). Any other refusal fails the run.
			const lost = await inbound.renew(s).then(
				() => false,
				(e: unknown) => (e instanceof GraphError && e.status === 404 ? true : Promise.reject(e)),
			);
			if (lost) {
				await inbound.subscribe({ connector: s.connector, mailbox: s.mailbox, folder: s.folder });
				created++;
			} else renewed++;
		}
	}
	return { renewed, created };
}

export type Report = { code: 0 | 1 | 2 | 3; checks: Check[] };

// One run of the weekly mail.isolation_test cycle (G-27). A failed check holds every mail connector the test covers.
// A run the test refused, or whose result Graph left unknown, has no output, so the watchdog records it missed.
export async function isolationTest(report: () => Promise<Report>, hold: (connector: ConnectorId) => Promise<unknown>, connectors: readonly ConnectorId[]): Promise<Report> {
	const r = await report();
	if (r.code === 1) for (const c of connectors) await hold(c);
	if (r.code === 2 || r.code === 3) throw new Error(`the isolation test ${r.code === 2 ? "refused to run" : "could not tell"}: ${r.checks.filter((c) => c.pass !== true).map((c) => c.check).join(", ")}`);
	return r;
}
