// control's brain publisher and reads (docs/spec/09-memory.md, build plan PR-13, gates G-29, G-45 and G-46). control is
// the brain's only writer. Each write is one git commit whose message names its event id and actor, and the event is
// appended after the commit lands. A crash between the two leaves a commit without its event; replay() appends it with
// the same id, and runs when control opens the brain and under the writer's lock. A tool call's claim is the exception:
// its event lands only in the call's transaction, and a claim whose call ended without it comes off the branch.
//
// Reads check the caller's scopes here: a search passes the worker only the scopes the caller may read, and every
// result's file is read again at the head and checked again, with core's isCurrentClaim for current retrieval.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import type pg from "pg";
import { CLAIM_STATUSES, type Claim, type ClaimStatus } from "../../core/authority/citation.ts";
import { type BusinessId, type LegalEntityId, type MemoryClaimId, newId, parseId, type RoleId, ulid } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import {
	ACTS,
	type Act,
	type Author,
	asClaim,
	type ClaimFile,
	type ClaimKind,
	DEPARTMENTS,
	dayOf,
	isAct,
	isCurrent,
	isTitle,
	mayAuthor,
	mayRead,
	mayReadByAuthor,
	mayVerify,
	parseClaim,
	parseClaimPath,
	parseScope,
	type Reader,
	ROLE_DIRS,
	readme,
	reviewByFits,
	type Scope,
	scan,
	scopeName,
	serialize,
} from "./claim.ts";
import { repo } from "./repo.ts";
import { MAX_SEARCH_LIMIT, type Worker } from "./worker.ts";

export type Refusal =
	| "unknown_role"
	| "invalid_claim"
	| "scope_mismatch"
	| "path_taken"
	| "not_author"
	| "not_verifier"
	| "author_verifies"
	| "wrong_state"
	| "review_by_window"
	| "not_superseded"
	| "unknown_claim"
	| "unknown_dir"
	| "scan"
	| "forbidden_scope"
	| "not_current"
	| "invalid_limit"
	| "invalid_act"
	| "conflict"
	| "locked"
	| "invalid_card";
export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: Refusal; errors?: string[] };
export type Mode = "current" | "historical";

export type Config = {
	pool: pg.Pool;
	entity: LegalEntityId;
	// The bare repository's directory: control's read-write mount of the brain share.
	dir: string;
	worker: Worker;
	// Runs after a write has read the head and before it commits. Tests use it to move the branch there.
	beforeWrite?: () => Promise<void>;
	// Runs after a commit lands and before its event is appended. Tests use it to kill control there.
	afterCommit?: (commit: string) => Promise<void>;
};

// A tool call's open transaction for one write: its connection, and a hook that runs an undo if it does not commit,
// told whether the call sent its COMMIT, which may then have landed though it failed. The write takes the chain heads
// on it before the branch moves, and the replay relies on that transaction holding them until it ends.
export type Tx = { db: pg.ClientBase; onRollback(undo: (inDoubt: boolean) => Promise<unknown>): void };

// What a proposing role supplies. control adds the id, the status, the author and the review fields.
export type Draft = {
	path: string;
	scope: string;
	title: string;
	description: string;
	kind: ClaimKind;
	data_class: ClaimFile["data_class"];
	source: string;
	observed_at: string;
	confidence: ClaimFile["confidence"];
	jurisdiction?: string | null;
	review_by: string;
	supersedes?: MemoryClaimId | null;
	owner?: RoleId;
	body: string;
};

// One write: the commit message's trailers, and the event control appends for it. The event's payload is a function of
// this record and the commit id alone, so the replay writes the event the publisher would have.
export type Write = {
	event: string;
	type: "claim.proposed" | "claim.transitioned";
	actor: RoleId | null;
	claim: MemoryClaimId;
	path: string;
	scope: string;
	business: BusinessId | null;
	act: "propose" | Act;
	from: ClaimStatus | null;
	to: ClaimStatus;
	// A proposal or a role's move inside a tool call's transaction (G-70), whose commit says so with `Call: yes`: its
	// event is appended only by that transaction, never by the replay, which removes the write once that transaction
	// ended without it.
	call?: true;
};
const TRAILERS = { Event: "event", Type: "type", Actor: "actor", Claim: "claim", Path: "path", Scope: "scope", Business: "business", Act: "act", From: "from", To: "to" } as const;
const CALL = "Call";

const businessOf = (s: Scope) => (s.kind === "venture" ? s.business : null);
// The root commit writes the layout and is the only commit with no trailers.
const LAYOUT_MESSAGE = "brain: layout\n";
const STALE_LOCK_MS = 60_000;
// How far past the oldest general event still kept a commit's time must be before the replay acts on it, once the audit
// job has purged the general chain: a day, far above any gap between control's clock, which dates a commit, and the
// database's, which dates an event.
const PURGE_MARGIN_MS = 86_400_000;
// A library item's card (build plan PR-13a): `library/<kind>/<slug>/ITEM.md`, or under a venture for a business's
// item. Its commit carries no event: control appends the item's own event with its database row and renders the card
// from that row, so the replay passes over a card commit, which names nothing but its path.
const CARD = new RegExp(`^(?:ventures/biz_[0-7][0-9A-HJKMNP-TV-Z]{25}/)?library/(?:legal|brand|design|code|infra|vendor|support)/[a-z0-9]+(?:-[a-z0-9]+)*/ITEM\\.md$`);
const cardMessage = (path: string) => `library: card ${path}\n`;
const isCardCommit = (message: string) => {
	const path = message.slice("library: card ".length, -1);
	return message === cardMessage(path) && CARD.test(path);
};
// A removal: the commit that takes a call's claim off the branch, naming the claim's commit, once that call did not
// commit. It carries no write, and the replay appends no event for the commit it names.
const undoMessage = (commit: string) => `brain: undo ${commit}\n`;
const undoneBy = (message: string) => /^brain: undo ([0-9a-f]{40}|[0-9a-f]{64})\n$/.exec(message)?.[1] ?? null;

export function messageOf(w: Write): string {
	const lines = Object.entries(TRAILERS).map(([k, f]) => `${k}: ${w[f] ?? "none"}`);
	if (w.call) lines.push(`${CALL}: yes`);
	return `${w.type} ${w.claim} ${w.act}\n\n${lines.join("\n")}\n`;
}

// The write a commit message records, parsed: each trailer once and in its form, the scope and business those of the
// path, and the event type, act and states one row of the lifecycle. The errors name trailers, never their values.
export function writeOf(message: string): { ok: true; value: Write } | { ok: false; errors: string[] } {
	const errors: string[] = [];
	const got = new Map<string, string | null>();
	for (const line of message.split("\n")) {
		const i = line.indexOf(": ");
		const key = line.slice(0, i);
		if (i < 0 || !(Object.hasOwn(TRAILERS, key) || key === CALL)) continue;
		if (got.has(key)) errors.push(`${key} repeats`);
		const v = line.slice(i + 2);
		got.set(key, v === "none" ? null : v);
	}
	const field = (k: keyof typeof TRAILERS, ok: (v: string | null) => boolean) => {
		const v = got.get(k);
		if (v === undefined) errors.push(`${k} is missing`);
		else if (!ok(v)) errors.push(`${k} is malformed`);
		return v ?? null;
	};
	const isId = (kind: "event" | "role" | "memory_claim") => (v: string | null) => parseId(kind, v).ok;
	const isStatus = (v: string | null) => CLAIM_STATUSES.includes(v as ClaimStatus);
	const where = parseClaimPath(got.get("Path") ?? "");
	const w = {
		event: field("Event", isId("event")),
		type: field("Type", (v) => v === "claim.proposed" || v === "claim.transitioned"),
		actor: field("Actor", (v) => v === null || isId("role")(v)),
		claim: field("Claim", isId("memory_claim")),
		path: field("Path", () => where !== null),
		scope: field("Scope", (v) => where !== null && v === scopeName(where.scope)),
		business: field("Business", (v) => where !== null && v === businessOf(where.scope)),
		act: field("Act", (v) => v === "propose" || isAct(v)),
		from: field("From", (v) => v === null || isStatus(v)),
		to: field("To", isStatus),
	} as Write;
	const call = got.get(CALL);
	if (call !== undefined && call !== "yes") errors.push(`${CALL} is malformed`);
	if (errors.length) return { ok: false, errors };
	if (call === "yes") w.call = true;
	const row = w.act === "propose" ? { type: "claim.proposed", from: [null], to: "proposed", by: ["verifier"] } : { type: "claim.transitioned", ...ACTS[w.act] };
	const fits = w.type === row.type && (row.from as readonly (ClaimStatus | null)[]).includes(w.from) && w.to === row.to && (row.by as readonly string[]).includes(w.actor === null ? "control" : "verifier") && (!w.call || w.actor !== null);
	return fits ? { ok: true, value: w } : { ok: false, errors: ["Type, Act, From, To and Actor are not one row of the lifecycle"] };
}

export const payloadOf = (w: Write, commit: string) => ({ claim: w.claim, path: w.path, scope: w.scope, act: w.act, from: w.from, to: w.to, commit });

class Refused extends Error {
	readonly reason: Refusal;
	readonly errors: string[] | undefined;
	constructor(reason: Refusal, errors?: string[]) {
		super(reason);
		this.reason = reason;
		this.errors = errors;
	}
}
const refuse = (reason: Refusal, errors?: string[]): never => {
	throw new Refused(reason, errors);
};
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
// The claim paths a body's Markdown links name, relative to the claim's directory. A link that leaves the brain or names
// no claim path, such as a web address, is not the brain's to check.
export function linksOf(path: string, body: string): string[] {
	const out = new Set<string>();
	for (const [, target = ""] of body.matchAll(/\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g)) {
		const p = posix.normalize(posix.join(parentOf(path), target));
		if (!p.startsWith("../") && parseClaimPath(p)) out.add(p);
	}
	return [...out];
}
const readmePath = (d: string) => (d ? `${d}/README.md` : "README.md");
const isClaimFile = (p: string) => parseClaimPath(p) !== null;

// The layout's fixed directories, each with its README.md from the first commit.
const LAYOUT = ["", "portfolio", "ventures", "departments", ...DEPARTMENTS.map((d) => `departments/${d}`), "roles", ...ROLE_DIRS.map((r) => `roles/${r}`)];

// A browsable directory: a scope's own directory or a venture's subdirectory.
function scopeOfDir(dir: string): Scope | null {
	const s = parseScope(dir);
	if (s) return s;
	const p = parseClaimPath(`${dir}/x.md`);
	return p && p.scope.kind === "venture" && p.dir === dir ? p.scope : null;
}

export function brain(cfg: Config) {
	const { pool, entity } = cfg;
	const git = repo(cfg.dir);
	let tail: Promise<unknown> = Promise.resolve();
	// One writer: writes and the replay run one at a time, in call order.
	const under = (d: string, p: string) => p.slice(d ? d.length + 1 : 0);
	const serial = <T>(f: () => Promise<T>): Promise<T> => {
		const r = tail.then(f, f);
		tail = r.catch(() => {});
		return r;
	};
	async function run<T>(f: () => Promise<T>): Promise<Outcome<T>> {
		try {
			return { ok: true, value: await f() };
		} catch (e) {
			if (e instanceof Refused) return { ok: false, reason: e.reason, ...(e.errors ? { errors: e.errors } : {}) };
			throw e;
		}
	}
	// Another control instance moved the branch between this write's read and its commit: the write runs once more on the
	// new head, and a second loss comes back as conflict.
	async function retried<T>(f: () => Promise<T>): Promise<Outcome<T>> {
		const r = await run(f);
		return !r.ok && r.reason === "conflict" ? run(f) : r;
	}

	// Inside a caller's transaction, a read goes on its connection (`db`): that transaction holds the chain heads, so a
	// read that waited for another of the pool's connections could wait on a caller that waits on those heads.
	async function roleOf(role: RoleId | undefined, db: pg.Pool | pg.ClientBase = pool): Promise<Reader | null> {
		const r = (await db.query("select name, business from role where id = $1", [role ?? null])).rows[0];
		return role && r && isTitle(r.name) ? { role, title: r.name, business: r.business } : null;
	}
	const readerOf = async (role: RoleId, db?: pg.ClientBase): Promise<Reader> => (await roleOf(role, db)) ?? refuse("unknown_role");
	const citing = async (claim: MemoryClaimId): Promise<string[]> => (await pool.query("select decision from decision_citation where claim = $1 order by decision", [claim])).rows.map((r) => r.decision as string);
	// The business of a claim's author, for the grants that hold per claim (claim.ts). An unknown author has none. The
	// query runs for a missing claim too, so refusing a missing claim takes the steps refusing a hidden one does.
	const authorOf = async (c: ClaimFile | undefined, db?: pg.ClientBase): Promise<Author> => ({ business: (await roleOf(c?.author, db))?.business ?? null });
	// Whether a reader sees a claim: it may read the claim's scope, or this claim by its author, and a proposed claim
	// shows only to its author and the scope's verifiers. A search passes no author: it reads whole scopes.
	const shows = (r: Reader, scope: Scope, c: ClaimFile, author?: Author) =>
		mayRead(r, scope, author) && (c.status !== "proposed" || c.author === r.role || mayVerify(r, scope, author));

	type Snapshot = { head: string | null; files: Map<string, string> };
	const snapshot = async (): Promise<Snapshot> => {
		const head = await git.head();
		return { head, files: await git.files(head) };
	};
	// A file's text in a snapshot, or null.
	const textAt = async (s: Snapshot, path: string): Promise<string | null> => {
		const blob = s.files.get(path);
		return blob ? ((await git.blobs([blob])).get(blob) ?? null) : null;
	};
	async function parsed(s: Snapshot, paths: readonly string[]): Promise<Map<string, ClaimFile>> {
		const text = await git.blobs(paths.map((p) => s.files.get(p) ?? ""));
		const out = new Map<string, ClaimFile>();
		for (const p of paths) {
			const c = parseClaim(text.get(s.files.get(p) ?? "") ?? "");
			if (!c.ok) throw new Error(`${p} in the brain does not parse: ${c.errors.join("; ")}`);
			out.set(p, c.value);
		}
		return out;
	}
	type Found = { path: string; claim: ClaimFile };
	let index: { head: string | null; byId: Map<MemoryClaimId, Found>; byPath: Map<string, Found> } | null = null;
	// Every claim at the head, parsed once per head.
	async function claimIndex(s: Snapshot) {
		if (index?.head !== s.head) {
			const all = [...(await parsed(s, [...s.files.keys()].filter(isClaimFile)))].map(([path, claim]) => ({ path, claim }));
			index = { head: s.head, byId: new Map(all.map((x) => [x.claim.id, x])), byPath: new Map(all.map((x) => [x.path, x])) };
		}
		return index;
	}

	// Directory `d`'s README.md, from the tree with `changed` written (a null text removes its file), listing the claims
	// current at `at`.
	async function readmeOf(s: Snapshot, d: string, changed: Record<string, string | null>, at: Instant): Promise<string> {
		const paths = [...new Set([...s.files.keys(), ...Object.keys(changed)])].filter((p) => changed[p] !== null);
		const inDir = paths.filter((p) => parentOf(p) === d && isClaimFile(p));
		const stored = await parsed(s, inDir.filter((p) => !(p in changed)));
		const claims = inDir.map((p) => {
			const c = p in changed ? parseClaim(changed[p] ?? "") : null;
			return { file: under(d, p), claim: c ? (c.ok ? c.value : refuse("invalid_claim", c.errors)) : (stored.get(p) as ClaimFile) };
		});
		const subdirs = new Set(paths.filter((p) => parentOf(p) !== d && (d === "" || p.startsWith(`${d}/`))).map((p) => under(d, p).split("/")[0] ?? ""));
		return readme(d, claims, [...subdirs], at);
	}
	// The README.md of each directory from a changed file's up to the root.
	async function readmes(s: Snapshot, changed: Record<string, string | null>, at: Instant): Promise<Record<string, string>> {
		const dirs = new Set<string>();
		for (const p of Object.keys(changed)) for (let d = parentOf(p); ; d = parentOf(d)) {
			dirs.add(d);
			if (!d) break;
		}
		const out: Record<string, string> = {};
		for (const d of dirs) out[readmePath(d)] = await readmeOf(s, d, changed, at);
		return out;
	}

	// Whether this call appended the event. Each event is appended once: another control instance's replay may append a
	// write's event between its commit and the writer's append, or two replays the same one at once, and then the id is
	// taken and the work is done.
	async function appendEvent(id: string, type: string, business: BusinessId | null, payload: object, actor: RoleId | null, db: pg.Pool | pg.ClientBase = pool): Promise<boolean> {
		try {
			await db.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6)", [id, type, entity, business, payload, actor]);
			return true;
		} catch (e) {
			const { code, constraint } = e as { code?: string; constraint?: string };
			if (code === "23505" && constraint === "event_pkey") return false;
			throw e;
		}
	}
	const append = (w: Write, commit: string, db?: pg.ClientBase) => appendEvent(w.event, w.type, w.business, payloadOf(w, commit), w.actor, db);
	// Counts each claim that current retrieval returned, on the UTC day of `at`, for the weekly re-verification sample
	// (cycles.ts). Historical reads are reviews, not retrievals, and are not counted.
	async function retrieved(claims: readonly MemoryClaimId[], at: Instant): Promise<void> {
		if (!claims.length) return;
		await pool.query(
			`insert into claim_retrieval (entity, claim, day, retrievals) select $1, c, $2::date, 1 from unnest($3::text[]) c
			on conflict (entity, claim, day) do update set retrievals = claim_retrieval.retrievals + 1`,
			[entity, dayOf(at), claims],
		);
	}
	// A malformed commit's alert id is a function of the entity and the commit, so it is appended once however many
	// replays find the commit.
	const alertId = (commit: string) => {
		const h = createHash("sha256").update(`${entity}\0${commit}`).digest();
		return `evt_${ulid(h.readUIntBE(0, 6), h.subarray(6, 16))}`;
	};

	// A lock older than a minute is a writer that died while moving the branch, or one that stalled there and may still
	// finish: no retry clears it, the runbook does, once every control replica is stopped (infra/brain/README.md).
	const lost = async (): Promise<never> => refuse(((await git.lockAge()) ?? 0) > STALE_LOCK_MS ? "locked" : "conflict");

	// Scan the file name, the commit message and every file written, commit, then the event. Nothing is written when the
	// scan refuses. Inside a caller's transaction (`tx`), the write is a call's (`Call: yes`): the transaction takes the
	// chain heads before the branch moves and holds them until it ends, the event goes on its connection, the claim
	// comes off the branch if that transaction does not commit, and the worker's sync is not awaited, so those heads are
	// not held across a call to the worker.
	async function commit(s: Snapshot, w: Omit<Write, "event">, claim: ClaimFile, at: Instant, tx?: Tx) {
		const text = serialize(claim);
		const files = { [w.path]: text, ...(await readmes(s, { [w.path]: text }, at)) };
		const write: Write = { ...w, event: newId("event"), ...(tx ? { call: true as const } : {}) };
		const message = messageOf(write);
		const scanned: [string, string][] = [["path", w.path], ["commit message", message], ...Object.entries(files)];
		const found = scanned.flatMap(([p, t]) => scan(t).map((rule) => `${p}: ${rule}`));
		if (found.length) refuse("scan", found);
		await cfg.beforeWrite?.();
		if (tx) await tx.db.query("select lock_chain_heads()");
		const id = (await git.write(s.head, files, message, at)) ?? (await lost());
		const parent = s.head;
		// The branch moves back to where the write found it, or, when another write landed on top, a removal takes the
		// claim off. After a COMMIT that failed, the claim stays if its event landed, or if that cannot be read: the replay
		// decides then.
		if (tx) tx.onRollback(async (inDoubt) => (inDoubt && !(await missing(write.event))) || (parent !== null && (await git.unwrite(id, parent))) || (await remove(id, write, at)));
		await cfg.afterCommit?.(id);
		await append(write, id, tx?.db);
		// The index is derived: a worker that misses this sync catches up at its next sync or its nightly rebuild.
		const synced = cfg.worker.sync(id).catch(() => undefined);
		if (!tx) await synced;
		return { claim: claim.id, path: w.path, status: claim.status, commit: id, event: write.event };
	}

	// Takes a call's write off the branch in a removal (undoMessage), dated `at` and with its README files rendered at
	// `at`: the call's own time for its undo, which runs as the call ends, or the replay's, never that of a write the
	// replay removes, which may be days old. A proposal's file goes, and a move's file gets back the text it had before
	// the move. It removes nothing once the file at the head holds another claim or none, or a later move of this one:
	// another removal, or the branch's move back, came first. False when it lost the branch twice; the next replay
	// removes the write then.
	async function remove(commit: string, w: Write, at: Instant): Promise<boolean> {
		const r = await retried(async () => {
			const s = await snapshot();
			const text = await textAt(s, w.path);
			const c = text === null ? null : parseClaim(text);
			if (!c?.ok || c.value.id !== w.claim) return;
			const was = w.act === "propose" ? null : await textAt({ head: null, files: await git.files(`${commit}^`) }, w.path);
			if (was !== null && c.value.status !== w.to) return;
			const files = { [w.path]: was, ...(await readmes(s, { [w.path]: was }, at)) };
			const id = (await git.write(s.head, files, undoMessage(commit), at)) ?? (await lost());
			void cfg.worker.sync(id).catch(() => undefined);
		});
		return r.ok;
	}

	async function proposeIn(role: RoleId, d: Draft, at: Instant, tx?: Tx) {
		const reader = await readerOf(role, tx?.db);
		const where = parseClaimPath(d.path) ?? refuse("invalid_claim", ["path is <scope>/<slug>.md, or a venture's <scope>/<subdirectory>/<slug>.md"]);
		if (scopeName(where.scope) !== d.scope) refuse("scope_mismatch");
		if (!mayAuthor(reader, where.scope)) refuse("not_author");
		const owner = d.owner === undefined ? reader : await roleOf(d.owner, tx?.db);
		if (!owner || !mayAuthor(owner, where.scope)) refuse("invalid_claim", ["owner is not a role that may write in this scope"]);
		const draft: ClaimFile = {
			id: newId("memory_claim"),
			title: d.title,
			description: d.description,
			kind: d.kind,
			scope: d.scope,
			status: "proposed",
			data_class: d.data_class,
			owner: d.owner ?? role,
			author: role,
			verifier: null,
			source: d.source,
			observed_at: d.observed_at as ClaimFile["observed_at"],
			confidence: d.confidence,
			jurisdiction: d.jurisdiction ?? null,
			verified_at: null,
			review_by: d.review_by as ClaimFile["review_by"],
			supersedes: d.supersedes ?? null,
			body: d.body,
		};
		const c = parseClaim(serialize(draft));
		if (!c.ok) return refuse("invalid_claim", c.errors);
		if (!reviewByFits(c.value, dayOf(at))) refuse("review_by_window");
		const s = await snapshot();
		if (s.files.has(d.path)) refuse("path_taken");
		return commit(s, { type: "claim.proposed", actor: role, claim: c.value.id, path: d.path, scope: d.scope, business: businessOf(where.scope), act: "propose", from: null, to: "proposed" }, c.value, at, tx);
	}

	type Move = { role: RoleId | null; claim: MemoryClaimId; act: Act; at: Instant; review_by?: string; by?: MemoryClaimId };
	async function transitionIn(m: Move, tx?: Tx) {
		if (!isAct(m.act)) refuse("invalid_act");
		const reader = m.role === null ? null : await readerOf(m.role, tx?.db);
		const s = await snapshot();
		const found = (await claimIndex(s)).byId.get(m.claim);
		const scope = found && parseClaimPath(found.path)?.scope;
		const author = await authorOf(found?.claim, tx?.db);
		// A role learns nothing of a claim it does not see, not even that it exists: a missing claim and a hidden one are
		// refused alike, before any check that tells the claim's state.
		if (!found || !scope || (reader && !shows(reader, scope, found.claim, author))) return refuse("unknown_claim");
		const { path, claim } = found;
		const rule = ACTS[m.act];
		const by: readonly string[] = rule.by;
		if (reader && by.includes("verifier") && !mayVerify(reader, scope, author)) refuse("not_verifier");
		if (!(rule.from as readonly ClaimStatus[]).includes(claim.status) || !by.includes(reader ? "verifier" : "control") || (m.act === "expire" && isCurrent(claim, m.at))) refuse("wrong_state");
		if (reader?.role === claim.author) refuse("author_verifies");
		const next: ClaimFile = { ...claim, status: rule.to };
		if (m.act === "verify" || m.act === "revalidate") {
			Object.assign(next, { verifier: m.role, verified_at: dayOf(m.at), review_by: m.review_by ?? claim.review_by });
			if (!parseClaim(serialize(next)).ok || !reviewByFits(next, dayOf(m.at))) refuse("review_by_window");
		}
		if (m.act === "reject") next.verifier = m.role;
		if (m.act === "supersede") {
			const newer = m.by ? (await claimIndex(s)).byId.get(m.by) : undefined;
			if (!newer || newer.claim.scope !== claim.scope || newer.claim.supersedes !== claim.id || !isCurrent(newer.claim, m.at)) refuse("not_superseded");
		}
		return commit(s, { type: "claim.transitioned", actor: m.role, claim: claim.id, path, scope: claim.scope, business: businessOf(scope), act: m.act, from: claim.status, to: rule.to }, next, m.at, tx);
	}

	// Appends the event of each write commit that lacks one, in commit order, except a call's: a call's claim that never
	// got its event comes off the branch instead, and one a removal names is passed over. A commit that is neither the
	// layout, a card, a removal nor a well-formed write is skipped, with one brain.commit_malformed alert naming it,
	// however many replays find it. So is a commit whose Event trailer names an event that an earlier commit names, or
	// that was appended for another commit. A commit the general purge may have reached is left as it is. `at` is now.
	async function replayIn(now: Instant): Promise<{ events: string[]; malformed: string[] }> {
		const log: { commit: string; at: Instant; r: ReturnType<typeof writeOf> }[] = [];
		const removed = new Set<string>();
		for (const [i, c] of (await git.log()).entries()) {
			const undone = undoneBy(c.message);
			if (undone) removed.add(undone);
			if ((i === 0 && c.message === LAYOUT_MESSAGE) || isCardCommit(c.message) || undone) continue;
			log.push({ commit: c.id, at: c.at as Instant, r: writeOf(c.message) });
		}
		// The commit each event id belongs to: the one its appended event names, else the first commit that names it.
		const ids = log.flatMap(({ r }) => (r.ok ? [r.value.event] : []));
		const writes: { w: Write; commit: string }[] = [];
		const calls: { w: Write; commit: string }[] = [];
		const bad: { commit: string; errors: string[] }[] = [];
		let have = new Set<string>();
		// The horizon and the events below, read in one snapshot: a purge that commits while the replay runs came either
		// before the snapshot, so the horizon covers every event it deleted, or after it, so the snapshot still holds them.
		const c = await pool.connect();
		try {
			await c.query("begin isolation level repeatable read read only");
			const since = await horizon(c);
			const owner = new Map<string, string | null>((await c.query("select id, payload ->> 'commit' as commit from event where id = any($1)", [ids])).rows.map((e) => [e.id, e.commit]));
			for (const { commit, at, r } of log) {
				// A commit at or before the horizon still owns the event id it names, and nothing else is done for it.
				const old = Date.parse(at) <= since;
				if (!r.ok) {
					if (!old) bad.push({ commit, errors: r.errors });
				} else if (!owner.has(r.value.event)) {
					owner.set(r.value.event, commit);
					if (old) continue;
					if (!r.value.call) writes.push({ w: r.value, commit });
					else if (!removed.has(commit)) calls.push({ w: r.value, commit });
				} else if (owner.get(r.value.event) !== commit && !old) bad.push({ commit, errors: ["Event repeats another commit's"] });
			}
			have = new Set((await c.query("select id from event where id = any($1)", [bad.map((x) => alertId(x.commit))])).rows.map((r) => r.id));
		} finally {
			await c.query("rollback").catch(() => {});
			c.release();
		}
		const alerts = bad.map((x) => [alertId(x.commit), x] as const);
		const events: string[] = [];
		const malformed: string[] = [];
		for (const x of writes) if (await append(x.w, x.commit)) events.push(x.w.event);
		for (const [id, x] of alerts) if (!have.has(id) && (await appendEvent(id, "brain.commit_malformed", null, x, null))) malformed.push(x.commit);
		// A call's claim whose event is missing: its call's transaction is still open, or ended without committing. That
		// transaction holds the chain heads from before the claim's commit until it ends, so once the replay has taken them,
		// an event still missing never comes, and the claim comes off the branch. The replay never appends it.
		if (calls.length) {
			await headsFree();
			const landed = new Set((await pool.query("select id from event where id = any($1)", [calls.map((x) => x.w.event)])).rows.map((r) => r.id));
			for (const x of calls) if (!landed.has(x.w.event)) await remove(x.commit, x.w, now);
		}
		return { events, malformed };
	}

	// The time at or before which a commit's event, or its alert, may have been purged: the audit job deletes the general
	// chain up to a cut (17, two chains), so its oldest event still kept came after every purged one, and a commit dated
	// more than PURGE_MARGIN_MS past that event's time came after them too. Before any purge the chain starts at seq 1,
	// and every commit is past the horizon.
	async function horizon(q: pg.ClientBase): Promise<number> {
		const kept = (await q.query("select seq, at from event where chain = 'general' order by seq limit 1")).rows[0];
		return kept && Number(kept.seq) > 1 ? (kept.at as Date).getTime() + PURGE_MARGIN_MS : -Infinity;
	}

	// Whether an event is missing once every transaction that held the chain heads has ended, as the replay finds it.
	// False when that cannot be read.
	async function missing(event: string): Promise<boolean> {
		try {
			await headsFree();
			return !(await pool.query("select from event where id = $1", [event])).rowCount;
		} catch {
			return false;
		}
	}

	// Waits until every transaction that held the chain heads when it began has ended, a call's among them.
	async function headsFree(): Promise<void> {
		const c = await pool.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
		} finally {
			await c.query("rollback").catch(() => {});
			c.release();
		}
	}

	return {
		// Creates the repository with the layout's README files when it does not exist, then replays.
		open: (at: Instant) =>
			serial(async () => {
				if (!(await git.exists())) await git.init();
				if (!(await git.head())) await git.write(null, Object.fromEntries(LAYOUT.map((d) => [readmePath(d), readme(d, [], LAYOUT.filter((x) => x && parentOf(x) === d).map((x) => under(d, x)), at)])), LAYOUT_MESSAGE, at);
				return replayIn(at);
			}),
		// An agent's propose_claim passes its call's transaction (G-70): the claim lands in it, after the call's
		// agent.tool_called row, or not at all. That transaction holds the chain heads, so the write does not wait its
		// turn behind this publisher's other writes, which wait on those heads at their event, and it reads the database
		// only on the call's connection; the branch's compare-and-swap keeps the writes apart.
		propose: (c: { role: RoleId; draft: Draft; at: Instant }, tx?: Tx) => (tx ? retried(() => proposeIn(c.role, c.draft, c.at, tx)) : serial(() => retried(() => proposeIn(c.role, c.draft, c.at)))),
		// A reviewer's move on a claim: verify, reject, contest, revalidate (with a new review_by), supersede (naming the
		// verified claim that supersedes it) or withdraw. An agent's `decide` passes its call's transaction, as propose does.
		transition: (m: Move & { role: RoleId }, tx?: Tx) => (tx ? retried(() => transitionIn(m, tx)) : serial(() => retried(() => transitionIn(m)))),
		// control's daily job (G-45): each verified claim whose review_by has passed moves to expired, one commit each.
		expire: (at: Instant) =>
			serial(async () => {
				const due = [...(await claimIndex(await snapshot())).byId.values()].filter((x) => x.claim.status === "verified" && !isCurrent(x.claim, at));
				const out = [];
				for (const x of due) {
					// A claim another instance moved first comes back refused, and the next run looks again.
					const r = await retried(() => transitionIn({ role: null, claim: x.claim.id, act: "expire", at }));
					if (r.ok) out.push(r.value);
				}
				return out;
			}),
		// The monthly sweep (09, review windows). A current claim that a current claim of its scope supersedes is
		// contradicted: control moves it to contested, one commit each, and lists the decisions that cite it. A link from a
		// current claim's body to a claim path of the brain that holds no current claim is stale. Whether two claims' texts
		// contradict stays a reviewer's judgment (15, rules that stay judgment), which contests through `transition`.
		sweep: (at: Instant) =>
			serial(async () => {
				const { byId } = await claimIndex(await snapshot());
				const current = [...byId.values()].filter((x) => isCurrent(x.claim, at));
				const contested: { claim: MemoryClaimId; path: string; by: MemoryClaimId; commit: string; cited_by: string[] }[] = [];
				for (const newer of current) {
					const older = newer.claim.supersedes ? byId.get(newer.claim.supersedes) : undefined;
					if (!older || older.claim.scope !== newer.claim.scope || !isCurrent(older.claim, at)) continue;
					// A claim another instance moved first comes back refused, and the next sweep looks again.
					const r = await retried(() => transitionIn({ role: null, claim: older.claim.id, act: "contest", at }));
					if (r.ok) contested.push({ claim: older.claim.id, path: older.path, by: newer.claim.id, commit: r.value.commit, cited_by: await citing(older.claim.id) });
				}
				// Links are read after the contests, so a link to a claim this sweep contested is stale too.
				const now = (await claimIndex(await snapshot())).byPath;
				const stale = [...now.values()]
					.filter((x) => isCurrent(x.claim, at))
					.flatMap((x) =>
						linksOf(x.path, x.claim.body)
							.filter((link) => {
								const target = now.get(link);
								return !target || !isCurrent(target.claim, at);
							})
							.map((link) => ({ claim: x.claim.id, path: x.path, link })),
					);
				return { contested, stale };
			}),
		// Returns the event ids it appended and the malformed commits it raised an alert for. A removal it makes is rendered
		// at `at`, the time it runs.
		replay: (at: Instant) => serial(() => replayIn(at)),
		// A library item's card, which control renders from the item's database rows (build plan PR-13a). The scan runs on
		// the path and the text first. The same text again commits nothing, so control can write every card again.
		card: (c: { path: string; text: string; at: Instant }) =>
			serial(() =>
				retried(async () => {
					if (!CARD.test(c.path)) refuse("invalid_card");
					const found = [["path", c.path], ["card", c.text]].flatMap(([p, t]) => scan(t ?? "").map((rule) => `${p}: ${rule}`));
					if (found.length) refuse("scan", found);
					const s = await snapshot();
					if ((await textAt(s, c.path)) === c.text) return { path: c.path, commit: s.head, changed: false };
					await cfg.beforeWrite?.();
					const id = (await git.write(s.head, { [c.path]: c.text }, cardMessage(c.path), c.at)) ?? (await lost());
					await cfg.worker.sync(id).catch(() => undefined);
					return { path: c.path, commit: id, changed: true };
				}),
			),
		// A card's text at the head, or null.
		cardText: async (path: string): Promise<string | null> => textAt(await snapshot(), path),

		// A directory's README.md, for a caller who may read its scope. It is rendered at read time, so it lists the claims
		// current at `at` even before the daily expire job moves a stale one; the stored copy is for a reader of the repository.
		// A reader learns of a directory only through a claim it sees there or below: one whose only claims are proposals it
		// may not see answers as one never written, and its parent does not list it. The layout's directories always exist.
		browse: (c: { role: RoleId; dir: string; at: Instant }) =>
			run(async () => {
				const scope = scopeOfDir(c.dir) ?? refuse("unknown_dir");
				const reader = await readerOf(c.role);
				if (!mayRead(reader, scope)) refuse("forbidden_scope");
				const seen = [...(await claimIndex(await snapshot())).byPath.values()].filter((x) => x.path.startsWith(`${c.dir}/`) && shows(reader, scope, x.claim));
				if (!seen.length && !LAYOUT.includes(c.dir)) refuse("unknown_dir");
				const inDir = seen.filter((x) => parentOf(x.path) === c.dir).map((x) => ({ file: under(c.dir, x.path), claim: x.claim }));
				const dirs = new Set(seen.filter((x) => parentOf(x.path) !== c.dir).map((x) => under(c.dir, x.path).split("/")[0] ?? ""));
				return readme(c.dir, inDir, [...dirs], c.at);
			}),
		// One claim by its path or its clm_ id, which records cite. Historical mode reads every state; any other mode reads as current and refuses a claim that is
		// not current. A proposed claim shows only to its author and the scope's verifiers. A reader whose grant holds per
		// claim (a GM in roles/worker) learns nothing of a claim it may not read, not even that it exists: a missing claim
		// and a hidden one take the same steps, the head's cached index and the author lookup, and get the same refusal.
		// By its id, a claim the reader may not see answers as one that does not exist, whatever its scope (L154).
		// cited_by comes from decision_citation.
		read: (c: { role: RoleId; path: string; mode: Mode; at: Instant }) =>
			run(async () => {
				const byId = parseId("memory_claim", c.path).ok;
				const reader = await readerOf(c.role);
				const index = await claimIndex(await snapshot());
				const path = byId ? (index.byId.get(c.path as MemoryClaimId)?.path ?? refuse("unknown_claim")) : c.path;
				const where = parseClaimPath(path) ?? refuse("invalid_claim");
				const perClaim = !mayRead(reader, where.scope);
				if (perClaim && !mayReadByAuthor(reader, where.scope)) refuse(byId ? "unknown_claim" : "forbidden_scope");
				const found = index.byPath.get(path);
				const author = await authorOf(found?.claim);
				if (!found || !shows(reader, where.scope, found.claim, author)) return refuse(perClaim && !byId ? "forbidden_scope" : "unknown_claim");
				const { claim } = found;
				if (c.mode !== "historical" && !isCurrent(claim, c.at)) refuse("not_current");
				if (c.mode !== "historical") await retrieved([claim.id], c.at);
				return { path, claim, cited_by: await citing(claim.id) };
			}),
		// A search of the named scopes. Only those the caller may read reach the worker; the rest come back in `refused`. The
		// worker returns a proposed claim only from a scope the caller verifies, or one the caller wrote, so a hidden
		// proposal is never a hit and costs control no file read. `counted: false` keeps a read out of the re-verification
		// sample's counts: a briefing built again for a task that still waits for its run.
		search: (c: { role: RoleId; scopes: readonly string[]; query: string; limit: number; mode: Mode; at: Instant; counted?: boolean }) =>
			run(async () => {
				if (!Number.isInteger(c.limit) || c.limit < 1 || c.limit > MAX_SEARCH_LIMIT) refuse("invalid_limit");
				const reader = await readerOf(c.role);
				const scopes = c.scopes.flatMap((n) => {
					const s = parseScope(n);
					return s !== null && mayRead(reader, s) ? [[n, s] as const] : [];
				});
				const readable = scopes.map(([n]) => n);
				const refused = c.scopes.filter((n) => !readable.includes(n));
				if (!readable.length) return { hits: [], refused };
				const current = c.mode !== "historical";
				const proposed = scopes.filter(([, s]) => mayVerify(reader, s)).map(([n]) => n);
				const answer = await cfg.worker.search({ scopes: readable, query: c.query, limit: c.limit, current_at: current ? c.at : null, proposed, author: reader.role });
				const s = await snapshot();
				const paths = answer.hits.map((h) => h.path).filter((p) => {
					const w = parseClaimPath(p);
					return w !== null && readable.includes(scopeName(w.scope)) && s.files.has(p);
				});
				const files = await parsed(s, paths);
				// The worker's answer is checked here: a hit's passage must be text of the claim read at the head, its score a
				// number, and each claim comes back once.
				const seen = new Set<string>();
				const hits = answer.hits.flatMap((h) => {
					const claim = files.get(h.path);
					const scope = claim && parseScope(claim.scope);
					if (!claim || !scope || seen.has(h.path) || typeof h.passage !== "string" || !claim.body.includes(h.passage) || !Number.isFinite(h.score)) return [];
					if (current && !isCurrent(claim, c.at)) return [];
					if (!shows(reader, scope, claim)) return [];
					seen.add(h.path);
					return [{ claim: claim.id, path: h.path, title: claim.title, description: claim.description, status: claim.status, passage: h.passage, score: h.score }];
				}).slice(0, c.limit);
				if (current && c.counted !== false) await retrieved(hits.map((h) => h.claim), c.at);
				return { hits, refused };
			}),
		// authority's ClaimSource (G-29): the claims with these ids, at the head.
		claims: async (ids: readonly MemoryClaimId[]): Promise<Map<MemoryClaimId, Claim>> => {
			const { byId } = await claimIndex(await snapshot());
			return new Map(ids.flatMap((id) => {
				const x = byId.get(id);
				return x ? [[id, asClaim(x.claim)] as const] : [];
			}));
		},
	};
}
export type Brain = ReturnType<typeof brain>;
