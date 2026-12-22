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
export async function recordHold(control: pg.Pool, entity: string, run: string, hold: string, reason: string, cites?: CitingRecord): Promise<void> {
	await append(control, entity, "transcript.held", { run, hold, reason, ...(cites ? { cites } : {}) });
}
export async function recordRelease(control: pg.Pool, entity: string, run: string, hold: string): Promise<void> {
	await append(control, entity, "transcript.released", { run, hold });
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

// A delete the store refused, which the job prints: a hold or a retention longer than the policy's keeps the blob.
export type PurgeRefusal = { run: string; code: Refused["code"]; message: string };

// The daily purge. Each transcript on day `retentionDays` or later with no hold open is deleted, then `transcript.purged`
// records it, so no transaction waits on the store and a refused delete records nothing and is returned. A run that
// stopped partway through a delete left a version of the transcript, which keeps it listed, so the next purge finishes
// the delete and records it then. A run that stopped between a delete and its record left a finished run with no
// version and no record: the next purge records it, marked `found_gone`. A run's transcript exists once the runner
// stores its sha256, and only a purge removes it after retention.
export async function purgeTranscripts(ctx: Ctx, retentionDays: number, now: Date): Promise<{ purged: string[]; refused: PurgeRefusal[] }> {
	await applyHolds(ctx);
	const open = await openHolds(ctx.db);
	const blobs = await ctx.store.list("runs", "transcripts/");
	const purged: string[] = [];
	const refused: PurgeRefusal[] = [];
	const gone = await ctx.db.query(
		`select r.id, floor(extract(epoch from $1::timestamptz - r.finished_at) / 86400)::int as age from agent_run r
		where r.transcript_sha256 is not null and r.finished_at <= $1::timestamptz - make_interval(days => $2) and r.id <> all($3::text[])
			and not exists (select from event p where p.type = 'transcript.purged' and p.payload ->> 'run' = r.id)
		order by r.id`,
		[now.toISOString(), retentionDays, blobs.map((b) => runOf(b.name)).filter((r) => r !== null)],
	);
	for (const r of gone.rows) {
		await append(ctx.db, ctx.entity, "transcript.purged", { run: r.id, blob: transcriptName(r.id), age_days: r.age, found_gone: true });
		purged.push(r.id);
	}
	for (const b of blobs) {
		const run = runOf(b.name);
		const age = Math.floor((now.getTime() - Date.parse(b.created_at)) / 86_400_000);
		if (!run || transcriptAction(age, open.has(run) || b.legal_hold, retentionDays) === "keep") continue;
		try {
			await ctx.store.remove("runs", b.name);
		} catch (e) {
			if (!(e instanceof Refused)) throw e;
			refused.push({ run, code: e.code, message: e.message });
			continue;
		}
		await append(ctx.db, ctx.entity, "transcript.purged", { run, blob: b.name, age_days: age });
		purged.push(run);
	}
	return { purged, refused };
}

// Who reads a transcript besides the owner, who reads any (G-73): each title with the records whose citation of a run lets
// its role read that run's transcript, from transcript_citation. The independent reviewer's audits cite too, by the
// spec, but no audit record exists yet, so a citation by one is refused by name.
export const CITING: Readonly<Record<string, readonly string[]>> = { compliance: ["compliance_case"], independent_reviewer: ["challenge"] };
export const UNBUILT_CITING: Readonly<Record<string, string>> = { audit: "the independent reviewer's audit has no record yet, so it cannot cite a run" };

export class CitationRefused extends Error {
	readonly record_type: string;
	constructor(record_type: string) {
		super(`${record_type}: ${UNBUILT_CITING[record_type] ?? "no such citing record"}`);
		this.record_type = record_type;
	}
}

// Control's record that `record` cites `run`, written in the transaction that makes the citation. `reader` is the role
// whose record it is: the challenger for a challenge, the citing Compliance role for a case. The database refuses a
// record that does not exist, and a challenge row whose reader is not its challenger.
export type CitingRecord = { type: string; id: string };
export async function recordCitation(control: pg.Pool | pg.ClientBase, run: string, record: CitingRecord, reader: string): Promise<void> {
	if (!Object.values(CITING).some((types) => types.includes(record.type))) throw new CitationRefused(record.type);
	await control.query(
		`insert into transcript_citation (run, record_type, record_id, reader, compliance_case, challenge)
		values ($1, $2, $3, $4, case when $2 = 'compliance_case' then $3 end, case when $2 = 'challenge' then $3 end) on conflict do nothing`,
		[run, record.type, record.id, reader],
	);
}

// Whether the record that cites is still open: a compliance case not decided, or a challenged request not yet at its end.
// `k` and `q` are its rows. A citation is made only for an open one, and its legal hold lasts as long.
const OPEN = "(k.state in ('open', 'referred') or q.state in ('pending_approval', 'approved', 'ready', 'executing', 'ambiguous'))";
export async function citable(control: pg.Pool, entity: string, record: CitingRecord, reader: string): Promise<boolean> {
	const r = await control.query(
		`select from (select 1) one
			left join (select c.id, c.state from compliance_case c join business b on b.id = c.business where b.entity = $1) k on $2 = 'compliance_case' and k.id = $3
			left join (select a.id, a.state from action_request a join challenge x on x.action_request = a.id where a.action ->> 'entity' = $1 and x.challenger = $4) q on $2 = 'challenge' and q.id = $3
		where ${OPEN}`,
		[entity, record.type, record.id, reader],
	);
	return r.rowCount! > 0;
}

// The daily pass over the holds that citations placed: it releases each one whose record has closed, and holds again each
// cited transcript whose case reopened, unless the purge has it already. A hold a role placed by hand names no record
// (`cites`), so only that role releases it.
export async function settleCitations(control: pg.Pool, entity: string): Promise<{ released: number; held: number }> {
	const closed = await control.query<{ run: string; hold: string }>(
		`select h.payload ->> 'run' as run, h.payload ->> 'hold' as hold from event h
			left join compliance_case k on h.payload #>> '{cites,type}' = 'compliance_case' and k.id = h.payload #>> '{cites,id}'
			left join action_request q on h.payload #>> '{cites,type}' = 'challenge' and q.id = h.payload #>> '{cites,id}'
		where h.entity = $1 and h.type = 'transcript.held' and h.payload ? 'cites' and ${OPEN} is not true
			and not exists (select from event x where x.type = 'transcript.released' and x.payload ->> 'run' = h.payload ->> 'run' and x.payload ->> 'hold' = h.payload ->> 'hold')
		order by h.seq`,
		[entity],
	);
	for (const r of closed.rows) await recordRelease(control, entity, r.run, r.hold);
	const reopened = await control.query<{ run: string; type: string; id: string }>(
		`select distinct t.run, t.record_type as type, t.record_id as id from transcript_citation t join agent_run a on a.id = t.run and a.entity = $1
			left join compliance_case k on k.id = t.compliance_case left join action_request q on q.id = t.challenge
		where ${OPEN} and not exists (select from event p where p.type = 'transcript.purged' and p.payload ->> 'run' = t.run)
			and not exists (select from event h where h.type = 'transcript.held' and h.payload ->> 'run' = t.run and h.payload #>> '{cites,id}' = t.record_id
				and not exists (select from event x where x.type = 'transcript.released' and x.payload ->> 'run' = t.run and x.payload ->> 'hold' = h.payload ->> 'hold'))`,
		[entity],
	);
	for (const r of reopened.rows) await recordHold(control, entity, r.run, newId("hold"), "its case reopened", { type: r.type, id: r.id });
	return { released: closed.rows.length, held: reopened.rows.length };
}

// session: the owner's console session, which an owner command's event names (docs/spec/17-audit-and-transcripts.md).
export type Reader = { role: string; session?: object };

// A run's stored record, or null for one that is not stored, or whose name is no run's.
export const storedTranscript =
	(store: Pick<BlobStore, "get">) =>
	async (run: string): Promise<string | null> =>
		RUN.test(run) ? ((await store.get("runs", transcriptName(run)))?.toString("utf8") ?? null) : null;

// Read a transcript for `reader`, as control does. The reader's title is its role's, and a reader other than the owner
// reads only a run that one of its own records of its title's citing types cites. It records `transcript.viewed` with
// the reader and the reason, and returns the text only once that record has committed.
export async function readTranscript(
	control: pg.Pool | pg.PoolClient,
	store: Pick<BlobStore, "get">,
	entity: string,
	reader: Reader,
	run: string,
	reason: string,
): Promise<{ ok: true; text: string } | { ok: false; reason: "not_permitted" | "no_reason" | "not_stored" }> {
	if (!RUN.test(run)) return { ok: false, reason: "not_stored" };
	const who = (
		await control.query<{ title: string; cited_by: string[] }>(
			"select r.name as title, array(select t.record_type from transcript_citation t where t.run = $2 and t.reader = r.id) as cited_by from role r where r.id = $1",
			[reader.role, run],
		)
	).rows[0];
	const types = (who && CITING[who.title]) ?? [];
	if (!who || (who.title !== "owner" && !types.some((t) => who.cited_by.includes(t)))) return { ok: false, reason: "not_permitted" };
	// The console's form caps the reason at 200 characters; a request that skips the form meets the same cap here.
	if (!reason.trim() || reason.length > 200) return { ok: false, reason: "no_reason" };
	const body = await store.get("runs", transcriptName(run));
	if (!body) return { ok: false, reason: "not_stored" };
	await control.query("select append_event($1, 'transcript.viewed', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, $4)", [
		newId("event"),
		entity,
		JSON.stringify({ run, reader: reader.role, title: who.title, reason: reason.trim(), ...(reader.session ? { session: reader.session } : {}) }),
		reader.role,
	]);
	return { ok: true, text: body.toString("utf8") };
}
