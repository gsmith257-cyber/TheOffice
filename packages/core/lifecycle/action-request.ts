import type { Lifecycle } from "./lifecycle.ts";

const STATES = {
	pending_approval: { terminal: false },
	approved: { terminal: false },
	ready: { terminal: false },
	executing: { terminal: false },
	ambiguous: { terminal: false },
	rejected: { terminal: true },
	returned: { terminal: true },
	expired: { terminal: true },
	succeeded: { terminal: true },
	failed: { terminal: true },
} as const;

export const ACTION_REQUEST_EVENTS = [
	"submitted",
	"approval_not_needed",
	"approval_signed",
	"approval_rejected",
	"approval_returned",
	"decision_deadline_passed",
	"reserved",
	"approval_expired",
	"reservation_rejected",
	"capability_claimed",
	"capability_expired",
	"window_passed",
	"owner_did",
	"owner_did_not",
	"effect_confirmed",
	"no_effect_confirmed",
	"result_unknown",
	"effect_found",
	"no_effect_found",
] as const;

export type ActionRequestState = keyof typeof STATES;
export type ActionRequestEvent = (typeof ACTION_REQUEST_EVENTS)[number];

export const actionRequestLifecycle: Lifecycle<ActionRequestState, ActionRequestEvent> = {
	name: "action_request",
	states: STATES,
	events: ACTION_REQUEST_EVENTS,
	rows: [
		{ from: "none", event: "submitted", to: "pending_approval", actor: "control", guard: "control computes the digest and routes the approver" },
		{ from: "none", event: "approval_not_needed", to: "approved", actor: "control", guard: "no spend and an allowlisted action class under the policy" },
		{ from: "pending_approval", event: "approval_signed", to: "approved", actor: "approver", guard: "the approval signs this digest" },
		{ from: "pending_approval", event: "approval_rejected", to: "rejected", actor: "approver", guard: "the approver rejects this digest" },
		{ from: "pending_approval", event: "approval_returned", to: "returned", actor: "approver", guard: "the return lists the missing fields" },
		{ from: "pending_approval", event: "decision_deadline_passed", to: "expired", actor: "control", guard: "the decision deadline has passed" },
		{ from: "approved", event: "reserved", to: "ready", actor: "treasury", guard: "treasury reserves the money, or the action has no spend" },
		{ from: "approved", event: "approval_expired", to: "expired", actor: "control", guard: "the approval expires before the reservation" },
		{ from: "approved", event: "reservation_rejected", to: "rejected", actor: "treasury", guard: "treasury rejects the reservation" },
		{ from: "ready", event: "capability_claimed", to: "executing", actor: "executor", guard: "control issued a capability and the executor claims it" },
		{ from: "ready", event: "capability_expired", to: "expired", actor: "control", guard: "the capability expires unclaimed, and the reservation is released" },
		{ from: "ready", event: "window_passed", to: "expired", actor: "control", guard: "a billing.resume's window or approval passes before it runs, and control opens a fresh one, or one the owner carries out by hand gets no answer in time, and its reservation is released" },
		{ from: "ready", event: "owner_did", to: "succeeded", actor: "owner", guard: "the owner carried it out by hand" },
		{ from: "ready", event: "owner_did_not", to: "failed", actor: "owner", guard: "the owner did not carry it out and says why, and its reservation is released" },
		{ from: "executing", event: "effect_confirmed", to: "succeeded", actor: "executor", guard: "the provider confirms the effect" },
		{ from: "executing", event: "no_effect_confirmed", to: "failed", actor: "executor", guard: "the provider confirms no effect, and the reservation is released" },
		{ from: "executing", event: "result_unknown", to: "ambiguous", actor: "executor", guard: "a timeout, a crash or a lost response" },
		{ from: "ambiguous", event: "effect_found", to: "succeeded", actor: "executor", guard: "a lookup by idempotency key or a reconciliation finds the effect" },
		{ from: "ambiguous", event: "no_effect_found", to: "failed", actor: "executor", guard: "a lookup finds no effect, and the request can no longer land" },
	],
};
