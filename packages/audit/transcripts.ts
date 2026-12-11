// The transcript store (docs/spec/17-audit-and-transcripts.md#agent-transcripts, G-72 and G-73): the runner's create-only
// writer, the legal holds the audit job applies from control's `transcript.held` and `transcript.released`, the daily
// purge on day audit.transcript_retention_days, and the only read, which records `transcript.viewed` first.
import type pg from "pg";
import { newId } from "../core/ids.ts";
import type { Stored, TranscriptStore } from "../runner/transcript.ts";
import { transcriptAction } from "../../spec/audit/chain.ts";
import { type BlobStore, Refused, sha256 } from "./store.ts";
import { append } from "./trail.ts";

const RUN = /^run_[0-9A-HJKMNP-TV-Z]{26}$/;
export const transcriptName = (run: string) => {
	if (!RUN.test(run)) throw new Error(`${run} is not a run id`);
	return `transcripts/${run}.jsonl`;
};
const runOf = (name: string) => /^transcripts\/(run_[0-9A-HJKMNP-TV-Z]{26})\.jsonl$/.exec(name)?.[1] ?? null;

// The runner's store: the transcript collects as it streams and is created once when the run finishes. A second
// transcript for the same run is refused, so the run fails rather than replace what was stored.
export function blobTranscripts(store: BlobStore): TranscriptStore {
	return {
		async open(run) {
			const name = transcriptName(run);
			const parts: Buffer[] = [];
			return {
				async write(chunk) {
					parts.push(Buffer.from(chunk, "utf8"));
				},
				async finish(): Promise<Stored> {
					const body = Buffer.concat(parts);
					await store.create("runs", name, body);
					return { sha256: sha256(body), bytes: body.length };
				},
			};
		},
	};
}

// Control's records of a hold and its release (`control` inserts both). A transcript is held while any hold placed on it
// has no release.
export async function recordHold(control: pg.Pool, entity: string, run: string, hold: string, reason: string): Promise<void> {
	await control.query("select append_event($1, 'transcript.held', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [newId("event"), entity, JSON.stringify({ run, hold, reason })]);
}
export async function recordRelease(control: pg.Pool, entity: string, run: string, hold: string): Promise<void> {
	await control.query("select append_event($1, 'transcript.released', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [newId("event"), entity, JSON.stringify({ run, hold })]);
}

export async function openHolds(db: pg.Pool | pg.PoolClient): Promise<Set<string>> {
	const r = await db.query(`select h.payload ->> 'run' as run from event h
		where h.type = 'transcript.held' and not exists (
			select from event x where x.type = 'transcript.released' and x.payload ->> 'run' = h.payload ->> 'run' and x.payload ->> 'hold' = h.payload ->> 'hold')`);
	return new Set(r.rows.map((x) => x.run as string));
}

export type Ctx = { db: pg.Pool; store: BlobStore; entity: string };

// Put the legal hold on each held transcript, and take it off each one whose last hold was released.
export async function applyHolds(ctx: Ctx): Promise<{ held: string[]; released: string[] }> {
	const open = await openHolds(ctx.db);
	const out = { held: [] as string[], released: [] as string[] };
	for (const b of await ctx.store.list("runs", "transcripts/")) {
		const run = runOf(b.name);
		if (!run || open.has(run) === b.legal_hold) continue;
		await ctx.store.legalHold("runs", b.name, open.has(run));
		(open.has(run) ? out.held : out.released).push(run);
	}
	return out;
}

// The daily purge: each transcript on day `retentionDays` or later with no hold open is deleted, and `transcript.purged`
// records it. The record commits only if the delete succeeded, so a refused delete records nothing.
export async function purgeTranscripts(ctx: Ctx, retentionDays: number, now: Date): Promise<string[]> {
	await applyHolds(ctx);
	const open = await openHolds(ctx.db);
	const purged: string[] = [];
	for (const b of await ctx.store.list("runs", "transcripts/")) {
		const run = runOf(b.name);
		const age = Math.floor((now.getTime() - Date.parse(b.created_at)) / 86_400_000);
		if (!run || transcriptAction(age, open.has(run) || b.legal_hold, retentionDays) === "keep") continue;
		const c = await ctx.db.connect();
		try {
			await c.query("begin");
			await append(c, ctx.entity, "transcript.purged", { run, blob: b.name, age_days: age });
			await ctx.store.remove("runs", b.name);
			await c.query("commit");
			purged.push(run);
		} catch (e) {
			await c.query("rollback").catch(() => {});
			if (!(e instanceof Refused)) throw e;
		} finally {
			c.release();
		}
	}
	return purged;
}

// Who may read a transcript (G-73): the owner any, the independent reviewer and Compliance only one their own audit,
// challenge or case cites. No other reader.
// session: the owner's console session, which an owner command's event names (docs/spec/17-audit-and-transcripts.md).
export type Reader = { role: string; title: "owner" | "independent_reviewer" | "compliance" | string; session?: object };
export const mayRead = (reader: Reader, cited: boolean) => reader.title === "owner" || ((reader.title === "independent_reviewer" || reader.title === "compliance") && cited);

// Read a transcript for `reader`, as control does. It records `transcript.viewed` with the reader and the reason, and
// returns the text only once that record has committed.
export async function readTranscript(
	control: pg.Pool,
	store: BlobStore,
	entity: string,
	reader: Reader,
	run: string,
	reason: string,
	cited = false,
): Promise<{ ok: true; text: string } | { ok: false; reason: "not_permitted" | "no_reason" | "not_stored" }> {
	if (!mayRead(reader, cited)) return { ok: false, reason: "not_permitted" };
	if (!RUN.test(run)) return { ok: false, reason: "not_stored" };
	if (!reason.trim()) return { ok: false, reason: "no_reason" };
	const body = await store.get("runs", transcriptName(run));
	if (!body) return { ok: false, reason: "not_stored" };
	await control.query("select append_event($1, 'transcript.viewed', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, $4)", [
		newId("event"),
		entity,
		JSON.stringify({ run, reader: reader.role, title: reader.title, reason: reason.trim(), ...(reader.session ? { session: reader.session } : {}) }),
		reader.role,
	]);
	return { ok: true, text: body.toString("utf8") };
}
