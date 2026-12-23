// The brain's claim files and their rules (docs/spec/09-memory.md, gates G-45 and G-46). Pure: the publisher in
// brain.ts reads the repository, runs these, and commits what they return.
import { CLAIM_STATUSES, type Claim, type ClaimStatus, isCurrentClaim } from "../../core/authority/citation.ts";
import { ROLE_TITLES, type RoleTitle } from "../../core/authority/kinds.ts";
import { type BusinessId, type MemoryClaimId, parseId, type RoleId } from "../../core/ids.ts";
import { redact, RULES } from "../../core/redact/redact.ts";
import type { Instant } from "../../core/treasury/keys.ts";

export const DEPARTMENTS = ["research", "finance", "compliance", "platform"] as const;
export type Department = (typeof DEPARTMENTS)[number];
export const ROLE_DIRS = ["gm", "worker", "research"] as const;
export type RoleDir = (typeof ROLE_DIRS)[number];
export const VENTURE_DIRS = ["offer", "commitments", "experiments", "vendors", "decisions"] as const;

// A scope is a directory of the brain that the worker indexes and a reader is granted. tasks/ (scratch notes) and
// library/ (the company library's items, which are not claims) are not scopes here.
export type Scope = { kind: "portfolio" } | { kind: "venture"; business: BusinessId } | { kind: "department"; department: Department } | { kind: "role"; role: RoleDir };

export const scopeName = (s: Scope): string =>
	s.kind === "portfolio" ? "portfolio" : s.kind === "venture" ? `ventures/${s.business}` : s.kind === "department" ? `departments/${s.department}` : `roles/${s.role}`;

const BIZ = "biz_[0-7][0-9A-HJKMNP-TV-Z]{25}";
const SCOPE = new RegExp(`^(?:(portfolio)|ventures/(${BIZ})|departments/(${DEPARTMENTS.join("|")})|roles/(${ROLE_DIRS.join("|")}))$`);

export function parseScope(name: string): Scope | null {
	const m = SCOPE.exec(name);
	if (!m) return null;
	if (m[1]) return { kind: "portfolio" };
	if (m[2]) return { kind: "venture", business: m[2] as BusinessId };
	if (m[3]) return { kind: "department", department: m[3] as Department };
	return { kind: "role", role: m[4] as RoleDir };
}

const SLUG = "[a-z0-9]+(?:-[a-z0-9]+)*";
const PATH = new RegExp(`^((?:portfolio|ventures/${BIZ}|departments/[a-z]+|roles/[a-z]+))/(?:(${VENTURE_DIRS.join("|")})/)?(${SLUG})\\.md$`);

// A claim's path: its scope's directory, a venture's fixed subdirectory, and a kebab-case slug that never changes.
export function parseClaimPath(path: string): { scope: Scope; dir: string } | null {
	const m = PATH.exec(path);
	const scope = m ? parseScope(m[1] ?? "") : null;
	if (!m || !scope || (m[2] && scope.kind !== "venture") || (m[3] ?? "").length > 80) return null;
	return { scope, dir: path.slice(0, path.lastIndexOf("/")) };
}

// Who authors, verifies and reads each scope (09's scope table). A grant names a title and whether the role must belong
// to the scope's business ("own"), must hold no business ("none", a department's staff), or may hold any ("any").
// A grant's second half: "any" business, "own" (the venture's own), "none" (a role with no business), or "author": the
// grant holds for one claim whose author is of the reader's business, and never for a whole scope.
type Grant = readonly [RoleTitle | "any", "own" | "none" | "any" | "author"];
export type ScopeRule = { authors: readonly Grant[]; verifiers: readonly Grant[]; readers: readonly Grant[] };
const LEAD: Record<Department, RoleTitle> = { research: "research_lead", finance: "controller", compliance: "compliance", platform: "platform_lead" };
const ROLE_MEMBERS: Record<RoleDir, { members: readonly Grant[]; verifiers: readonly Grant[] }> = {
	gm: { members: [["gm", "any"]], verifiers: [["director", "any"], ["ceo", "any"]] },
	// A worker's supervisor is its own business's GM.
	worker: { members: [["worker", "any"]], verifiers: [["gm", "author"]] },
	research: { members: [["research_lead", "any"], ["worker", "none"]], verifiers: [["research_lead", "any"], ["ceo", "any"]] },
};

export function ruleOf(s: Scope): ScopeRule {
	switch (s.kind) {
		case "portfolio":
			return { authors: [["ceo", "any"], ["director", "any"]], verifiers: [["independent_reviewer", "any"]], readers: [["ceo", "any"], ["director", "any"], ["owner", "any"], ["independent_reviewer", "any"]] };
		case "venture":
			return { authors: [["any", "own"]], verifiers: [["director", "own"], ["ceo", "any"]], readers: [["any", "own"], ["ceo", "any"]] };
		case "department":
			return { authors: [[LEAD[s.department], "any"], ["worker", "none"]], verifiers: [[LEAD[s.department], "any"], ["ceo", "any"]], readers: [[LEAD[s.department], "any"], ["worker", "none"], ["ceo", "any"]] };
		case "role": {
			const r = ROLE_MEMBERS[s.role];
			return { authors: r.members, verifiers: r.verifiers, readers: [...r.members, ...r.verifiers] };
		}
	}
}

export type Reader = { role: RoleId; title: RoleTitle; business: BusinessId | null };
export const isTitle = (v: unknown): v is RoleTitle => ROLE_TITLES.includes(v as RoleTitle);
// `author` is the business of the claim's author, for a check on one claim; a scope-wide check passes none.
export type Author = { business: BusinessId | null };
// QA is a hired worker with a title of its own (packages/core/staffing hiredTitle), so a grant to workers is QA's too.
const named = (title: RoleTitle | "any", r: Reader) => title === "any" || title === r.title || (title === "worker" && r.title === "qa");
const holds = (r: Reader, s: Scope, grants: readonly Grant[], author?: Author) =>
	grants.some(
		([title, of]) =>
			named(title, r) &&
			(of === "any" ||
				(of === "none" && r.business === null) ||
				(of === "own" && s.kind === "venture" && r.business === s.business) ||
				(of === "author" && author !== undefined && r.business !== null && author.business === r.business)),
	);
export const mayAuthor = (r: Reader, s: Scope) => holds(r, s, ruleOf(s).authors);
export const mayVerify = (r: Reader, s: Scope, author?: Author) => holds(r, s, ruleOf(s).verifiers, author);
export const mayRead = (r: Reader, s: Scope, author?: Author) => holds(r, s, ruleOf(s).readers, author);
// Whether some claim of the scope could pass mayRead for this reader once its author is known.
export const mayReadByAuthor = (r: Reader, s: Scope) => ruleOf(s).readers.some(([title, of]) => of === "author" && named(title, r) && r.business !== null);

// Review windows (09, review windows), by the claim's kind. Law, sanctions lists and provider terms are also rechecked
// at each transaction that depends on them, outside the brain.
export const KIND_WINDOW_DAYS = { price: 30, provider_capability: 30, model_availability: 30, law: 180, sanctions: 180, provider_terms: 180, other: 180 } as const;
export type ClaimKind = keyof typeof KIND_WINDOW_DAYS;
const DATA_CLASSES = ["public", "business_internal"] as const;
const CONFIDENCE = ["low", "medium", "high"] as const;

declare const day: unique symbol;
export type Day = string & { readonly [day]: true };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v: string): v is Day => DAY.test(v) && new Date(`${v}T00:00:00.000Z`).toISOString().startsWith(v);
export const dayOf = (at: Instant) => at.slice(0, 10) as Day;
const addDays = (d: Day, n: number) => new Date(Date.parse(`${d}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10) as Day;
// A claim is current through its review_by day, in UTC: its deadline is the next midnight.
export const deadlineOf = (review_by: Day) => `${addDays(review_by, 1)}T00:00:00.000Z` as Instant;

export type ClaimFile = {
	id: MemoryClaimId;
	title: string;
	description: string;
	kind: ClaimKind;
	scope: string;
	status: ClaimStatus;
	data_class: (typeof DATA_CLASSES)[number];
	owner: RoleId;
	author: RoleId;
	verifier: RoleId | null;
	source: string;
	observed_at: Day;
	confidence: (typeof CONFIDENCE)[number];
	jurisdiction: string | null;
	verified_at: Day | null;
	review_by: Day;
	supersedes: MemoryClaimId | null;
	body: string;
};
const KEYS = ["id", "title", "description", "kind", "scope", "status", "data_class", "owner", "author", "verifier", "source", "observed_at", "confidence", "jurisdiction", "verified_at", "review_by", "supersedes"] as const;
type Key = (typeof KEYS)[number];

export const asClaim = (c: ClaimFile): Claim => ({ id: c.id, status: c.status, review_by: deadlineOf(c.review_by) });
// G-45: the one rule for current retrieval, core's isCurrentClaim, on the file's frontmatter.
export const isCurrent = (c: ClaimFile, at: Instant) => isCurrentClaim(asClaim(c), at);

const LINE = /^[^\s\n](?:[^\n]{0,198}[^\s\n])?$/;
const oneOf = <T extends string>(xs: readonly T[], v: string | null): v is T => v !== null && xs.includes(v as T);

// The file's text, keys in a fixed order. parseClaim(serialize(c)) returns c.
export function serialize(c: ClaimFile): string {
	const head = KEYS.map((k) => `${k}: ${c[k] ?? "null"}`).join("\n");
	return `---\n${head}\n---\n\n${c.body.trim()}\n`;
}

export type Parsed = { ok: true; value: ClaimFile } | { ok: false; errors: string[] };

export function parseClaim(text: string): Parsed {
	const m = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(text);
	if (!m) return { ok: false, errors: ["a claim file is frontmatter between --- lines, a blank line, then the body"] };
	const fields = new Map<string, string | null>();
	const errors: string[] = [];
	for (const line of (m[1] ?? "").split("\n")) {
		const i = line.indexOf(": ");
		const key = i < 0 ? line : line.slice(0, i);
		if (!KEYS.includes(key as Key)) errors.push(`unknown key ${key.slice(0, 40)}`);
		else if (fields.has(key)) errors.push(`${key} repeats`);
		else fields.set(key, i < 0 ? null : line.slice(i + 2) === "null" ? null : line.slice(i + 2));
	}
	for (const k of KEYS) if (!fields.has(k)) errors.push(`${k} is missing`);
	const f = (k: Key) => fields.get(k) ?? null;
	const id = (kind: "memory_claim" | "role", k: Key, nullable = false) => {
		const v = f(k);
		if (v === null) return nullable ? null : (errors.push(`${k} is required`), null);
		const p = parseId(kind, v, k);
		return p.ok ? p.value : (errors.push(...p.errors), null);
	};
	const text1 = (k: Key, nullable = false) => {
		const v = f(k);
		if (v === null) return nullable ? null : (errors.push(`${k} is required`), "");
		return LINE.test(v) ? v : (errors.push(`${k} is one line of 1 to 200 characters`), "");
	};
	const date = (k: Key, nullable = false) => {
		const v = f(k);
		if (v === null) return nullable ? null : (errors.push(`${k} is required`), null);
		return isDay(v) ? v : (errors.push(`${k} is a YYYY-MM-DD date`), null);
	};
	const pick = <T extends string>(k: Key, xs: readonly T[]) => (oneOf(xs, f(k)) ? (f(k) as T) : (errors.push(`${k} is one of ${xs.join(", ")}`), xs[0] as T));
	const value = {
		id: id("memory_claim", "id"),
		title: text1("title"),
		description: text1("description"),
		kind: pick("kind", Object.keys(KIND_WINDOW_DAYS) as ClaimKind[]),
		scope: parseScope(f("scope") ?? "") ? (f("scope") as string) : (errors.push("scope names a brain scope"), ""),
		status: pick("status", CLAIM_STATUSES),
		data_class: pick("data_class", DATA_CLASSES),
		owner: id("role", "owner"),
		author: id("role", "author"),
		verifier: id("role", "verifier", true),
		source: text1("source"),
		observed_at: date("observed_at"),
		confidence: pick("confidence", CONFIDENCE),
		jurisdiction: text1("jurisdiction", true),
		verified_at: date("verified_at", true),
		review_by: date("review_by"),
		supersedes: id("memory_claim", "supersedes", true),
		body: (m[2] ?? "").trim(),
	};
	if (!value.body) errors.push("the body is empty");
	// A proposed claim has no reviewer yet; a rejected one names its reviewer; every other state was verified once.
	const reviewed = [value.verifier !== null, value.verified_at !== null].join();
	if (reviewed !== (value.status === "proposed" ? "false,false" : value.status === "rejected" ? "true,false" : "true,true")) errors.push(`a ${value.status} claim's verifier and verified_at do not fit its state`);
	return errors.length ? { ok: false, errors } : { ok: true, value: value as ClaimFile };
}

// The pre-commit scan (09, writing; G-25): the names of the redactor's store rules (secret, card, personal) that would
// change the text. A file with any is refused.
export const scan = (text: string): string[] => RULES.filter((r) => redact(text, "store", [r]) !== text).map((r) => r.name);

// The lifecycle (03, memory claim lifecycle), with who may make each move. A "verifier" is a designated verifier of the
// scope who is not the claim's author; "control" is control's own job: the daily expire, and the monthly sweep's contest
// of a claim that a current claim of its scope supersedes (cycles.ts).
export const ACTS = {
	verify: { from: ["proposed"], to: "verified", by: ["verifier"] },
	reject: { from: ["proposed"], to: "rejected", by: ["verifier"] },
	contest: { from: ["verified"], to: "contested", by: ["verifier", "control"] },
	expire: { from: ["verified"], to: "expired", by: ["control"] },
	revalidate: { from: ["contested", "expired"], to: "verified", by: ["verifier"] },
	supersede: { from: ["contested", "expired"], to: "superseded", by: ["verifier"] },
	withdraw: { from: ["verified", "contested", "expired"], to: "withdrawn", by: ["verifier"] },
} as const satisfies Record<string, { from: readonly ClaimStatus[]; to: ClaimStatus; by: readonly ("verifier" | "control")[] }>;
export type Act = keyof typeof ACTS;
export const isAct = (v: unknown): v is Act => typeof v === "string" && Object.hasOwn(ACTS, v);

// review_by must fall after `from` and inside the kind's window from it (G-46).
export const reviewByFits = (c: Pick<ClaimFile, "kind" | "review_by">, from: Day) => c.review_by > from && c.review_by <= addDays(from, KIND_WINDOW_DAYS[c.kind]);

// A directory's README.md (09, layout): its current claims with title and description, then its subdirectories.
export function readme(dir: string, claims: readonly { file: string; claim: ClaimFile }[], dirs: readonly string[], at: Instant): string {
	const listed = claims.filter((c) => isCurrent(c.claim, at)).sort((a, b) => a.claim.title.localeCompare(b.claim.title, "en") || a.file.localeCompare(b.file, "en"));
	const lines = [`# ${dir || "brain"}`, "", "Generated by control's brain publisher. It lists the current claims of this directory. Do not edit.", ""];
	lines.push("## Claims", "", ...(listed.length ? listed.map((c) => `- [${c.claim.title}](${c.file}): ${c.claim.description}`) : ["None current."]), "");
	if (dirs.length) lines.push("## Directories", "", ...[...dirs].sort().map((d) => `- [${d}/](${d}/README.md)`), "");
	return lines.join("\n");
}
