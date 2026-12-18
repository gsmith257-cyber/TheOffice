// Each night's report (build plan PR-17, Result: every step with its evidence): rehearsal-out/report.json and report.md.
// Each step and drill keeps its verdict, virtual and wall time, and evidence ids: event chain and seq, receipt and
// capability ids, cycle_run ids, request-log lines and audit verdicts. Every string passes through core's redactor
// first, with the store profile, so the report holds no secret, card or personal datum even when evidence quotes one.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../packages/core/redact/redact.ts";
import type { DrillResult, Verdict } from "./drills/drill.ts";

// A step is `seeded` when it created state no production path creates yet: never a pass, so it fails the night.
export type Step = { name: string; verdict: Verdict | "seeded"; virtual_at: string; wall_ms: number; evidence: string[]; failures: string[] };
export type Night = { commit: string; started_at: string; steps: Step[]; drills: DrillResult[]; wall_ms: number };
export type Report = Night & { verdict: Verdict };

// A night passes only when it ran at least one step and every step and drill passed.
export const verdictOf = (n: Night): Verdict => (n.steps.length && [...n.steps, ...n.drills].every((x) => x.verdict === "pass") ? "pass" : "fail");

function scrub<T>(v: T): T {
	if (typeof v === "string") return redact(v, "store") as T;
	if (Array.isArray(v)) return v.map(scrub) as T;
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)])) as T;
	return v;
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function markdown(r: Report): string {
	const lines = [
		`# Nightly rehearsal: ${r.verdict === "pass" ? "passed" : "FAILED"}`,
		"",
		`Commit \`${r.commit}\`, started at virtual ${r.started_at}, ${seconds(r.wall_ms)} of wall time.`,
		"",
		"| Step | Verdict | Virtual time | Wall | Evidence |",
		"|---|---|---|---|---|",
		...r.steps.map((s) => `| ${cell(s.name)} | ${s.verdict} | ${s.virtual_at} | ${seconds(s.wall_ms)} | ${cell([...s.failures, ...s.evidence].join("; "))} |`),
		"",
		"| Drill | Verdict | Evidence |",
		"|---|---|---|",
		...r.drills.map((d) => `| ${d.drill} | ${d.verdict} | ${cell([...d.failures, ...d.evidence.slice(0, 12)].join("; "))}${d.evidence.length > 12 ? ` (and ${d.evidence.length - 12} more in report.json)` : ""} |`),
	];
	return `${lines.join("\n")}\n`;
}

export function writeReport(dir: string, night: Night): Report {
	const report = scrub({ ...night, verdict: verdictOf(night) });
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "report.json"), `${JSON.stringify(report, null, 1)}\n`);
	writeFileSync(join(dir, "report.md"), markdown(report));
	return report;
}
