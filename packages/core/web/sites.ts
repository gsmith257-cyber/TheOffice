// The public sites a research task may read, and the searches it may run (docs/spec/08-connectors.md#web-fetch, L143).
// A task type names the ones it uses, and nothing outside this list is ever asked. A site is here for one of two public
// statements of its own, read on `checked_on`: it offers programs a search API, or its robots.txt says ai-input=yes, which
// the reader checks again each day (packages/executor/web/reader.ts). Adding a site is a pull request that quotes it.
import { redact } from "../redact/redact.ts";

export type Site = {
	host: string;
	basis: string;
	checked_on: string;
	// The most reads of it in a day, every task together.
	per_day: number;
	// Whether its pages are read, which its robots.txt must say ai-input=yes for. Otherwise only its search is.
	pages: boolean;
};
const site = (host: string, pages: boolean, basis: string): Site => ({ host, basis, checked_on: "2026-12-22", per_day: 200, pages });
export const SITES: readonly Site[] = [
	site("hn.algolia.com", false, "hn.algolia.com/api documents a public search API that takes no key."),
	site("www.federalregister.gov", false, "federalregister.gov/developers/documentation/api/v1: the API takes no key, and all a caller needs is an HTTP client."),
	site("www.ecfr.gov", false, "ecfr.gov/reader-aids/ecfr-developer-resources: the API takes no key, and all a caller needs is an HTTP client."),
	site("docs.stripe.com", true, "docs.stripe.com/robots.txt: Content-Signal ai-input=yes, and it allows every page."),
	site("www.twilio.com", true, "www.twilio.com/robots.txt: Content-Signal ai-input=yes, and it allows the documentation and pricing."),
];

export type Search = {
	name: string;
	does: string;
	host: string;
	path: string;
	// The query key the words go in, and the fixed rest.
	words: string;
	query: Readonly<Record<string, string>>;
	// Where the JSON answer lists its results, and the fields of each that an agent reads.
	items: string;
	keep: readonly string[];
};
export const SEARCHES: readonly Search[] = [
	{ name: "hacker-news", does: "stories on Hacker News, with their points and comment counts", host: "hn.algolia.com", path: "/api/v1/search", words: "query", query: { tags: "story", hitsPerPage: "30" }, items: "hits", keep: ["title", "url", "points", "num_comments", "created_at", "story_text"] },
	{ name: "hacker-news-comments", does: "comments on Hacker News, where buyers describe what they use and what fails", host: "hn.algolia.com", path: "/api/v1/search", words: "query", query: { tags: "comment", hitsPerPage: "30" }, items: "hits", keep: ["story_title", "story_url", "created_at", "comment_text"] },
	{ name: "federal-register", does: "United States rules, proposed rules and notices, with their dates", host: "www.federalregister.gov", path: "/api/v1/documents.json", words: "conditions[term]", query: { per_page: "20", order: "relevance" }, items: "results", keep: ["title", "type", "abstract", "publication_date", "html_url"] },
	{ name: "ecfr", does: "the United States regulations in force, by section", host: "www.ecfr.gov", path: "/api/search/v1/results", words: "query", query: { per_page: "20", date: "current" }, items: "results", keep: ["hierarchy", "headings", "full_text_excerpt", "starts_on", "ends_on"] },
];

// What one task type may read: pages of these hosts, these searches, and at most this many reads for a task.
export type WebAccess = { hosts: readonly string[]; searches: readonly string[]; reads: number };
// Why a task type's `web` is not one, or null.
export function badAccess(w: WebAccess): string | null {
	const page = SITES.filter((s) => s.pages).map((s) => s.host);
	const host = w.hosts.find((h) => !page.includes(h));
	if (host !== undefined) return `web.hosts names ${host}, which is no site of packages/core/web/sites.ts that serves pages`;
	const search = w.searches.find((n) => !SEARCHES.some((s) => s.name === n));
	return search === undefined ? null : `web.searches names ${search}, which is no search of packages/core/web/sites.ts`;
}

export const URL_LIMIT = 1_000;
export const WORDS_LIMIT = 200;
const no = (why: string) => ({ ok: false as const, why });

// A page's address as it is sent, held to these hosts: https on its own port, no login, no fragment, and nothing the
// redactor would take out, so a request carries only public data.
export function pageAddress(raw: string, hosts: readonly string[]): { ok: true; url: URL } | { ok: false; why: string } {
	if (raw.length > URL_LIMIT || !URL.canParse(raw)) return no(`a page is named by its whole address, ${URL_LIMIT} characters at most`);
	const url = new URL(raw);
	url.hash = "";
	if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return no("an address is https, with no port and no login in it");
	if (!hosts.includes(url.hostname)) return no(`${url.hostname} is not a site you may read: ${hosts.join(", ")}`);
	return redact(decoded(url.href), "store") === decoded(url.href) ? { ok: true, url } : no("an address carries only public data, and no secret, card number or personal data");
}

export function searchAddress(name: string, words: string, allowed: readonly string[]): { ok: true; url: URL; search: Search } | { ok: false; why: string } {
	const s = SEARCHES.find((x) => x.name === name);
	if (!s || !allowed.includes(name)) return no(`${name} is not a search you may run: ${allowed.join(", ")}`);
	const w = words.trim().replace(/\s+/g, " ");
	if (!w || w.length > WORDS_LIMIT) return no(`a search takes 1 to ${WORDS_LIMIT} characters`);
	if (redact(w, "store") !== w) return no("a search carries only public words, and no secret, card number or personal data");
	const url = new URL(`https://${s.host}${s.path}`);
	for (const [k, v] of [...Object.entries(s.query), [s.words, w] as const]) url.searchParams.set(k, v);
	return { ok: true, url, search: s };
}

function decoded(s: string): string {
	try {
		return decodeURIComponent(s.replaceAll("+", " "));
	} catch {
		return s;
	}
}

// One read a run asks for: a page, or a search of a source.
export type WebAsk = { url: string } | { source: string; search: string };
// What control sends the executor: the ask, who asks, and what the run's task type allows.
export type WebCall = WebAsk & { task: string; run: string; access: WebAccess };
// A read the executor made, by the id its text is kept under, or why it made none: `budget` when the task has used its
// reads, `site_limit` when the site had its day's, `stopped` under an owner stop, `bad_address` for an address or words
// outside the access.
export type WebAnswer = { ok: true; read: string } | { ok: false; reason: "budget" | "site_limit" | "stopped" | "bad_address"; detail: string };
export type WebPort = (call: WebCall) => Promise<WebAnswer>;
