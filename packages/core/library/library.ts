// The company library's rules (docs/spec/19-company-library.md, gates G-81 to G-83, build plan PR-13a). The port of the
// reference model spec/library/library.ts: every case in spec/library/check.ts runs against this file
// (library.test.ts) and against control on Postgres, so a rule changes in all three or in none. This file adds what
// control needs around the model: who reviews each kind, the search record parsed at the boundary, and the item card.
import { createHash } from "node:crypto";
import type { RoleTitle } from "../authority/kinds.ts";
import { runnerJobProblems } from "../infra/runner-job.ts";
import { allowedLicense } from "../provisioning/license.ts";

export const KINDS = ["legal", "brand", "design", "code", "infra", "vendor", "support"] as const;
export type Kind = (typeof KINDS)[number];
export const STATUSES = ["draft", "approved", "deprecated", "withdrawn"] as const;
export type Status = (typeof STATUSES)[number];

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
	template?: Readonly<Record<string, unknown>>; // an infra item's JSON template, which control holds
};

// The Azure tag that names the business a venture's app serves, which the executor's deployer reads before it previews
// or releases an app (VENTURE_TAG, packages/executor/deploy/deploy.ts), and the value an app template gives it.
export const VENTURE_TAG = "office-business";
export const BUSINESS_PARAMETER = "[parameters('business')]";
const APP = "microsoft.app/containerapps";

// Each Container Apps app of an infra template whose office-business tag is not the template's `business` parameter,
// by name: the deployer would refuse every preview and release of an app made from it (PR-13a).
export function untaggedApps(template: Readonly<Record<string, unknown>> | undefined): string[] {
	const resources = Array.isArray(template?.resources) ? (template.resources as { type?: unknown; name?: unknown; tags?: Record<string, unknown> }[]) : [];
	const takes = typeof template?.parameters === "object" && template.parameters !== null && "business" in template.parameters;
	return resources.filter((r) => String(r?.type).toLowerCase() === APP && !(takes && r.tags?.[VENTURE_TAG] === BUSINESS_PARAMETER)).map((r) => String(r.name));
}
export type Instance = { business: string; item: string; version: string };
export type Decision = { kind: "reuse" | "adapt"; item: string; version: string } | { kind: "new"; reason: string };
// `search` is the id of control's log of the search the record cites (19, reuse before you create).
export type SearchRecord = { query: string; considered: string[]; decision: Decision; search?: string };
export type Update = { business: string; item: string; from: string; to: string | null; due_days: number; blocks_checkout: boolean };
export type Problem = { code: string; detail?: string };
export type LibraryPolicy = { legal_update_days: number; update_days: number };

export const SEMVER = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
export const SHA256 = /^[0-9a-f]{64}$/;
const parts = (v: string) => v.match(SEMVER)!.slice(1).map(Number);
export function compareVersions(a: string, b: string): number {
	const [x, y] = [parts(a), parts(b)];
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
	return 0;
}

export function checkItem(item: Item, allowedLicenses: readonly string[]): Problem[] {
	const out: Problem[] = [];
	if (!(KINDS as readonly string[]).includes(item.kind)) out.push({ code: "unknown_kind" });
	if (!SEMVER.test(item.version)) out.push({ code: "bad_version" });
	if (!item.owner_role) out.push({ code: "no_owner_role" });
	if (item.status !== "draft") {
		if (!item.reviewer) out.push({ code: "unreviewed" });
		else if (item.reviewer === item.author) out.push({ code: "self_approved" });
	}
	if (item.kind === "legal" && item.status === "approved" && !item.counsel_confirmed) out.push({ code: "legal_unconfirmed" });
	// A license outside the list stands only on a terms case decided to allow it: a case of the item's entity whose newest
	// decision is allow or allow_with_conditions, whose facts name this license and no dependency, and which is the
	// company's or the item's own business's. The item names the case here; control reads the case.
	if (item.license !== "company-owned" && !allowedLicense(item.license, allowedLicenses) && !item.terms_case) out.push({ code: "license_not_allowed" });
	for (const f of item.files) if (!SHA256.test(f.sha256)) out.push({ code: "file_unpinned", detail: f.path });
	for (const f of item.files) if (!isFilePath(f.path)) out.push({ code: "file_path", detail: f.path });
	if (item.kind === "infra") for (const app of untaggedApps(item.template)) out.push({ code: "app_untagged", detail: app });
	// A runner job runs a venture's code beside its runner token, so its template keeps every rule of G-77 (L156).
	if (item.kind === "infra") for (const problem of runnerJobProblems(item.template)) out.push({ code: "runner_job_unsafe", detail: problem });
	return out;
}

// A file's path in an item's tree: relative, with no empty, "." or ".." segment, and no backslash, "%" or NUL. The GitLab
// connector holds the executor's reads of a file to the same rule (spec 19, Item cards).
export const isFilePath = (p: string): boolean => !/[\\%\0]/.test(p) && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");

const find = (items: readonly Item[], id: string, version: string) => items.find((i) => i.id === id && i.version === version);

// G-81: a result of a task type whose output the library holds is accepted only with a search record whose decision
// points at a usable item, or says why nothing fit.
export function acceptResult(reusableKind: boolean, record: SearchRecord | undefined, items: readonly Item[]): Problem[] {
	if (!reusableKind) return [];
	// A query with no letter or decimal digit, Unicode's L and Nd, searched for nothing; migration 0039 tests the same
	// with ICU's [[:alnum:]] on any cluster locale.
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
export function latestApproved(items: readonly Item[]): Map<string, Item> {
	const out = new Map<string, Item>();
	for (const i of items) if (i.status === "approved" && (!out.has(i.id) || compareVersions(i.version, out.get(i.id)!.version) > 0)) out.set(i.id, i);
	return out;
}

// G-83: every instance behind the newest approved version gets an update task. An instance of a withdrawn version is
// due at once, and a withdrawn legal document blocks checkout.
export function updatesFor(items: readonly Item[], instances: readonly Instance[], policy: LibraryPolicy): Update[] {
	const latest = latestApproved(items);
	const out: Update[] = [];
	for (const inst of instances) {
		const current = find(items, inst.item, inst.version);
		const newest = latest.get(inst.item);
		const legal = current?.kind === "legal";
		if (current?.status === "withdrawn") out.push({ business: inst.business, item: inst.item, from: inst.version, to: newest?.version ?? null, due_days: 0, blocks_checkout: legal });
		else if (newest && compareVersions(newest.version, inst.version) > 0) out.push({ business: inst.business, item: inst.item, from: inst.version, to: newest.version, due_days: legal ? policy.legal_update_days : policy.update_days, blocks_checkout: false });
	}
	return out;
}

// The kinds whose version is a tag of a project in the internal GitLab's `library` group (19, design and code). Its one
// file is that tag, `gitlab:library/<slug>@v<version>`, pinned by the SHA-256 of the tag's commit id.
export const TAGGED: readonly Kind[] = ["design", "code"];
export const COMMIT = /^[0-9a-f]{40}$/;
export const tagFile = (slug: string, version: string, commit: string) => ({ path: `gitlab:library/${slug}@v${version}`, sha256: createHash("sha256").update(commit).digest("hex") });

// The search record a result carries, parsed at the boundary: a `library.search` report's body. Anything else is no
// record, which acceptResult refuses as missing_search.
export function parseRecord(raw: unknown): SearchRecord | undefined {
	const o = raw as Record<string, unknown> | null;
	if (typeof o !== "object" || o === null || typeof o.query !== "string" || !Array.isArray(o.considered) || !o.considered.every((c) => typeof c === "string")) return undefined;
	const d = o.decision as Record<string, unknown> | null;
	if (typeof d !== "object" || d === null) return undefined;
	const base = { query: o.query, considered: o.considered as string[], ...(typeof o.search === "string" ? { search: o.search } : {}) };
	if (d.kind === "new" && typeof d.reason === "string") return { ...base, decision: { kind: "new", reason: d.reason } };
	if ((d.kind === "reuse" || d.kind === "adapt") && typeof d.item === "string" && typeof d.version === "string") return { ...base, decision: { kind: d.kind, item: d.item, version: d.version } };
	return undefined;
}

// Who approves an item of each kind (19, what the library holds). A role is its title, its business, and the skill of
// its active worker, if it is one. `scope` is the business an item belongs to, or null for a company item. The author
// never approves, whatever its title. A support item that states a policy also needs Compliance, which control records
// before the GM approves.
export type Who = { title: RoleTitle; business: string | null; skill: string | null };
const own = (r: Who, scope: string | null) => scope !== null && r.business === scope;
export const REVIEWERS: Record<Kind, (r: Who, author: Who, scope: string | null) => boolean> = {
	// The independent reviewer, with counsel's confirmation. Compliance writes legal items, so it never approves one.
	legal: (r) => r.title === "independent_reviewer",
	// The venture's GM for its kit, the CEO for the company brand.
	brand: (r, _, scope) => (scope === null ? r.title === "ceo" : r.title === "gm" && own(r, scope)),
	// A designer other than the author: an active worker whose skill is designer.
	design: (r) => r.title === "worker" && r.skill === "designer",
	// The Platform lead, or the independent reviewer when the Platform lead wrote it.
	code: (r, author) => (author.title === "platform_lead" ? r.title === "independent_reviewer" : r.title === "platform_lead"),
	// The Controller or the independent reviewer: the review board's members other than the Platform lead.
	infra: (r) => r.title === "controller" || r.title === "independent_reviewer",
	vendor: (r) => r.title === "controller",
	// The GM of the venture that wrote it, and Compliance before it when it states a policy.
	support: (r, _, scope) => r.title === "gm" && own(r, scope),
};

// Where an item's card lives in the brain: library/<kind>/<slug>/ITEM.md, or under its venture for a business's item.
export const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const cardPath = (kind: Kind, slug: string, business: string | null) => `${business ? `ventures/${business}/` : ""}library/${kind}/${slug}/ITEM.md`;

export type CardVersion = {
	version: string;
	status: Status;
	title: string;
	description: string;
	owner_role: string;
	author: string;
	reviewer: string | null;
	policy_reviewer: string | null;
	counsel: { confirmed_by: string; confirmed_on: string; sha256: string } | null;
	license: string;
	terms_case: string | null;
	files: readonly { path: string; sha256: string }[];
	variables: readonly string[];
	fits: Readonly<Record<string, readonly string[]>>;
	provenance: { task: string | null; from: readonly string[] };
	nearest: readonly string[];
};

// An item's ITEM.md: the frontmatter of its newest approved version, or of its newest version while none is approved,
// then every version with its status. control renders it from the database, so writing it again changes nothing.
// Every frontmatter value is JSON, which YAML reads as the same value, so no title or license adds a key.
export function card(c: { id: string; kind: Kind; slug: string; business: string | null; versions: readonly CardVersion[] }): string {
	const sorted = [...c.versions].sort((a, b) => compareVersions(b.version, a.version));
	const v = sorted.find((x) => x.status === "approved") ?? sorted[0]!;
	const head = Object.entries({
		id: c.id, kind: c.kind, title: v.title, version: v.version, status: v.status, owner_role: v.owner_role, scope: c.business ?? "company",
		license: v.license, terms_case: v.terms_case, provenance: v.provenance, variables: v.variables, fits: v.fits,
		approvals: { reviewer: v.reviewer, policy_reviewer: v.policy_reviewer, counsel: v.counsel }, files: v.files, nearest: v.nearest,
	}).map(([k, x]) => `${k}: ${JSON.stringify(x)}`);
	const rows = sorted.map((x) => `| ${x.version} | ${x.status} |`);
	return `---\n${head.join("\n")}\n---\n\n${v.description.trim()}\n\n## Versions\n\n| Version | Status |\n|---|---|\n${rows.join("\n")}\n`;
}
