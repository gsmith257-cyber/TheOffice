// What the runner reads from a session's stream besides storing it: the account's usage and limit signals, and the
// run's outcome. It never parses tool calls out of the stream; control and the sandbox hooks record those as they happen
// (docs/spec/17-audit-and-transcripts.md#what-the-trail-records).
//
// Claude Code: a `rate_limit_event` carries `rate_limit_info` { status, resetsAt (epoch seconds), rateLimitType,
// utilization (0 to 1) }, as the Agent SDK's TypeScript types name it; a `system/api_retry` event's `error` is a category
// such as `rate_limit` or `account_on_hold` (headless.md, read 7 December 2026); the `result` event holds `is_error` and
// `usage`. Codex: `turn.completed` holds `usage`. Which signals each tool really reports on a plan account is PR-12's
// Live item, in the Live runbook of packages/runner/README.md; this parser follows what that run records.
import type { Signal, Tool } from "./usage.ts";

export type Seen = { signals: Signal[]; result: { ok: boolean; usage: Record<string, number> } | null };

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function read(tool: Tool, event: unknown, seen: Seen): void {
	const e = event as Record<string, unknown> | null;
	if (!e || typeof e !== "object") return;
	if (tool === "codex") {
		if (e.type === "turn.completed") seen.result = { ok: true, usage: usageOf(e.usage) };
		if (e.type === "turn.failed" || e.type === "error") seen.result = { ok: false, usage: seen.result?.usage ?? {} };
		return;
	}
	if (e.type === "rate_limit_event") {
		const info = (e.rate_limit_info ?? {}) as Record<string, unknown>;
		const resets = num(info.resetsAt);
		if (info.status === "rejected" && resets !== null) seen.signals.push({ kind: "limit_reached", resets_at: resets * 1000 });
		const used = num(info.utilization);
		if (info.rateLimitType === "seven_day" && used !== null && resets !== null) seen.signals.push({ kind: "usage", used_bps: Math.round(used * 10_000), week_resets_at: resets * 1000 });
	}
	if (e.type === "system" && e.subtype === "api_retry" && e.error === "account_on_hold") seen.signals.push({ kind: "suspended" });
	if (e.type === "result") seen.result = { ok: e.is_error === false && e.subtype === "success", usage: usageOf(e.usage) };
}

function usageOf(u: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (u && typeof u === "object") for (const [k, v] of Object.entries(u)) if (Number.isSafeInteger(v)) out[k] = v as number;
	return out;
}
