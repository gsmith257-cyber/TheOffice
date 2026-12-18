// Provider reconciliation (docs/spec/17-audit-and-transcripts.md#reconciling-against-the-providers, G-71). Each live
// connector's effects feed lists what the provider did. An effect is explained when the trail holds its whole story:
// the executor's external transaction for that provider and reference, the action.executed or action.ambiguous that
// names it, and a provider.called row for the same capability. A processor's sale is explained when its order names a
// hosted checkout the same connector opened: that checkout's provider.called row keeps its key, `checkout/<order>`.
// Any other effect records `effect.unexplained` once.
import type pg from "pg";
import { append } from "./trail.ts";

export type Effect = { connector: string; provider: string; kind: string; ref: string; at: string; amount_cents: number | null; order?: string };
// A feed's read for a window, or why the connector cannot give one. A gap is reported, never recorded as unexplained.
export type FeedRead = { connector: string; effects: Effect[] } | { connector: string; gap: string };
export interface FeedSource {
	connector: string;
	read(since: Date, until: Date): Promise<FeedRead>;
}

// What each launch connector lacks for the executor's window read (its adapter's `effects`), checked against its
// manifest, adapter and provider documents on 17 December 2026. Until each has one, its FeedSource answers the gap.
// The processor's and the mailbox's adapters read a window (build plan PR-17).
export const LAUNCH_GAPS: Record<string, string> = {
	sendgrid:
		"Email Activity's message list takes at most 1000 messages a request and offers no next page, filters by a message's last event time rather than when it was sent, and lists no message's unique_args, so a window read can neither page a day's send log nor name a send by the key its receipt holds",
};
export const gapFeed = (connector: string): FeedSource => ({ connector, read: async () => ({ connector, gap: LAUNCH_GAPS[connector] ?? "no effects feed reader" }) });

// The effect kinds a feed lists that the trail cannot explain yet, by provider and kind, with why. The job reports how
// many the window lists as a gap, never as unexplained effects, until the trail holds their story.
export const KIND_GAPS: Record<string, string> = {
	"stripe payout": "Stripe pays out on its own schedule with no call of the executor's, and treasury's bank reconciliation, not the trail, matches each payout",
};

// A connector's feed as the executor read it. The job makes no provider call: the executor, which holds the keys, read
// the feed through the connector's own adapter, before the job runs. So the window is read up to the end of the
// latest `effects.read` that reaches back to its start, or to `until` if that comes first, and lists the effects in
// between. A window no read reaches back to, or a read that ended more than `staleHours` before `until`, is a gap,
// never an unexplained effect. An effect whose time does not parse cannot be placed outside the window, so it is listed
// too, and is unexplained unless the trail holds its story.
export const storedFeed = (db: pg.Pool, connector: string, staleHours: number): FeedSource => ({
	connector,
	async read(since, until) {
		const r = (
			await db.query(
				`select payload from event where type = 'effects.read' and payload ->> 'connector' = $1 and (payload ->> 'since')::timestamptz <= $2
				order by (payload ->> 'until')::timestamptz desc, seq desc limit 1`,
				[connector, since.toISOString()],
			)
		).rows[0]?.payload;
		if (!r) return { connector, gap: `the executor has not read ${connector}'s effects feed from ${since.toISOString()}` };
		const end = Math.min(until.getTime(), Date.parse(r.until));
		if (end < until.getTime() - staleHours * 3_600_000) return { connector, gap: `the executor has not read ${connector}'s effects feed since ${r.until}, more than ${staleHours} hours before ${until.toISOString()}` };
		const inWindow = (e: { at: string }) => {
			const t = Date.parse(e.at);
			return Number.isNaN(t) || (t >= since.getTime() && t < end);
		};
		return { connector, effects: (r.effects as Omit<Effect, "connector" | "provider">[]).filter(inWindow).map((e) => ({ ...e, connector, provider: String(r.provider) })) };
	},
});

const key = (e: Pick<Effect, "provider" | "ref">) => `${e.provider}:${e.ref}`;

// The effect kind of a sale, by provider, that its order ties to the hosted checkout which opened it.
const CHECKOUT_SALES = new Set(["stripe charge"]);

// The effects whose story the trail holds, keyed provider:ref.
export async function explained(db: pg.Pool, effects: Effect[]): Promise<Set<string>> {
	if (!effects.length) return new Set();
	const sales = effects.filter((e) => CHECKOUT_SALES.has(`${e.provider} ${e.kind}`) && typeof e.order === "string");
	const sold = await db.query(
		`select w.provider || ':' || w.ref as k
		from unnest($1::text[], $2::text[], $3::text[], $4::text[]) w(connector, provider, ref, ord)
		where exists (
			select from event p
			where p.type = 'provider.called' and p.payload ->> 'connector' = w.connector and p.payload ->> 'operation' = 'checkout'
			and p.payload ->> 'key' = 'checkout/' || w.ord)`,
		[sales.map((e) => e.connector), sales.map((e) => e.provider), sales.map((e) => e.ref), sales.map((e) => e.order)],
	);
	const r = await db.query(
		`select t.provider || ':' || t.provider_ref as k
		from external_transaction t
		join unnest($1::text[], $2::text[]) w(provider, ref) on w.provider = t.provider and w.ref = t.provider_ref
		where exists (
			select from event x
			join event p on p.type = 'provider.called' and p.payload ->> 'capability' = x.payload ->> 'capability'
			where x.type in ('action.executed', 'action.ambiguous') and x.payload ->> 'transaction' = t.id)`,
		[effects.map((e) => e.provider), effects.map((e) => e.ref)],
	);
	return new Set([...sold.rows, ...r.rows].map((x) => x.k as string));
}

export type Reconciled = { unexplained: Effect[]; gaps: { connector: string; gap: string }[]; matched: number };

// Read each feed for the window and record `effect.unexplained` for each effect the trail does not explain, once per
// provider reference: a later run that sees the same effect again records nothing more.
export async function reconcile(ctx: { db: pg.Pool; entity: string }, feeds: FeedSource[], since: Date, until: Date): Promise<Reconciled> {
	const out: Reconciled = { unexplained: [], gaps: [], matched: 0 };
	const seen = new Set((await ctx.db.query("select external_ref from event where type = 'effect.unexplained'")).rows.map((x) => x.external_ref as string));
	for (const f of feeds) {
		const read = await f.read(since, until);
		if ("gap" in read) {
			out.gaps.push(read);
			continue;
		}
		const gapped = new Map<string, number>();
		const effects = read.effects.filter((e) => {
			const kind = `${e.provider} ${e.kind}`;
			if (!Object.hasOwn(KIND_GAPS, kind)) return true;
			gapped.set(kind, (gapped.get(kind) ?? 0) + 1);
			return false;
		});
		for (const [kind, n] of gapped) out.gaps.push({ connector: read.connector, gap: `${n} ${kind} effect${n === 1 ? "" : "s"} not reconciled: ${KIND_GAPS[kind]}` });
		const ok = await explained(ctx.db, effects);
		for (const e of effects) {
			if (ok.has(key(e))) {
				out.matched++;
				continue;
			}
			out.unexplained.push(e);
			if (seen.has(key(e))) continue;
			seen.add(key(e));
			await append(ctx.db, ctx.entity, "effect.unexplained", e, key(e));
		}
	}
	return out;
}
