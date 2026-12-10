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
export type Facts = { tasks: ReadonlyMap<TaskId, TaskFacts>; roles: ReadonlyMap<RoleId, string>; businesses: ReadonlyMap<BusinessId, string> };

type Lifecycle = "open" | "claimed" | "waiting";
type Request = { kind: string; approvers: string[]; outcome: string | null };
type Tracked = {
	id: TaskId;
	business: BusinessId | null;
	lifecycle: Lifecycle;
	creator: RoleId | null;
	claimant: RoleId | null;
	runs: number;
	since: Instant;
	last: { type: OfficeType; from: RoleId | null };
	requests: Map<ActionRequestId, Request>;
};
export type Handoff = { event: EventId; chain: Chain; seq: number; at: Instant; task: TaskId; business: BusinessId | null; from: RoleId; to: RoleId };
export type State = { cursor: Cursor; tasks: Map<TaskId, Tracked>; ended: Set<TaskId>; holds: Map<HoldId, Reach>; missed: Set<BusinessId>; handoffs: Handoff[] };

// How many past handoffs the office keeps for its list.
export const HANDOFFS_KEPT = 50;
const LIFECYCLE: Partial<Record<OfficeType, Lifecycle>> = { "task.created": "open", "task.claimed": "claimed", "task.waiting": "waiting" };
const TERMINAL = new Set<OfficeType>(["task.done", "task.failed", "task.cancelled"]);

export const initial = (): State => ({ cursor: { accounting: 0, general: 0 }, tasks: new Map(), ended: new Set(), holds: new Map(), missed: new Set(), handoffs: [] });

// Folds one event into the state. A task appears with its first task.* event and leaves with its terminal one. A
// handoff is a task.claimed by a role other than the task's previous claimant: the only event on main that records
// the same task passing from one role to another.
export function apply(s: State, e: OfficeEvent): void {
	s.cursor[e.chain] = Math.max(s.cursor[e.chain], e.seq);
	switch (e.type) {
		case "owner.stop":
		case "hold.placed":
			s.holds.set(e.hold, e.reach);
			return;
		case "owner.resume":
		case "hold.released":
			s.holds.delete(e.hold);
			return;
		case "cycle.missed":
			if (e.business) s.missed.add(e.business);
			return;
		case "cycle.started":
		case "cycle.completed":
			if (e.business) s.missed.delete(e.business);
			return;
	}
	if (!e.task || s.ended.has(e.task)) return;
	if (TERMINAL.has(e.type)) {
		s.tasks.delete(e.task);
		s.ended.add(e.task);
		return;
	}
	let t = s.tasks.get(e.task);
	const lifecycle = LIFECYCLE[e.type];
	if (!t) {
		if (!lifecycle) return;
		t = { id: e.task, business: e.business, lifecycle, creator: null, claimant: null, runs: 0, since: e.at, last: { type: e.type, from: null }, requests: new Map() };
		s.tasks.set(e.task, t);
	}
	let from: RoleId | null = null;
	switch (e.type) {
		case "task.created":
			t.creator = e.role;
			break;
		case "task.claimed":
			if (t.claimant && e.role && e.role !== t.claimant) {
				from = t.claimant;
				s.handoffs.push({ event: e.id, chain: e.chain, seq: e.seq, at: e.at, task: t.id, business: t.business, from, to: e.role });
				if (s.handoffs.length > HANDOFFS_KEPT) s.handoffs.shift();
			}
			t.claimant = e.role ?? t.claimant;
			break;
		case "agent_run.started":
			t.runs++;
			break;
		case "agent_run.finished":
			t.runs = Math.max(0, t.runs - 1);
			break;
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
	if (lifecycle) t.lifecycle = lifecycle;
	t.since = e.at;
	t.last = { type: e.type, from };
}

export function replay(events: Iterable<OfficeEvent>, s: State = initial()): State {
	for (const e of events) apply(s, e);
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

const roomOf = (business: BusinessId | null, roleName: string): RoomKey => business ?? SHARED_ROLE[roleName.toLowerCase().replaceAll("_", "-")] ?? "executive";
export const deskKey = (room: RoomKey, role: RoleId | null) => `${room}/${role ?? "unassigned"}`;

function stateOf(t: Tracked, s: State): AvatarState {
	for (const r of s.holds.values()) if (r.scope === "portfolio" || r.scope === "entity" || (r.scope === "business" && r.business === t.business)) return "held";
	if (t.lifecycle === "claimed" && t.runs > 0) return "working";
	if (t.lifecycle === "waiting") return "waiting";
	if (t.business && s.missed.has(t.business)) return "offline";
	return "idle";
}

export function view(s: State, f: Facts): Office {
	const name = (r: RoleId | null) => (r ? (f.roles.get(r) ?? "unknown role") : "unassigned");
	// A task of a business this entity does not own has no room here, so it is on neither the map nor the table.
	const tasks: TaskView[] = [...s.tasks.values()].filter((t) => !t.business || f.businesses.has(t.business)).map((t) => {
		const facts = f.tasks.get(t.id);
		const role = t.claimant ?? facts?.owner ?? t.creator;
		const room = roomOf(t.business, name(role));
		return {
			id: t.id,
			type: facts?.type ?? "unregistered task",
			room,
			desk: deskKey(room, role),
			role,
			state: stateOf(t, s),
			since: t.since,
			last: { type: t.last.type, from: t.last.from && name(t.last.from) },
			deadline: facts?.deadline ?? null,
			parent: facts?.parent ?? null,
			requests: [...t.requests].map(([id, q]) => ({ id, ...q })),
		};
	});
	tasks.sort((a, b) => b.since.localeCompare(a.since) || (a.id < b.id ? -1 : 1));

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
	const handoffs = s.handoffs
		.filter((h) => !h.business || f.businesses.has(h.business))
		.map((h) => {
			const to = roomOf(h.business, name(h.to));
			const from = roomOf(h.business, name(h.from));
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
