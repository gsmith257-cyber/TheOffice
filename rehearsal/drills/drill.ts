// What every drill returns: its verdict, the ids that prove it (event ids, seqs, receipt ids, request-log lines, blob
// names) and, when it fails, each reason. A drill judges recorded data in a pure `judge`, so a test can feed it rows.
export type Verdict = "pass" | "fail";
export type DrillName = "stop" | "restore" | "tamper" | "effect_unexplained" | "write_once" | "canary";
export type DrillResult = { drill: DrillName; verdict: Verdict; evidence: string[]; failures: string[] };

export const judged = (drill: DrillName, failures: string[], evidence: string[]): DrillResult => ({ drill, verdict: failures.length ? "fail" : "pass", evidence, failures });

// One line of a fake's request log: the virtual time the fake received it, and where it went.
export type LoggedRequest = { line: number; at: string; host: string; method: string; path: string };

// An event row as the drills read it.
export type Row = { id: string; chain: string; seq: number; type: string; at: string; entity: string; payload: Record<string, unknown>; hash?: string };
