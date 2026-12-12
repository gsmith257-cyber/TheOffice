// The live office's projection (build plan PR-16; docs/spec/12-metrics-and-office.md#the-live-office). Pure: event rows
// in, a view out. The office is a projection of the `event` stream and never writes back (03, event envelope).
// README.md in this folder says which event drives which state and what counts as a handoff.
import { type IdKind, parseId } from "../../core/ids.ts";
import type { ActionRequestId, BusinessId, EventId, HoldId, LegalEntityId, RoleId, TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";

export type Chain = "accounting" | "general";
// The last sequence number folded in each chain. Each chain's seq is gapless and commits in order, because
// append_event() holds the chain head's row lock until commit, so "after this seq" never skips a committed event.
export type Cursor = Record<Chain, number>;

// What the office reads of each event type's payload. Anything else in a payload, such as a model's reasoning or the
// owner's session, stops at parseEvent and never reaches a page.
export const READS = {
	"task.created": [],
	"task.claimed": [],
	"task.waiting": [],
	"task.done": [],
	"task.failed": [],
	"task.cancelled": [],
	"agent_run.started": [],
	"agent_run.finished": [],
	"cycle.started": [],
	"cycle.completed": [],
	"cycle.missed": [],
	"owner.stop": ["hold", "scope"],
	"hold.placed": ["hold", "scope"],
	"owner.resume": ["hold"],
	"hold.released": ["hold"],
	"action.requested": ["action_request", "kind"],
	"approval.requested": ["action_request", "approvers"],
	"approval.decided": ["action_request", "outcome"],
} as const satisfies Record<string, readonly string[]>;
export type OfficeType = keyof typeof READS;
export const OFFICE_TYPES = Object.keys(READS) as OfficeType[];

// A hold's reach over desks. Action-class and connector holds freeze one kind of effect, not the desk.
export type Reach = { scope: "portfolio" | "entity" | "other" } | { scope: "business"; business: BusinessId };

type Envelope = { id: EventId; chain: Chain; seq: number; at: Instant; business: BusinessId | null; role: RoleId | null; task: TaskId | null };
export type OfficeEvent = Envelope &
	(
		| { type: Exclude<OfficeType, "owner.stop" | "hold.placed" | "owner.resume" | "hold.released" | "action.requested" | "approval.requested" | "approval.decided"> }
		| { type: "owner.stop" | "hold.placed"; hold: HoldId; reach: Reach }
		| { type: "owner.resume" | "hold.released"; hold: HoldId }
		| { type: "action.requested"; request: ActionRequestId; kind: string }
		| { type: "approval.requested"; request: ActionRequestId; approvers: string[] }
		| { type: "approval.decided"; request: ActionRequestId; outcome: string }
	);

// An event row as the console reads it: the envelope, the payload, and the task of the request the payload names.
export type EventRow = {
	id: string;
	chain: string;
	seq: number | string;
	type: string;
	at: Date | string;
	entity: string;
	business: string | null;
	actor: string;
	correlation: string | null;
	payload: Record<string, unknown>;
	request_task: string | null;
};

const id = <K extends IdKind>(kind: K, raw: unknown) => {
	const p = parseId(kind, raw);
	return p.ok ? p.value : null;
};
const isType = (t: string): t is OfficeType => Object.hasOwn(READS, t);

function reach(raw: unknown): Reach {
	const s = raw as { scope?: unknown; business?: unknown } | null;
	if (s?.scope === "portfolio" || s?.scope === "entity") return { scope: s.scope };
	const business = s?.scope === "business" ? id("business", s.business) : null;
	return business ? { scope: "business", business } : { scope: "other" };
}

// The boundary: an event row of this entity becomes a typed office event, or null when it belongs to another entity,
// is not an office type, or lacks a field its type needs. Only READS' fields are kept.
export function parseEvent(r: EventRow, entity: LegalEntityId): OfficeEvent | null {
	if (r.entity !== entity || !isType(r.type) || (r.chain !== "general" && r.chain !== "accounting")) return null;
	const p = r.payload ?? {};
	const env: Envelope = {
		id: r.id as EventId,
		chain: r.chain,
		seq: Number(r.seq),
		at: new Date(r.at).toISOString() as Instant,
		business: id("business", r.business),
		role: id("role", r.actor.split("@")[0]),
		task: id("task", r.correlation) ?? id("task", p.task) ?? id("task", r.request_task),
	};
	switch (r.type) {
		case "owner.stop":
		case "hold.placed": {
			const hold = id("hold", p.hold);
			return hold && { ...env, type: r.type, hold, reach: reach(p.scope) };
		}
		case "owner.resume":
		case "hold.released": {
			const hold = id("hold", p.hold);
			return hold && { ...env, type: r.type, hold };
		}
		case "action.requested": {
			const request = id("action_request", p.action_request);
			return request && typeof p.kind === "string" ? { ...env, type: r.type, request, kind: p.kind } : null;
		}
		case "approval.requested": {
			const request = id("action_request", p.action_request);
			const approvers = Array.isArray(p.approvers) ? p.approvers.filter((a): a is string => typeof a === "string") : [];
			return request && { ...env, type: r.type, request, approvers };
		}
		case "approval.decided": {
			const request = id("action_request", p.action_request);
			return request && typeof p.outcome === "string" ? { ...env, type: r.type, request, outcome: p.outcome } : null;
		}
		default:
			return { ...env, type: r.type };
	}
}

// What the office knows of a task besides its events: the attributes fixed when it was created.
export type TaskFacts = { owner: RoleId; type: string; deadline: Instant; parent: TaskId | null };
// `businesses` are the entity's ventures by name; `research` is its research business, which is no venture (03).
export type Facts = { tasks: ReadonlyMap<TaskId, TaskFacts>; roles: ReadonlyMap<RoleId, string>; businesses: ReadonlyMap<BusinessId, string>; research: ReadonlySet<BusinessId> };

// Where an event sits in the office's order: its second, then the general chain before the accounting chain, then its
// seq. Within one chain that is commit order. The two chains record no order between them within one second, so the
// office breaks that tie the same way every time. Whatever the state keeps as "the latest" compares positions, never
// arrival, so the office does not depend on how the two chains' events interleave in a batch or across polls.
type Pos = string;
type Dated<T> = { pos: Pos; at: Instant; value: T };
const posOf = (e: Envelope): Pos => `${e.at} ${e.chain === "general" ? 0 : 1} ${String(e.seq).padStart(15, "0")}`;
const dated = <T>(e: Envelope, value: T): Dated<T> => ({ pos: posOf(e), at: e.at, value });
const later = <T>(a: Dated<T> | null | undefined, b: Dated<T>): Dated<T> => (a && a.pos > b.pos ? a : b);

type Lifecycle = "open" | "claimed" | "waiting";
type Request = { kind: string; approvers: string[]; outcome: string | null };
type Claim = Dated<RoleId> & { event: EventId; chain: Chain; seq: number };
type Tracked = {
	id: TaskId;
	business: BusinessId | null;
	// Null until a lifecycle event: only then does the task show.
	lifecycle: Dated<Lifecycle> | null;
	// The position of the task's terminal event. Nothing after it counts.
	end: Pos | null;
	creator: RoleId | null;
	// Every claim, by position. Consecutive claims by different roles are handoffs.
	claims: Claim[];
	// Runs started and finished, counted apart so that a finish read before its start leaves none in flight.
	runs: { started: number; finished: number };
	last: Dated<{ type: OfficeType; event: EventId }>;
	requests: Map<ActionRequestId, Request>;
};
export type Handoff = { event: EventId; chain: Chain; seq: number; at: Instant; pos: Pos; task: TaskId; business: BusinessId | null; from: RoleId; to: RoleId };
export type State = {
	cursor: Cursor;
	tasks: Map<TaskId, Tracked>;
	ended: Set<TaskId>;
	// The holds in force, and every hold released, so that a release read before its hold still ends it.
	holds: Map<HoldId, Reach>;
	released: Set<HoldId>;
	// Each venture's latest cycle event: true when it was cycle.missed.
	missed: Map<BusinessId, Dated<boolean>>;
	handoffs: Map<EventId, Handoff>;
};

// How many past handoffs the office keeps for its list.
export const HANDOFFS_KEPT = 50;
const LIFECYCLE: Partial<Record<OfficeType, Lifecycle>> = { "task.created": "open", "task.claimed": "claimed", "task.waiting": "waiting" };
const TERMINAL = new Set<OfficeType>(["task.done", "task.failed", "task.cancelled"]);

export const initial = (): State => ({ cursor: { accounting: 0, general: 0 }, tasks: new Map(), ended: new Set(), holds: new Map(), released: new Set(), missed: new Map(), handoffs: new Map() });

// A task's handoffs follow from its claims before its end, so a claim or an end that arrives late re-derives them.
function rederive(s: State, t: Tracked): void {
	for (const h of s.handoffs.values()) if (h.task === t.id) s.handoffs.delete(h.event);
	const claims = t.claims.filter((c) => !t.end || c.pos < t.end);
	for (const [i, c] of claims.entries()) {
		const prev = claims[i - 1];
		if (prev && prev.value !== c.value) s.handoffs.set(c.event, { event: c.event, chain: c.chain, seq: c.seq, at: c.at, pos: c.pos, task: t.id, business: t.business, from: prev.value, to: c.value });
	}
	while (s.handoffs.size > HANDOFFS_KEPT) {
		const oldest = [...s.handoffs.values()].reduce((a, b) => (a.pos < b.pos ? a : b));
		s.handoffs.delete(oldest.event);
	}
}

// Folds one event into the state. A task shows from its first lifecycle event until its terminal one. A handoff is a
// task.claimed by a role other than the task's previous claimant: the only event on main that records the same task
// passing from one role to another.
function apply(s: State, e: OfficeEvent): void {
	// Each chain is folded in seq order, so an event at or before the cursor is folded already.
	if (e.seq <= s.cursor[e.chain]) return;
	s.cursor[e.chain] = e.seq;
	switch (e.type) {
		case "owner.stop":
		case "hold.placed":
			if (!s.released.has(e.hold)) s.holds.set(e.hold, e.reach);
			return;
		case "owner.resume":
		case "hold.released":
			s.released.add(e.hold);
			s.holds.delete(e.hold);
			return;
		case "cycle.missed":
		case "cycle.started":
		case "cycle.completed":
			if (e.business) s.missed.set(e.business, later(s.missed.get(e.business), dated(e, e.type === "cycle.missed")));
			return;
	}
	if (!e.task || s.ended.has(e.task)) return;
	let t = s.tasks.get(e.task);
	if (!t) {
		t = { id: e.task, business: e.business, lifecycle: null, end: null, creator: null, claims: [], runs: { started: 0, finished: 0 }, last: dated(e, { type: e.type, event: e.id }), requests: new Map() };
		s.tasks.set(e.task, t);
	}
	t.last = later(t.last, dated(e, { type: e.type, event: e.id }));
	const lifecycle = LIFECYCLE[e.type];
	if (lifecycle) t.lifecycle = later(t.lifecycle, dated(e, lifecycle));
	if (TERMINAL.has(e.type)) {
		const end = posOf(e);
		if (!t.end || end < t.end) t.end = end;
		rederive(s, t);
	}
	switch (e.type) {
		case "task.created":
			t.creator = e.role;
			break;
		case "task.claimed":
			if (!e.role) break;
			t.claims.push({ ...dated(e, e.role), event: e.id, chain: e.chain, seq: e.seq });
			t.claims.sort((a, b) => (a.pos < b.pos ? -1 : 1));
			rederive(s, t);
			break;
		case "agent_run.started":
			t.runs.started++;
			break;
		case "agent_run.finished":
			t.runs.finished++;
			break;
		// A request's events all name it, so they share its chain and arrive in order.
		case "action.requested":
			t.requests.set(e.request, { kind: e.kind, approvers: [], outcome: null });
			break;
		case "approval.requested": {
			const q = t.requests.get(e.request);
			if (q) q.approvers = e.approvers;
			break;
		}
		case "approval.decided": {
			const q = t.requests.get(e.request);
			if (q) q.outcome = e.outcome;
			break;
		}
	}
}

// Folds a batch: each chain in seq order, so reading an event again changes nothing. A task that ended in the batch
// is then dropped, and a later event that names it is ignored.
export function replay(events: Iterable<OfficeEvent>, s: State = initial()): State {
	for (const e of [...events].sort((a, b) => (a.chain < b.chain ? -1 : a.chain > b.chain ? 1 : a.seq - b.seq))) apply(s, e);
	for (const t of s.tasks.values())
		if (t.end) {
			s.tasks.delete(t.id);
			s.ended.add(t.id);
		}
	return s;
}

// ---- The view ----

export const SHARED_ROOMS = ["research", "executive", "compliance", "finance"] as const;
export type SharedRoom = (typeof SHARED_ROOMS)[number];
export type RoomKey = SharedRoom | BusinessId;
export const SHARED_NAMES: Record<SharedRoom, string> = { research: "Research", executive: "Executive review", compliance: "Compliance", finance: "Finance" };
// Where an entity-wide task's desk sits, by its role (roles/README.md). Any other role sits in executive review.
const SHARED_ROLE: Record<string, SharedRoom> = {
	"research-lead": "research",
	"market-researcher": "research",
	creative: "research",
	"pattern-analyst": "research",
	"quant-analyst": "research",
	"simulation-analyst": "research",
	compliance: "compliance",
	"us-law": "compliance",
	international: "compliance",
	"export-sanctions": "compliance",
	controller: "finance",
	"accounting-clerk": "finance",
	procurement: "finance",
};

// The avatar states of 12, strongest first: a desk shows the strongest state among its tasks.
export const STATES = ["held", "working", "waiting", "offline", "idle"] as const;
export type AvatarState = (typeof STATES)[number];

export type TaskView = {
	id: TaskId;
	type: string;
	room: RoomKey;
	desk: string;
	role: RoleId | null;
	state: AvatarState;
	since: Instant;
	// The event that last changed the task, and for a handoff the role it came from, by name.
	last: { type: OfficeType; from: string | null };
	deadline: Instant | null;
	parent: TaskId | null;
	requests: { id: ActionRequestId; kind: string; approvers: string[]; outcome: string | null }[];
};
export type Desk = { key: string; room: RoomKey; role: RoleId | null; roleName: string; state: AvatarState; tasks: TaskView[] };
export type Room = { key: RoomKey; name: string; shared: boolean; desks: Desk[] };
export type HandoffView = Handoff & { fromDesk: string; toDesk: string; fromName: string; toName: string; room: string; taskType: string };
export type Office = { rooms: Room[]; tasks: TaskView[]; handoffs: HandoffView[]; cursor: Cursor };

// A venture's task sits in its room, the research business's in the shared Research room, and an entity-wide task by its
// role.
const roomOf = (f: Facts, business: BusinessId | null, roleName: string): RoomKey => {
	if (business) return f.research.has(business) ? "research" : business;
	return SHARED_ROLE[roleName.toLowerCase().replaceAll("_", "-")] ?? "executive";
};
// Whether the entity owns a task's or a handoff's business: a task of a business it does not own has no room here.
const owned = (f: Facts, business: BusinessId | null) => !business || f.businesses.has(business) || f.research.has(business);
export const deskKey = (room: RoomKey, role: RoleId | null) => `${room}/${role ?? "unassigned"}`;

function stateOf(t: Tracked & { lifecycle: Dated<Lifecycle> }, s: State): AvatarState {
	for (const r of s.holds.values()) if (r.scope === "portfolio" || r.scope === "entity" || (r.scope === "business" && r.business === t.business)) return "held";
	if (t.lifecycle.value === "claimed" && t.runs.started > t.runs.finished) return "working";
	if (t.lifecycle.value === "waiting") return "waiting";
	if (t.business && s.missed.get(t.business)?.value) return "offline";
	return "idle";
}

export function view(s: State, f: Facts): Office {
	const name = (r: RoleId | null) => (r ? (f.roles.get(r) ?? "unknown role") : "unassigned");
	// A task of a business this entity does not own has no room here, so it is on neither the map nor the table.
	// The latest change first, by position: an event's time is to the second, so time alone ties tasks changed together.
	const shown = [...s.tasks.values()]
		.filter((t): t is Tracked & { lifecycle: Dated<Lifecycle> } => !!t.lifecycle && owned(f, t.business))
		.sort((a, b) => (a.last.pos < b.last.pos ? 1 : -1));
	const tasks: TaskView[] = shown.map((t) => {
		const facts = f.tasks.get(t.id);
		const role = t.claims.at(-1)?.value ?? facts?.owner ?? t.creator;
		const room = roomOf(f, t.business, name(role));
		// When the task's latest event is a claim that was a handoff, the role it came from.
		const i = t.claims.findIndex((c) => c.event === t.last.value.event);
		const [prev, cur] = [t.claims[i - 1], t.claims[i]];
		return {
			id: t.id,
			type: facts?.type ?? "unregistered task",
			room,
			desk: deskKey(room, role),
			role,
			state: stateOf(t, s),
			since: t.last.at,
			last: { type: t.last.value.type, from: prev && cur && prev.value !== cur.value ? name(prev.value) : null },
			deadline: facts?.deadline ?? null,
			parent: facts?.parent ?? null,
			requests: [...t.requests].map(([id, q]) => ({ id, ...q })),
		};
	});

	const desks = new Map<string, Desk>();
	for (const t of tasks) {
		const d = desks.get(t.desk) ?? { key: t.desk, room: t.room, role: t.role, roleName: name(t.role), state: "idle", tasks: [] };
		d.tasks.push(t);
		if (STATES.indexOf(t.state) < STATES.indexOf(d.state)) d.state = t.state;
		desks.set(t.desk, d);
	}
	const byName = (a: Desk, b: Desk) => a.roleName.localeCompare(b.roleName, "en") || a.key.localeCompare(b.key, "en");
	const room = (key: RoomKey, roomName: string, shared: boolean): Room => ({ key, name: roomName, shared, desks: [...desks.values()].filter((d) => d.room === key).sort(byName) });
	const ventures = [...f.businesses].sort(([a, x], [b, y]) => x.localeCompare(y, "en") || a.localeCompare(b, "en"));
	const rooms = [...ventures.map(([b, n]) => room(b, n, false)), ...SHARED_ROOMS.map((r) => room(r, SHARED_NAMES[r], true))];

	const roomName = (k: RoomKey) => rooms.find((r) => r.key === k)?.name ?? "";
	const handoffs = [...s.handoffs.values()]
		.sort((a, b) => (a.pos < b.pos ? -1 : 1))
		.filter((h) => owned(f, h.business))
		.map((h) => {
			const to = roomOf(f, h.business, name(h.to));
			const from = roomOf(f, h.business, name(h.from));
			return { ...h, fromDesk: deskKey(from, h.from), toDesk: deskKey(to, h.to), fromName: name(h.from), toName: name(h.to), room: roomName(to), taskType: f.tasks.get(h.task)?.type ?? "unregistered task" };
		});
	return { rooms, tasks, handoffs, cursor: { ...s.cursor } };
}

// Handoffs whose events come after a cursor: the ones a page that has seen that cursor animates.
export const after = (hs: readonly HandoffView[], c: Cursor) => hs.filter((h) => h.seq > c[h.chain]);

export function parseCursor(raw: string | null): Cursor | null {
	const m = /^g(\d{1,15})\.a(\d{1,15})$/.exec(raw ?? "");
	return m ? { general: Number(m[1]), accounting: Number(m[2]) } : null;
}
export const formatCursor = (c: Cursor) => `g${c.general}.a${c.accounting}`;
