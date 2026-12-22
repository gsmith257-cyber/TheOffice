// Section 5 of a briefing (docs/spec/14-operating-loop.md#briefings, L134): up to 10 verified claims ranked for the
// task, and the README.md index of the role's main scope. The brain answers as the run's own role, so its grants and
// isCurrentClaim (G-45) hold here as they do for the `claims` view. A brain that does not answer leaves the section
// saying so and never holds up the run.
import type { RoleTitle } from "../../core/authority/kinds.ts";
import type { RoleId } from "../../core/ids.ts";
import { DEPARTMENTS, LEADS } from "../../core/staffing/staffing.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Brain } from "../brain/brain.ts";
import { ROLE_DIRS } from "../brain/claim.ts";
import { type Claims, type Missing, tokens } from "./briefing.ts";

export type Reads = Pick<Brain, "search" | "browse">;
// The run's role: its title, its own venture, and for a department's worker its department. `about` is the task's venture.
export type Asker = { role: string; title: RoleTitle; business: string | null; department: string | null; about: string | null };

const LIMIT = 10;
const PASSAGE_CHARS = 600;
const INDEX_MAX_TOKENS = 1_500;
const QUERY_CHARS = 500;

// The scope a role works in: its venture's, its department's, or the portfolio's.
export function mainScope(a: Asker): string {
	if (a.business) return `ventures/${a.business}`;
	const department = a.department ?? DEPARTMENTS.find((d) => LEADS[d] === a.title);
	return department ? `departments/${department}` : "portfolio";
}

// The words a task is searched by: its type's name and the text its input holds. An id, a hash, a date or a number says
// nothing a claim would hold.
export function queryOf(type: string, input: unknown): string {
	const words: string[] = [type.replaceAll(/[._]/g, " ")];
	const walk = (v: unknown): void => {
		if (typeof v === "string" && /[a-z]{3}/i.test(v) && !/^([a-z]+_[0-9A-Z]{26}|[0-9a-f]{12,})$/.test(v)) words.push(v);
		else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) walk(x);
	};
	walk(input);
	return words.join(" ").replaceAll(/\s+/g, " ").slice(0, QUERY_CHARS);
}

// counted: whether this read counts as a retrieval for the weekly re-verification sample. control builds a queued task's
// request again each round, and only the first is a read of the claims.
export async function claimsFor(brain: Reads | null, a: Asker, x: { type: string; input: unknown; at: Instant; counted: boolean }): Promise<Claims | Missing> {
	if (!brain) return { missing: "control serves no brain here" };
	const main = mainScope(a);
	const dir = ROLE_DIRS.find((d) => d === a.title);
	const scopes = [...new Set([main, ...(a.about ? [`ventures/${a.about}`] : []), "portfolio", ...(dir ? [`roles/${dir}`] : [])])];
	const role = a.role as RoleId;
	try {
		const [found, index] = await Promise.all([brain.search({ role, scopes, query: queryOf(x.type, x.input), limit: LIMIT, mode: "current", at: x.at, counted: x.counted }), brain.browse({ role, dir: main, at: x.at })]);
		if (!found.ok) return { missing: `the brain refused the search: ${found.reason}` };
		return {
			index: index.ok && tokens(index.value) <= INDEX_MAX_TOKENS ? { scope: main, readme: index.value } : null,
			verified: found.value.hits.map((h) => ({ claim: h.claim, path: h.path, title: h.title, passage: h.passage.slice(0, PASSAGE_CHARS) })),
		};
	} catch {
		return { missing: "the brain did not answer" };
	}
}
