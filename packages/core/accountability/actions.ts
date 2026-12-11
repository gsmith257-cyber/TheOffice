// What the accountable role must do, and what a watchdog pass does with open follow-ups
// (docs/spec/14-operating-loop.md#what-the-accountable-role-must-do, gates G-62 and G-63). Pure: control loads the
// follow-ups and their items, records each action, and writes each pass's step.
import type { Parsed } from "../parse.ts";
import { above, addHours, escalate, type Finding, type FollowUp, open, type Org, type Policy, type Priority, SOURCES, type Source } from "./followups.ts";

// The typed actions. A follow-up closes only when its condition clears, and only a typed action holds off its
// escalation meanwhile: anything else, such as a comment, is refused and records nothing.
export const ACTIONS = ["assign", "hire", "unblock", "replan", "extend", "recovery_plan", "accept", "escalate"] as const;
export type ActionName = (typeof ACTIONS)[number];
export type Step = { what: string; owner: string; by: string };
export type Action =
	| { action: "assign"; worker: string }
	| { action: "hire"; request: string }
	| { action: "unblock"; input: string; note: string }
	| { action: "replan"; tasks: readonly string[]; cancel: string | null }
	| { action: "extend"; deadline: string }
	| { action: "recovery_plan"; cause: string; steps: readonly Step[]; forecast: string }
	| { action: "accept"; plan: number }
	| { action: "escalate"; reason: string };

// The records each action acts on. assign and extend move a task's owner or deadline; a recovery plan is for a key result.
const APPLIES: Readonly<Record<ActionName, readonly Source[] | null>> = { assign: ["task"], extend: ["task"], recovery_plan: ["key_result"], accept: ["key_result"], hire: null, unblock: null, replan: null, escalate: null };

export type ActionRefusal = "not_an_action" | "bad_action" | "wrong_item" | "not_accountable" | "not_role_above" | "second_extension" | "not_later" | "too_long" | "no_plan" | "at_owner";

const text = (v: unknown, max = 2000): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max;
const instant = (v: unknown): string | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);

// The boundary: an agent's or the console's action, parsed into one typed action or refused.
export function parseAction(raw: unknown): Parsed<Action> & { reason?: "not_an_action" | "bad_action" } {
	const bad = (reason: "not_an_action" | "bad_action", error: string) => ({ ok: false as const, reason, errors: [error] });
	const r = (typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	if (!ACTIONS.includes(r.action as ActionName)) return bad("not_an_action", `a follow-up takes one of ${ACTIONS.join(", ")}; a comment closes nothing`);
	const done = (value: Action): Parsed<Action> => ({ ok: true, value });
	switch (r.action as ActionName) {
		case "assign":
			return text(r.worker, 64) ? done({ action: "assign", worker: r.worker }) : bad("bad_action", "assign names the worker");
		case "hire":
			return text(r.request, 64) ? done({ action: "hire", request: r.request }) : bad("bad_action", "hire names the staffing request it filed");
		case "unblock":
			return text(r.input, 64) && text(r.note) ? done({ action: "unblock", input: r.input, note: r.note }) : bad("bad_action", "unblock names the input or decision it attaches, with a note");
		case "replan": {
			const tasks = Array.isArray(r.tasks) ? r.tasks : [];
			const cancel = r.cancel === undefined || r.cancel === null ? null : r.cancel;
			if (!tasks.every((t) => text(t, 64)) || (cancel !== null && !text(cancel)) || (!tasks.length && cancel === null)) return bad("bad_action", "replan names the new tasks, or cancels with a reason");
			return done({ action: "replan", tasks: tasks as string[], cancel: cancel as string | null });
		}
		case "extend": {
			const deadline = instant(r.deadline);
			return deadline ? done({ action: "extend", deadline }) : bad("bad_action", "extend names the new deadline");
		}
		case "recovery_plan": {
			const steps = Array.isArray(r.steps) ? r.steps.map((s) => (typeof s === "object" && s !== null ? (s as Record<string, unknown>) : {})) : [];
			const forecast = instant(r.forecast);
			const parsed = steps.map((s) => ({ what: s.what, owner: s.owner, by: instant(s.by) }));
			if (!text(r.cause) || !forecast || !parsed.length || !parsed.every((s) => text(s.what) && text(s.owner, 64) && s.by))
				return bad("bad_action", "a recovery plan has the cause, the actions with owners and dates, and a new forecast");
			return done({ action: "recovery_plan", cause: r.cause, steps: parsed as Step[], forecast });
		}
		case "accept":
			return Number.isSafeInteger(r.plan) && (r.plan as number) > 0 ? done({ action: "accept", plan: r.plan as number }) : bad("bad_action", "accept names the recovery plan's action number");
		case "escalate":
			return text(r.reason) ? done({ action: "escalate", reason: r.reason }) : bad("bad_action", "escalate gives the reason the role cannot fix it");
	}
}

// An open follow-up as control loads it. actedUntil: when the latest counted action stops holding off escalation.
// actedAtLevel: its current holder recorded a counted action by its due time; a later one holds off the climb, but the
// climb is still a lapse. answered: a counted action is recorded on it at any level, so a pass may close it. held: a
// hire waits for its worker's first claim.
export type Held = FollowUp & { priority: Priority; source: Source; actedUntil: string | null; actedAtLevel: boolean; answered: boolean; held: boolean };

// The model's view of a held follow-up: acted while its latest action's own deadline has not passed.
export const view = (fu: Held, now: string): FollowUp => ({ ...fu, acted: fu.actedUntil !== null && now <= fu.actedUntil });

// Moves a follow-up to the role above now, with a fresh due time: the escalate action, which counts as acting.
const handUp = (fu: Held, org: Org, p: Policy, now: string): FollowUp => ({ ...view(fu, now), accountable: above(fu.accountable, org), level: fu.level + 1, openedAt: now, dueAt: addHours(now, p.followup_due_hours[fu.priority]), acted: false });

// What control knows of the item when an action names it. deadline: a task's deadline or a key result's;
// original: a task's deadline before any extension. extensions: extend actions recorded on the item so far.
// plan: the recovery plan an accept names, as recorded on this follow-up.
export type ActionContext = { by: string; org: Org; p: Policy; now: string; item: { created: string; deadline: string; original: string } | null; extensions: number; plan: { accepted: boolean } | null };
export type Verdict = { ok: true; until: string | null; acts: boolean; handUp: FollowUp | null } | { ok: false; reason: ActionRefusal; message: string };

const no = (reason: ActionRefusal, message: string): Verdict => ({ ok: false, reason, message });

// G-62: whether the role may record the action on the follow-up, and until when it holds off escalation. The holder
// acts, and so may the role above it, except that only the holder escalates: the role above acts on the work itself.
// A second extension and accepting a recovery plan are the role above's alone.
export function checkAction(fu: Held, a: Action, x: ActionContext): Verdict {
	const only = APPLIES[a.action];
	if (only && !only.includes(fu.source)) return no("wrong_item", `${a.action} acts on a ${only.join(" or ")}, and this follow-up is about a ${fu.source}`);
	const roleAbove = above(fu.accountable, x.org);
	if (x.by !== fu.accountable && x.by !== roleAbove) return no("not_accountable", "only the follow-up's holder and the role above act on it");
	if (a.action === "escalate" && x.by !== fu.accountable) return no("not_accountable", "only the follow-up's holder escalates it; the role above acts on the work");
	if (a.action === "accept" && x.by !== roleAbove) return no("not_role_above", "only the role above accepts a recovery plan");
	if (a.action === "extend" && x.extensions > 0 && x.by !== roleAbove) return no("second_extension", "the deadline moved once already; a second extension needs the role above");
	const due = addHours(x.now, x.p.followup_due_hours[fu.priority]);
	switch (a.action) {
		case "extend": {
			const item = x.item!;
			if (a.deadline <= item.deadline) return no("not_later", "an extension moves the deadline later");
			if (Date.parse(a.deadline) - Date.parse(item.deadline) > Date.parse(item.original) - Date.parse(item.created)) return no("too_long", "an extension is no longer than the work's original length");
			return { ok: true, until: a.deadline, acts: true, handUp: null };
		}
		case "recovery_plan":
			return { ok: true, until: null, acts: false, handUp: null };
		case "accept":
			if (!x.plan || x.plan.accepted) return no("no_plan", "accept names a recovery plan of this follow-up that is not accepted yet");
			return { ok: true, until: x.item!.deadline, acts: true, handUp: null };
		case "escalate":
			if (fu.accountable === x.org.owner) return no("at_owner", "the owner has no role above");
			return { ok: true, until: null, acts: true, handUp: handUp(fu, x.org, x.p, x.now) };
		default:
			return { ok: true, until: due, acts: true, handUp: null };
	}
}

// One watchdog pass over the follow-ups. `history`: each follow-up opened in the repeat window before this pass, closed
// or not. `lapses`: each manager's lapsed follow-ups so far in the pass's month.
export type PassInput = { findings: readonly Finding[]; open: readonly Held[]; history: readonly { item: string; openedAt: string }[]; lapses: ReadonlyMap<string, number> };
export type Opened = FollowUp & { priority: Priority; source: Source };
// lapsed: the holder let it pass its due time with no action at its level, which counts against it (G-63).
export type Escalation = { from: Held; to: FollowUp; lapsed: boolean };
export type Review = { manager: string; reviewer: string; lapses: number };
export type PassStep = { close: Held[]; open: Opened[]; escalate: Escalation[]; review: Review[] };

export function step(x: PassInput, org: Org, p: Policy & { manager_review_lapses_per_month: number }, now: string, id: () => string): PassStep {
	const found = new Set(x.findings.map((f) => `${f.kind}/${f.item}`));
	// A follow-up closes only through a typed action: once one is recorded, the first pass that finds its condition clear
	// closes it, unless a hire still waits for its worker's claim. With none, it stays open and climbs at its due time.
	const close = x.open.filter((fu) => fu.answered && !fu.held && !found.has(`${fu.kind}/${fu.item}`));
	const stays = x.open.filter((fu) => !close.includes(fu));
	const taken = new Set(stays.map((fu) => fu.item));
	const opened: Opened[] = [];
	for (const f of x.findings) {
		if (taken.has(f.item)) continue;
		taken.add(f.item);
		opened.push({ ...open(f, x.history, org, p, now, id()), priority: f.priority, source: SOURCES[f.kind] });
	}
	const escalations: Escalation[] = [];
	for (const fu of stays) {
		const to = escalate(view(fu, now), org, p, now, fu.priority);
		if (to && to !== "owner_exception") escalations.push({ from: fu, to, lapsed: !fu.actedAtLevel });
	}
	return { close, open: opened, escalate: escalations, review: reviews(x.lapses, escalations.filter((e) => e.lapsed).map((e) => e.from.accountable), org, p) };
}

// G-63: the lapse that takes a manager past the month's limit opens one review by the role above. `lapses`: each
// manager's lapses in the month before these; `lapsed`: the manager of each new lapse, a pass's or a late escalate's.
export function reviews(lapses: ReadonlyMap<string, number>, lapsed: readonly string[], org: Org, p: { manager_review_lapses_per_month: number }): Review[] {
	const count = new Map(lapses);
	const review: Review[] = [];
	for (const manager of lapsed) {
		const before = count.get(manager) ?? 0;
		count.set(manager, before + 1);
		if (before <= p.manager_review_lapses_per_month && before + 1 > p.manager_review_lapses_per_month) review.push({ manager, reviewer: above(manager, org), lapses: before + 1 });
	}
	return review;
}
