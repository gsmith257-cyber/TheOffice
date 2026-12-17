// Reference model for the company library in docs/spec/19-company-library.md:
// item checks, the reuse-before-create rule, and update tasks when an item changes.
import { allowedLicense } from "../../packages/core/provisioning/license.ts";

export const KINDS = ["legal", "brand", "design", "code", "infra", "vendor", "support"] as const;
export type Kind = (typeof KINDS)[number];
export type Status = "draft" | "approved" | "deprecated" | "withdrawn";

export type Item = {
	id: string; // lib_ id, shared by every version of the item
	version: string; // semver
	kind: Kind;
	status: Status;
	owner_role: string;
	author: string;
	reviewer?: string;
	counsel_confirmed?: boolean; // legal items only
	license: string; // "company-owned", an SPDX id, or a third-party license name
	terms_case?: string; // a decided compliance case, required for a license outside the open-source list
	files: { path: string; sha256: string }[];
};

export type Instance = { business: string; item: string; version: string };

export type SearchRecord = {
	query: string;
	considered: string[]; // item ids looked at
	decision: { kind: "reuse" | "adapt"; item: string; version: string } | { kind: "new"; reason: string };
};

export type Update = { business: string; item: string; from: string; to: string | null; due_days: number; blocks_checkout: boolean };
export type Problem = { code: string; detail?: string };
export type LibraryPolicy = { legal_update_days: number; update_days: number };

// Semver 2.0.0's numbers: no leading zero, and at most nine digits, which the database's integer comparison holds.
const SEMVER = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
export function compareVersions(a: string, b: string): number {
	const x = a.match(SEMVER)!.slice(1).map(Number);
	const y = b.match(SEMVER)!.slice(1).map(Number);
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
	return 0;
}

export function checkItem(item: Item, allowedLicenses: string[]): Problem[] {
	const out: Problem[] = [];
	if (!(KINDS as readonly string[]).includes(item.kind)) out.push({ code: "unknown_kind" });
	if (!SEMVER.test(item.version)) out.push({ code: "bad_version" });
	if (!item.owner_role) out.push({ code: "no_owner_role" });
	if (item.status !== "draft") {
		if (!item.reviewer) out.push({ code: "unreviewed" });
		else if (item.reviewer === item.author) out.push({ code: "self_approved" });
	}
	if (item.kind === "legal" && item.status === "approved" && !item.counsel_confirmed) out.push({ code: "legal_unconfirmed" });
	// A license is an SPDX expression, read by the one rule venture CI reads it with (spec 18, Policy).
	if (item.license !== "company-owned" && !allowedLicense(item.license, allowedLicenses) && !item.terms_case) out.push({ code: "license_not_allowed" });
	for (const f of item.files) if (!/^[0-9a-f]{64}$/.test(f.sha256)) out.push({ code: "file_unpinned", detail: f.path });
	// A file's path is relative, with no empty, "." or ".." segment, and no backslash, "%" or NUL.
	for (const f of item.files) if (/[\\%\0]/.test(f.path) || f.path.split("/").some((s) => s === "" || s === "." || s === "..")) out.push({ code: "file_path", detail: f.path });
	return out;
}

const find = (items: Item[], id: string, version: string) => items.find((i) => i.id === id && i.version === version);

// A result of a task type whose output the library holds is accepted only with a
// search record whose decision points at a usable item, or says why nothing fit.
export function acceptResult(reusableKind: boolean, record: SearchRecord | undefined, items: Item[]): Problem[] {
	if (!reusableKind) return [];
	// A query with no letter or decimal digit, Unicode's L and Nd, searched for nothing.
	if (!record || !/[\p{L}\p{Nd}]/u.test(record.query)) return [{ code: "missing_search" }];
	const d = record.decision;
	if (d.kind === "new") return d.reason.trim() ? [] : [{ code: "new_without_reason" }];
	const item = find(items, d.item, d.version);
	if (!item) return [{ code: "unknown_item" }];
	if (!record.considered.includes(d.item)) return [{ code: "decision_not_considered" }];
	const usable = d.kind === "reuse" ? ["approved"] : ["approved", "deprecated"];
	return usable.includes(item.status) ? [] : [{ code: "not_reusable", detail: item.status }];
}

// The newest approved version of each item.
export function latestApproved(items: Item[]): Map<string, Item> {
	const out = new Map<string, Item>();
	for (const i of items)
		if (i.status === "approved" && (!out.has(i.id) || compareVersions(i.version, out.get(i.id)!.version) > 0)) out.set(i.id, i);
	return out;
}

// Every instance behind the newest approved version gets an update task. An instance of a
// withdrawn version is due at once, and a withdrawn legal document blocks checkout.
export function updatesFor(items: Item[], instances: Instance[], policy: LibraryPolicy): Update[] {
	const latest = latestApproved(items);
	const out: Update[] = [];
	for (const inst of instances) {
		const current = find(items, inst.item, inst.version);
		const newest = latest.get(inst.item);
		const legal = current?.kind === "legal";
		if (current?.status === "withdrawn") {
			out.push({ business: inst.business, item: inst.item, from: inst.version, to: newest?.version ?? null, due_days: 0, blocks_checkout: legal });
		} else if (newest && compareVersions(newest.version, inst.version) > 0) {
			out.push({ business: inst.business, item: inst.item, from: inst.version, to: newest.version, due_days: legal ? policy.legal_update_days : policy.update_days, blocks_checkout: false });
		}
	}
	return out;
}
