// Playbooks and their tests (docs/spec/11-legal-compliance.md). A launch playbook runs one gate check on a venture;
// its tests are patches to a passing venture that must fail with exactly the reasons they name. A case playbook
// decides a case that policy opened for a named trigger. lint() refuses a playbook set whose tests leave a reason of
// its check untested, cite an unknown source, or whose passing ventures fail.
import { CHECK_IDS, CHECKS, type CheckId, type Params } from "./checks.ts";
import { type Library, loadLibrary, readPlaybookFile } from "./library.ts";
import type { Venture } from "./venture.ts";

export type Specialty = "us_law" | "export_sanctions" | "international" | "compliance_operations";
export type PlaybookTest = { name: string; base: string; patch: unknown; fails: readonly string[] };
export type LaunchPlaybook = {
	id: string;
	version: number;
	check: CheckId;
	specialty: Specialty;
	cites: readonly string[];
	basis: string | null;
	professional: "counsel" | "accountant" | null;
	params: Params;
	tests: readonly PlaybookTest[];
};
// A case playbook decides every open case whose case.opened names its trigger.
export type CasePlaybook = { id: string; version: number; trigger: string; outcome: "allow" | "allow_with_conditions" | "block"; remedy: string; review_days: number; specialty: Specialty; cites: readonly string[]; basis: string | null };

export type Playbooks = { launch: readonly LaunchPlaybook[]; cases: readonly CasePlaybook[]; bases: Readonly<Record<string, Venture>> };

// The reviewed playbooks in force: those in playbooks/, which land only through a reviewed pull request.
export const IN_FORCE: Playbooks = loadPlaybooks();

// The reason of a launch case (gate.ts), which the launch playbooks decide.
export const LAUNCH = "launch";
// How a decision names the playbook it applied.
export const ref = (p: { id: string; version: number }): string => `${p.id}@${p.version}`;

// The outcome a gate run's record gives the launch case of `digest`: allow when no check failed, block otherwise, or
// null when the record is not a gate run's record of that digest.
export function gateOutcome(record: unknown, digest: unknown): "allow" | "block" | null {
	const r = record as { offer_digest?: unknown; failures?: unknown } | null | undefined;
	if (typeof digest !== "string" || r?.offer_digest !== digest || !Array.isArray(r.failures)) return null;
	return r.failures.length === 0 ? "allow" : "block";
}

// Whether reviewed playbooks, at their versions in playbooks/, decide an open case as `d` does. The decision names at
// least one. The case playbook whose trigger is the case's reason decides with the outcome it states. Launch playbooks
// decide a launch case only through a gate run's record of the case's offer digest, with the outcome it gives.
export function decides(pbs: Playbooks, facts: { reason: string; offer_digest?: unknown }, d: { outcome: string; playbooks?: unknown; launch?: unknown }): boolean {
	const refs: unknown[] = Array.isArray(d.playbooks) ? d.playbooks : [];
	if (facts.reason === LAUNCH) {
		const reviewed = new Set(pbs.launch.map(ref));
		return refs.length > 0 && refs.every((r) => reviewed.has(r as string)) && gateOutcome(d.launch, facts.offer_digest) === d.outcome;
	}
	const reviewed = new Set(pbs.cases.filter((p) => p.trigger === facts.reason && p.outcome === d.outcome).map(ref));
	return refs.length > 0 && refs.every((r) => reviewed.has(r as string));
}

export function loadPlaybooks(): Playbooks {
	const { note: _, ...bases } = JSON.parse(readPlaybookFile("fixtures.json")) as Record<string, Venture> & { note: string };
	return {
		launch: (JSON.parse(readPlaybookFile("launch.json")) as { playbooks: LaunchPlaybook[] }).playbooks,
		cases: (JSON.parse(readPlaybookFile("cases.json")) as { playbooks: CasePlaybook[] }).playbooks,
		bases,
	};
}

// RFC 7386: an object merges key by key, null deletes, anything else replaces.
export function mergePatch(target: unknown, patch: unknown): unknown {
	if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return patch;
	const out: Record<string, unknown> = typeof target === "object" && target !== null && !Array.isArray(target) ? { ...(target as Record<string, unknown>) } : {};
	for (const [k, v] of Object.entries(patch)) {
		if (v === null) delete out[k];
		else out[k] = mergePatch(out[k], v);
	}
	return out;
}

const sorted = (xs: readonly string[]) => [...new Set(xs)].sort();

// The reasons a check fails on a venture, or none when it does not apply to the venture's offer.
export function runCheck(id: CheckId, v: Venture, lib: Library, params: Params): string[] {
	const c = CHECKS[id];
	return c.applies(v.offer) ? sorted(c.run(v, lib, params)) : [];
}

export type Failure = { check: CheckId; playbook: string; reason: string };
export type Applied = { check: CheckId; playbook: string; version: number };

// Every check that applies to the venture's offer, under its playbook, and each reason one fails.
export function evaluate(v: Venture, lib: Library, pbs: Playbooks): { applied: Applied[]; failures: Failure[] } {
	const applied: Applied[] = [];
	const failures: Failure[] = [];
	for (const pb of pbs.launch) {
		if (!CHECKS[pb.check].applies(v.offer)) continue;
		applied.push({ check: pb.check, playbook: pb.id, version: pb.version });
		for (const reason of sorted(CHECKS[pb.check].run(v, lib, pb.params))) failures.push({ check: pb.check, playbook: pb.id, reason });
	}
	return { applied, failures };
}

export function lint(pbs: Playbooks = loadPlaybooks(), lib: Library = loadLibrary()): string[] {
	const out: string[] = [];
	for (const id of CHECK_IDS) if (pbs.launch.filter((p) => p.check === id).length !== 1) out.push(`check ${id} needs exactly one launch playbook`);
	for (const pb of [...pbs.launch, ...pbs.cases]) for (const s of pb.cites) if (!lib.sources.has(s)) out.push(`${pb.id} cites unknown source ${s}`);
	for (const t of lib.templates.values()) if (!(t.check in CHECKS)) out.push(`template ${t.id} names unknown check ${t.check}`);
	for (const [name, v] of Object.entries(pbs.bases)) for (const f of evaluate(v, lib, pbs).failures) out.push(`base ${name} fails ${f.check}: ${f.reason}`);
	for (const pb of pbs.launch) {
		if (!(pb.check in CHECKS)) continue;
		const tested = new Set<string>();
		for (const t of pb.tests) {
			const base = pbs.bases[t.base];
			if (!base) {
				out.push(`${pb.id} "${t.name}": unknown base ${t.base}`);
				continue;
			}
			const got = runCheck(pb.check, mergePatch(base, t.patch) as Venture, lib, pb.params);
			if (got.join() !== sorted(t.fails).join()) out.push(`${pb.id} "${t.name}": expected [${sorted(t.fails)}], got [${got}]`);
			for (const r of t.fails) tested.add(r);
		}
		for (const r of CHECKS[pb.check].reasons) if (!tested.has(r)) out.push(`${pb.id}: no test fails with ${r}`);
		for (const r of tested) if (!CHECKS[pb.check].reasons.includes(r)) out.push(`${pb.id}: ${r} is not a reason of ${pb.check}`);
	}
	return out;
}
