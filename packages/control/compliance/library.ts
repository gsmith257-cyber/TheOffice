// The sources the playbooks cite and the legal templates a venture publishes, from playbooks/ (build plan PR-14).
// Counsel confirms each source and each template once. A confirmation names who confirmed it, the day, and the SHA-256
// of the text confirmed, so a changed quote or template reads as unconfirmed again.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const PLAYBOOKS = new URL("../../../playbooks/", import.meta.url);
export const readPlaybookFile = (path: string): string => readFileSync(new URL(path, PLAYBOOKS), "utf8");
export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export type IsoDay = string;
// Where counsel records a confirmation: the `counsel` field of the source in playbooks/sources.json or of the template
// in playbooks/templates.json, through a pull request the operator reviews.
export type Counsel = { confirmed_by: string; confirmed_on: IsoDay; sha256: string };
export type Source = { id: string; cite: string; url: string | null; read_on: IsoDay | null; quote: string | null; unread?: string; counsel: Counsel | null };
export type Template = { id: string; version: number; file: string; variables: readonly string[]; check: string; counsel: Counsel | null; text: string };
export type Library = { sources: ReadonlyMap<string, Source>; templates: ReadonlyMap<string, Template> };

// The path a template's file sits at, playbooks/<file>, as migration 0039 matches it before it takes counsel's
// confirmation of a library version's file: the same text, which a unit test compares with 0039's.
export const COUNSEL_PATH = "^playbooks/([a-z0-9-]+/)*[a-z0-9-]+\\.md$";

// The registry from playbooks/, or from `read` in a test. A template whose file 0039 would never take for counsel's
// confirmation is refused here, before any library version names it.
export function loadLibrary(read: (path: string) => string = readPlaybookFile): Library {
	const sources = (JSON.parse(read("sources.json")) as { sources: Source[] }).sources;
	const templates = (JSON.parse(read("templates.json")) as { templates: Omit<Template, "text">[] }).templates;
	const counselPath = new RegExp(COUNSEL_PATH);
	for (const t of templates) if (!counselPath.test(`playbooks/${t.file}`)) throw new TemplateError(`template ${t.id}: playbooks/${t.file} is not a lower-case Markdown path in playbooks/, which migration 0039 takes for counsel's confirmation`);
	return {
		sources: new Map(sources.map((s) => [s.id, s])),
		templates: new Map(templates.map((t) => [t.id, { ...t, text: read(t.file) }])),
	};
}

// Counsel's confirmation holds only for the text it hashed. A source nobody could read has no text to confirm.
export const sourceConfirmed = (s: Source): boolean => s.quote !== null && s.counsel?.sha256 === sha256(s.quote);
export const templateConfirmed = (t: Template): boolean => t.counsel?.sha256 === sha256(t.text);

const PLACEHOLDER = /\{\{([a-z_]+)\}\}/g;
export const placeholders = (text: string): string[] => [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1] ?? ""))].sort();

export class TemplateError extends Error {}

// A published document: a template with its variables filled. The venture never edits the text.
export type Doc = { template: string; vars: Readonly<Record<string, string>> };

// The document's text. Refused when the template is unknown, a variable is missing or extra, or a value would leave
// a placeholder in the text.
export function render(lib: Library, d: Doc): string {
	const t = lib.templates.get(d.template);
	if (!t) throw new TemplateError(`unknown template ${d.template}`);
	const given = Object.keys(d.vars).sort();
	if (given.join() !== [...t.variables].sort().join()) throw new TemplateError(`${d.template} takes ${t.variables.join(", ")}, not ${given.join(", ")}`);
	if (Object.values(d.vars).some((v) => v.includes("{{"))) throw new TemplateError(`${d.template}: a value holds a placeholder`);
	return t.text.replace(PLACEHOLDER, (_, k: string) => d.vars[k] ?? "");
}
