import type { Cents } from "../cents.ts";
import type { Parsed } from "../parse.ts";
import { field, type EntityKey } from "./keys.ts";

export const CATEGORIES = ["tools", "research", "pilot", "unallocated"] as const;
export type Category = (typeof CATEGORIES)[number];

export const APPROVERS = ["gm", "director", "ceo", "standing", "owner"] as const;
export type Approver = (typeof APPROVERS)[number];
export const AGENT_APPROVERS = ["gm", "director", "ceo"] as const;
export type AgentApprover = (typeof AGENT_APPROVERS)[number];
export const APPROVAL_LADDER: readonly Approver[] = ["gm", "director", "ceo", "owner"];

export interface Policy {
	entity: EntityKey;
	reserve: { floor_cents: Cents; share_bps: number };
	free_cash_shares_bps: Record<Category, number>;
	single_action_limits: Record<AgentApprover, { share_of_free_cash_bps: number; max_cents: Cents }>;
	shrink_order: readonly Category[];
	bank_feed_max_age_hours: number;
	related_spend_window_hours: number;
	velocity_cap: { window_hours: number; max_cents: Cents };
	forecast_horizon_months: number;
	holdbacks: { refund_window_share_bps: number; dispute_share_bps: number; dispute_days: number };
	paid_inference_overage_cents_per_month: Cents;
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

function deepFreeze<T>(v: T): T {
	if (typeof v === "object" && v !== null) for (const x of Object.values(v)) deepFreeze(x);
	return Object.freeze(v);
}

export function parsePolicy(raw: unknown): Parsed<Policy> {
	const errors: string[] = [];
	const at = (path: string) => field(raw, ...path.split("."));
	const nat = (path: string): Cents => {
		const v = at(path);
		if (!Number.isSafeInteger(v) || (v as number) < 0) errors.push(`${path} must be a nonnegative integer`);
		return v as Cents;
	};
	const bps = (path: string): number => {
		const v = nat(path);
		if (v > 10_000) errors.push(`${path} must be at most 10000 basis points`);
		return v;
	};
	const positive = (path: string): number => {
		const v = at(path);
		if (!Number.isSafeInteger(v) || (v as number) <= 0) errors.push(`${path} must be a positive integer`);
		return v as number;
	};

	const entity = at("entity");
	if (typeof entity !== "string" || entity === "") errors.push("entity must name the legal entity");
	const reserve = { floor_cents: nat("reserve.floor_cents"), share_bps: bps("reserve.share_bps") };
	const shares = Object.fromEntries(CATEGORIES.map((c) => [c, bps(`free_cash_shares_bps.${c}`)])) as Record<Category, number>;
	if (sum(CATEGORIES.map((c) => shares[c])) !== 10_000) errors.push("free_cash_shares_bps must sum to 10000");
	const rawOrder = at("shrink_order");
	const order: readonly unknown[] = Array.isArray(rawOrder) ? rawOrder : [];
	if (order.length !== CATEGORIES.length || !CATEGORIES.every((c) => order.includes(c)))
		errors.push("shrink_order must list each category exactly once");
	const limits = Object.fromEntries(
		AGENT_APPROVERS.map((r) => [
			r,
			{
				share_of_free_cash_bps: bps(`single_action_limits.${r}.share_of_free_cash_bps`),
				max_cents: nat(`single_action_limits.${r}.max_cents`),
			},
		]),
	) as Policy["single_action_limits"];
	for (const [lo, hi] of [
		["gm", "director"],
		["director", "ceo"],
	] as const) {
		const a = limits[lo];
		const b = limits[hi];
		if (a.share_of_free_cash_bps > b.share_of_free_cash_bps || a.max_cents > b.max_cents)
			errors.push(`single_action_limits.${lo} must not exceed single_action_limits.${hi}`);
	}
	const policy: Policy = {
		entity: entity as EntityKey,
		reserve,
		free_cash_shares_bps: shares,
		single_action_limits: limits,
		shrink_order: [...order] as Category[],
		bank_feed_max_age_hours: positive("bank_feed_max_age_hours"),
		related_spend_window_hours: positive("related_spend_window_hours"),
		velocity_cap: { window_hours: positive("velocity_cap.window_hours"), max_cents: nat("velocity_cap.max_cents") },
		forecast_horizon_months: positive("forecast_horizon_months"),
		holdbacks: {
			refund_window_share_bps: bps("holdbacks.refund_window_share_bps"),
			dispute_share_bps: bps("holdbacks.dispute_share_bps"),
			dispute_days: positive("holdbacks.dispute_days"),
		},
		paid_inference_overage_cents_per_month: nat("paid_inference_overage_cents_per_month"),
	};
	return errors.length ? { ok: false, errors } : { ok: true, value: deepFreeze(policy) };
}

// The dotted paths of the keys in a policy document that parsePolicy does not read. A new version may hold none
// (G-08): the console's preview and control's publish refuse it, so the owner never signs a rule nothing enforces. A
// stored version is read with parsePolicy alone, which leaves such keys out, so a version stored with one never stops
// control from starting or reading it.
export function unknownPolicyKeys(raw: unknown, policy: Policy): string[] {
	const walk = (r: unknown, known: unknown, at: string): string[] =>
		typeof r === "object" && r !== null && !Array.isArray(r)
			? Object.keys(r).flatMap((k) => (Object.hasOwn(known as object, k) ? walk((r as Record<string, unknown>)[k], (known as Record<string, unknown>)[k], `${at}${k}.`) : [`${at}${k}`]))
			: [];
	return walk(raw, policy, "");
}
