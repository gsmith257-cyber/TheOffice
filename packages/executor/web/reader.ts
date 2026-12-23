// The web fetch connector (docs/spec/08-connectors.md#web-fetch, L143): one read of a public page, or one search of a
// public source, for a run's research task. The task's type names the sites and searches, control sends them with the
// ask, and this holds them to the company's list again. A read is on file before anything leaves, and its text is kept
// as `web_read`, redacted, so the run, its reviewer and a later claim all read the same words.
import { createHash } from "node:crypto";
import { badAccess, pageAddress, SITES, type Search, searchAddress, type WebAnswer, type WebCall, type WebPort } from "../../core/web/sites.ts";
import { redact } from "../../core/redact/redact.ts";
import { Encoded, type Get, type Got, NotPublic, READER } from "./get.ts";
import { pageText } from "./page.ts";
import { type Robots, robots } from "./robots.ts";

// Every call it makes, each a tool_operation row (migration 0078).
export const WEB = "web";
export const WEB_CALLS = ["page.get", "search.get", "robots.get"] as const;

export const TEXT_LIMIT = 100_000;
const FIELD_LIMIT = 2_000;
const LINKS = 60;
const HOPS = 3;
const DAY_MS = 86_400_000;
// The pause between two requests to one site, its robots.txt's crawl-delay when that is longer, and the longest such
// delay this reader waits out.
const PAUSE_MS = 1_000;
const LONGEST_DELAY_S = 20;
// All of one read, so control's call never waits longer.
const DEADLINE_MS = 60_000;

export type Refusal = "robots" | "not_public" | "redirected" | "http_error" | "unsupported" | "no_answer";
export type Kept = { url: string; title: string | null; text: string; sha256: string; truncated: boolean; links: readonly string[] };
export type Reads = {
	begin(x: { task: string; run: string; host: string; url: string; source: string | null; reads: number; per_day: number }): Promise<{ id: string } | "budget" | "site_limit">;
	end(id: string, x: Kept | { refusal: Refusal; detail: string }): Promise<void>;
};
class Refused extends Error {
	reason: Refusal;
	constructor(reason: Refusal, detail: string) {
		super(detail);
		this.reason = reason;
	}
}

// Text as it is kept: no NUL, which the database refuses, no unbroken run longer than any word, which would make the
// redactor's patterns slow, and nothing the redactor takes out.
function kept(s: string, limit: number): { text: string; cut: boolean } {
	const text = redact(s.slice(0, limit).replaceAll("\0", "").replace(/\S{1000}(?=\S)/g, "$& "), "store").slice(0, limit);
	return { text, cut: s.length > limit };
}

function decode(got: Got): string {
	try {
		return new TextDecoder(got.charset).decode(got.body);
	} catch {
		return new TextDecoder().decode(got.body);
	}
}

// A search's answer as the list of its results, each with only the fields its entry names.
function results(got: Got, search: Search): string {
	let list: unknown;
	try {
		list = (JSON.parse(decode(got)) as Record<string, unknown>)[search.items];
	} catch {
		// Not JSON, or cut at the size limit.
	}
	if (!Array.isArray(list)) throw new Refused("unsupported", `${search.name} answered with no list of results`);
	const plain = (v: unknown): unknown => {
		if (typeof v === "string") return (/[<&]/.test(v) ? pageText(v).text : v).slice(0, FIELD_LIMIT);
		if (typeof v !== "object" || v === null) return v;
		return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== "").map(([k, x]) => [k, plain(x)]));
	};
	return JSON.stringify(list.map((r) => plain(Object.fromEntries(search.keep.flatMap((k) => (typeof r === "object" && r !== null && k in r ? [[k, (r as Record<string, unknown>)[k]]] : []))))), null, 1);
}

export function webReader(cfg: { get: Get; reads: Reads; record: (operation: (typeof WEB_CALLS)[number], url: URL) => Promise<void>; stopped: () => Promise<boolean>; now: () => number; wait: (ms: number) => Promise<void> }): WebPort {
	const rules = new Map<string, { at: number; robots: Robots }>();
	// The next moment each site may be asked.
	const next = new Map<string, number>();

	async function send(operation: (typeof WEB_CALLS)[number], url: URL, delay_s: number, signal: AbortSignal): Promise<Got> {
		const at = Math.max(cfg.now(), next.get(url.hostname) ?? 0);
		next.set(url.hostname, at + Math.max(PAUSE_MS, delay_s * 1000));
		if (at > cfg.now()) await cfg.wait(at - cfg.now());
		await cfg.record(operation, url);
		try {
			return await cfg.get(url, signal);
		} catch (e) {
			if (e instanceof NotPublic) throw new Refused("not_public", e.message);
			if (e instanceof Encoded) throw new Refused("unsupported", e.message);
			throw new Refused("no_answer", `${url.hostname} did not answer`);
		}
	}

	// A site's rules, read once a day. A site that has none allows every page; one that cannot say allows nothing.
	async function rulesOf(host: string, signal: AbortSignal): Promise<Robots> {
		const held = rules.get(host);
		if (held && cfg.now() - held.at < DAY_MS) return held.robots;
		const got = await send("robots.get", new URL(`https://${host}/robots.txt`), 0, signal);
		if (got.status !== 200 && !(got.status >= 400 && got.status < 500)) throw new Refused("robots", `${host} did not give its robots.txt: it answered ${got.status}`);
		const r = robots(got.status === 200 ? decode(got) : "", READER);
		rules.set(host, { at: cfg.now(), robots: r });
		return r;
	}

	async function read(first: URL, search: Search | null, hosts: readonly string[], signal: AbortSignal): Promise<Kept> {
		let url = first;
		for (let hop = 0; ; hop++) {
			const r = await rulesOf(url.hostname, signal);
			if (!r.allows(url.pathname + url.search)) throw new Refused("robots", `${url.hostname}'s robots.txt keeps programs off this address`);
			if (r.ai_input === "no" || (!search && r.ai_input !== "yes")) throw new Refused("robots", `${url.hostname}'s robots.txt does not offer its text to an AI: it says ${r.ai_input === "no" ? "ai-input=no" : "no ai-input=yes"}`);
			if (r.delay_s > LONGEST_DELAY_S) throw new Refused("robots", `${url.hostname} asks for ${r.delay_s} seconds between reads`);
			const got = await send(search ? "search.get" : "page.get", url, r.delay_s, signal);
			if ([301, 302, 303, 307, 308].includes(got.status)) {
				const to = got.location !== null && URL.canParse(got.location, url.href) ? pageAddress(new URL(got.location, url.href).href, hosts) : null;
				if (hop === HOPS || !to?.ok) throw new Refused("redirected", to?.ok ? `${first.hostname} redirected more than ${HOPS} times` : `the site sends this address on${to ? `, and ${to.why}` : " to no address"}`);
				url = to.url;
				continue;
			}
			if (got.status !== 200) throw new Refused("http_error", `${url.hostname} answered ${got.status}`);
			const sha256 = createHash("sha256").update(got.body).digest("hex");
			if (search) {
				const t = kept(results(got, search), TEXT_LIMIT);
				return { url: url.href, title: null, text: t.text, sha256, truncated: t.cut, links: [] };
			}
			const html = got.type === "text/html" || got.type === "application/xhtml+xml";
			if (!html && got.type !== "application/json" && !got.type.startsWith("text/")) throw new Refused("unsupported", `the address is ${got.type || "of no stated type"}, not a page of text`);
			const page = html ? pageText(decode(got)) : { title: null, text: decode(got), hrefs: [] };
			const t = kept(page.text, TEXT_LIMIT);
			if (!t.text) throw new Refused("unsupported", "the page holds no text without running its scripts");
			const at = url;
			const links = page.hrefs.flatMap((h) => (URL.canParse(h, at.href) ? [pageAddress(new URL(h, at.href).href, hosts)] : [])).flatMap((a) => (a.ok ? [a.url.href] : []));
			return { url: url.href, title: page.title === null ? null : kept(page.title, 300).text, text: t.text, sha256, truncated: t.cut || got.cut, links: [...new Set(links)].slice(0, LINKS) };
		}
	}

	return async (call: WebCall): Promise<WebAnswer> => {
		const no = (reason: (WebAnswer & { ok: false })["reason"], detail: string): WebAnswer => ({ ok: false, reason, detail });
		const problem = badAccess(call.access);
		if (problem) return no("bad_address", problem);
		const to: { ok: true; url: URL; search?: Search } | { ok: false; why: string } = "url" in call ? pageAddress(call.url, call.access.hosts) : searchAddress(call.source, call.search, call.access.searches);
		if (!to.ok) return no("bad_address", to.why);
		if (await cfg.stopped()) return no("stopped", "the owner stopped the company's tools");
		const search = to.search ?? null;
		const host = to.url.hostname;
		const per_day = SITES.find((s) => s.host === host)!.per_day;
		const began = await cfg.reads.begin({ task: call.task, run: call.run, host, url: to.url.href, source: search?.name ?? null, reads: call.access.reads, per_day });
		if (began === "budget") return no("budget", `your task has made its ${call.access.reads} reads`);
		if (began === "site_limit") return no("site_limit", `the company has made its ${per_day} reads of ${host} for one day`);
		const end = await read(to.url, search, search ? [host] : call.access.hosts, AbortSignal.timeout(DEADLINE_MS)).catch((e: unknown) => {
			if (!(e instanceof Refused)) throw e;
			return { refusal: e.reason, detail: e.message };
		});
		await cfg.reads.end(began.id, end);
		return { ok: true, read: began.id };
	};
}
