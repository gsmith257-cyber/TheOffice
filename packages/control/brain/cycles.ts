// The brain's scheduled work (docs/spec/09-memory.md, gates G-45 and G-47, build plan PR-13): G-45's daily expire, the
// weekly re-verification sample, the monthly sweep, the nightly rebuild call with its stats, and the nightly git bundle
// to infra/brain's `bundles` container, which the restore drill reads back (07, backups). Each cycle takes its time as
// `at` from the caller's clock and reads no other clock; control's main runs each on its period.
import type pg from "pg";
import { isCurrentClaim } from "../../core/authority/citation.ts";
import type { LegalEntityId, MemoryClaimId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Brain, brain } from "./brain.ts";
import { dayOf } from "./claim.ts";
import { repo } from "./repo.ts";
import type { Worker } from "./worker.ts";

// Where the nightly bundle goes: a blob is created once and never overwritten, as packages/audit/store.ts's BlobStore
// does for one container. Production binds it to infra/brain's versioned `bundles` container.
export type BundleStore = {
	create(name: string, body: Buffer): Promise<void>;
	get(name: string): Promise<Buffer | null>;
	list(prefix: string): Promise<readonly { name: string }[]>;
};

export type BrainCycleConfig = {
	// The process's one publisher, so the cycles' writes take turns with every other write.
	brain: Brain;
	pool: pg.Pool;
	entity: LegalEntityId;
	// The bare repository brain() was built on.
	dir: string;
	worker: Worker;
	bundles: BundleStore;
	// How many claims each weekly sample takes; REVERIFY_SAMPLE by default.
	sample?: number;
};

// The launch defaults: the 10 claims current retrieval returned most in the 7 UTC days up to the run's.
export const REVERIFY_SAMPLE = 10;
export const REVERIFY_DAYS = 7;

// G-45's daily job: each verified claim past its review_by day moves to expired.
export const expire = (cfg: Pick<BrainCycleConfig, "brain">) => async (at: Instant) => ({ expired: (await cfg.brain.expire(at)).map((x) => x.claim) });

// The weekly sample (09, review windows): the current claims ranked by how often current retrieval returned them in the
// last REVERIFY_DAYS, most first, never by age; a claim no retrieval returned is not sampled. G-45's expire runs first,
// so a claim past its review_by is committed expired, as the daily job would, and goes to revalidation, not the sample.
export function reverify(cfg: BrainCycleConfig): (at: Instant) => Promise<{ sampled: readonly MemoryClaimId[]; expired: readonly MemoryClaimId[] }> {
	return async (at) => {
		const { expired } = await expire(cfg)(at);
		const ranked = (
			await cfg.pool.query(
				`select claim from claim_retrieval where entity = $1 and day > $2::date - $3::int and day <= $2::date
				group by claim order by sum(retrievals) desc, claim`,
				[cfg.entity, dayOf(at), REVERIFY_DAYS],
			)
		).rows.map((r) => r.claim as MemoryClaimId);
		const claims = await cfg.brain.claims(ranked);
		const sampled = ranked.filter((id) => {
			const c = claims.get(id);
			return c !== undefined && isCurrentClaim(c, at);
		});
		return { sampled: sampled.slice(0, cfg.sample ?? REVERIFY_SAMPLE), expired };
	};
}

// The monthly sweep: contradicted claims move to contested, with the decisions that cite them, and stale links are listed
// (brain.ts sweep).
export const sweep = (cfg: Pick<BrainCycleConfig, "brain">) => (at: Instant) => cfg.brain.sweep(at);

// The nightly rebuild (09, search): G-45's expire runs first, then the worker rebuilds every index, and control records
// each scope's chunk count, build time and p95 search time, one brain_rebuild row per scope, which the watchdog's brain
// check reads (G-47).
export function rebuild(cfg: Pick<BrainCycleConfig, "brain" | "pool" | "entity" | "worker">) {
	return async (at: Instant) => {
		const { expired } = await expire(cfg)(at);
		const r = await cfg.worker.rebuild();
		const scopes = Object.entries(r.scopes).map(([scope, s]) => ({ scope, chunks: s.chunks, seconds: s.seconds, p95_ms: s.p95_ms ?? null }));
		await cfg.pool.query(
			`insert into brain_rebuild (entity, at, commit, scope, chunks, seconds, p95_ms)
			select $1, $2, $3, s.scope, s.chunks, s.seconds, s.p95_ms from jsonb_to_recordset($4::jsonb) as s(scope text, chunks int, seconds float8, p95_ms float8)`,
			[cfg.entity, at, r.commit, JSON.stringify(scopes)],
		);
		return { ...(r.commit ? { commit: r.commit } : {}), expired, scopes };
	};
}

const prefixOf = (entity: LegalEntityId) => `brain/${entity}/`;
// A blob name's time part: the instant without separators, so names sort in time order.
const stampOf = (at: Instant) => at.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

// The nightly bundle (09, storage): the branch with its whole history, named by the run's time and the commit it holds.
// A night whose head was bundled already writes nothing and names that blob, so a second run, or a run after a crash,
// creates no second copy of one head.
export function bundle(cfg: Pick<BrainCycleConfig, "entity" | "dir" | "bundles">): (at: Instant) => Promise<{ blob: string; commit: string }> {
	return async (at) => {
		const git = repo(cfg.dir);
		if (!(await git.head())) throw new Error("the brain has no commit to bundle: control opens it first");
		const b = await git.bundle();
		const have = (await cfg.bundles.list(prefixOf(cfg.entity))).find((x) => x.name.endsWith(`-${b.commit}.bundle`));
		if (have) return { blob: have.name, commit: b.commit };
		const blob = `${prefixOf(cfg.entity)}${stampOf(at)}-${b.commit}.bundle`;
		await cfg.bundles.create(blob, b.body);
		return { blob, commit: b.commit };
	};
}

// The brain half of the restore drill (07, backups): the latest bundle, or the one named, into a new bare repository at
// `dir`, then the replay, which appends the event of every commit the restored database lacks.
export async function restoreBrain(o: { pool: pg.Pool; entity: LegalEntityId; dir: string; worker: Worker; bundles: BundleStore; blob?: string }, at: Instant) {
	const blob = o.blob ?? (await o.bundles.list(prefixOf(o.entity))).map((x) => x.name).sort().at(-1);
	if (!blob) throw new Error(`no brain bundle under ${prefixOf(o.entity)}`);
	const body = await o.bundles.get(blob);
	if (!body) throw new Error(`${blob} is not in the bundle store`);
	const commit = await repo(o.dir).unbundle(body);
	const replayed = await brain({ pool: o.pool, entity: o.entity, dir: o.dir, worker: o.worker }).open(at);
	return { blob, commit, ...replayed };
}
