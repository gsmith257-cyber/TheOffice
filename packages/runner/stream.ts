// What the runner reads from a session's stream besides storing it: the account's usage and limit signals, and the
// run's outcome. It never parses tool calls out of the stream; control and the sandbox hooks record those as they happen
// (docs/spec/17-audit-and-transcripts.md#what-the-trail-records).
//
// Claude Code: a `rate_limit_event` carries `rate_limit_info` { status, resetsAt (epoch seconds), rateLimitType,
// utilization (0 to 1) }, as the Agent SDK's TypeScript types name it; a `system/api_retry` event's `error` is a category
// such as `rate_limit` or `account_on_hold` (headless.md), and an `assistant` event that stands for a failed call names
// the same category in `error`; the `result` event holds `is_error`, `usage` and `total_cost_usd`, the tool's own
// estimate, which includes subagents and may come more than once (agent-sdk/typescript.md and cost-tracking.md, read 23
// December 2026). Codex: `turn.completed` holds `usage`, and `turn.failed` and `error` a message. Which signals each tool really reports on a plan account is
// recorded by the live run in packages/runner/README.md.
import type { Signal, Tool, Trouble } from "./usage.ts";

// `answered` is whether the model said anything, and `cost_usd` what the tool says the session cost.
export type Seen = { signals: Signal[]; result: { ok: boolean; usage: Record<string, number> } | null; answered: boolean; cost_usd: number };
export const nothingSeen = (): Seen => ({ signals: [], result: null, answered: false, cost_usd: 0 });

// The error categories that say the account cannot run a session until its owner acts.
const TROUBLE: Readonly<Record<string, Trouble>> = { billing_error: "no_credit", authentication_failed: "sign_in_refused", oauth_org_not_allowed: "sign_in_refused" };
// Codex's failures are text. These are the OpenAI API's error codes in it.
const CODEX_TROUBLE: readonly [RegExp, Trouble][] = [
	[/insufficient_quota/, "no_credit"],
	[/invalid_api_key/, "sign_in_refused"],
];

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function read(tool: Tool, event: unknown, seen: Seen): void {
	const e = event as Record<string, unknown> | null;
	if (!e || typeof e !== "object") return;
	if (tool === "codex") {
		if (e.type === "turn.completed") seen.result = { ok: true, usage: usageOf(e.usage) };
		if (e.type === "turn.completed" || String(e.type).startsWith("item.")) seen.answered = true;
		if (e.type === "turn.failed" || e.type === "error") {
			seen.result = { ok: false, usage: seen.result?.usage ?? {} };
			const why = CODEX_TROUBLE.find(([code]) => code.test(JSON.stringify(e)))?.[1];
			if (why) seen.signals.push({ kind: "refused", why });
		}
		return;
	}
	if (e.type === "assistant" && e.error === undefined) seen.answered = true;
	const failed = e.type === "assistant" || (e.type === "system" && e.subtype === "api_retry") ? TROUBLE[String(e.error)] : undefined;
	if (failed) seen.signals.push({ kind: "refused", why: failed });
	if (e.type === "rate_limit_event") {
		const info = (e.rate_limit_info ?? {}) as Record<string, unknown>;
		const resets = num(info.resetsAt);
		if (info.status === "rejected" && resets !== null) seen.signals.push({ kind: "limit_reached", resets_at: resets * 1000 });
		const used = num(info.utilization);
		if (info.rateLimitType === "seven_day" && used !== null && resets !== null) seen.signals.push({ kind: "usage", used_bps: Math.round(used * 10_000), week_resets_at: resets * 1000 });
	}
	if (e.type === "system" && e.subtype === "api_retry" && e.error === "account_on_hold") seen.signals.push({ kind: "suspended" });
	if (e.type === "result") {
		seen.result = { ok: e.is_error === false && e.subtype === "success", usage: usageOf(e.usage) };
		seen.cost_usd = Math.max(seen.cost_usd, num(e.total_cost_usd) ?? 0);
	}
}

function usageOf(u: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (u && typeof u === "object") for (const [k, v] of Object.entries(u)) if (Number.isSafeInteger(v)) out[k] = v as number;
	return out;
}
