// The web fetch connector's pieces with no database (docs/spec/08-connectors.md#web-fetch, L143): a page's text, a
// site's robots.txt, the one GET, and a read from the ask to what is kept.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Agent, createServer, type ServerResponse } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { test } from "node:test";
import { SITES, type WebAsk } from "../../core/web/sites.ts";
import { BODY_LIMIT, Encoded, type Got, isPublic, NotPublic, publicGet, publicLookup } from "./get.ts";
import { entities, pageText } from "./page.ts";
import { type Kept, TEXT_LIMIT, type Refusal, webReader } from "./reader.ts";
import { matches, robots } from "./robots.ts";

test("a page's text is what a reader sees: its <main>, with headings, list items and cells, and no script, menu or markup", () => {
	const p = pageText(`<!doctype html><html><head><title>Pricing &amp; fees</title><style>p{}</style><script>var a = "<p>hidden</p>";</script></head>
		<body><nav><a href="/menu">Menu</a></nav><div>Outside</div><main><!-- <p>not shown</p> --><h1>Pay as<br>you go</h1><script>if (1 < 2) show("<p>hidden</p>")</script><nav>On this page</nav>
		<ul><li>2.9% &#43; 30&cent;</li><li title="a > b">No setup fees</li></ul><table><tr><td>Card</td><td>$0.30</td></tr></table>
		<svg><title>icon</title><path d="M0"/></svg><p>See <a class=x href='/pay?a=1&amp;b=2'>the guide</a> if 3 < 4.</p></main><footer>Legal</footer></body></html>`);
	assert.equal(p.title, "Pricing & fees");
	assert.equal(p.text, "# Pay as\nyou go\n\n- 2.9% + 30¢\n- No setup fees\n\n| Card | $0.30\n\nSee the guide if 3 < 4.");
	assert.deepEqual(p.hrefs, ["/pay?a=1&b=2"], "a menu's links are left out");
	assert.equal(pageText("<body><div>Only <b>this</b></div></body>").text, "Only this", "a page with no <main> gives its body");
	assert.deepEqual([entities("&#0;&#xD800;&#1114112;&bogus;&copy;")], ["   &bogus;©"], "a reference to no character is a space");
});

test("a page that never closes a tag, a quote, a comment or a script takes one pass", () => {
	const start = performance.now();
	for (const s of ["<nav>", "<a \"", "<!--", "<script>", "<title>", "<", "<svg", "&#", "<a href='", "</main", "<main>"]) assert.ok(pageText(s.repeat(400_000)).text.length < 2_400_000);
	assert.ok(performance.now() - start < 5_000, `${performance.now() - start} ms`);
});

test("robots.txt: the longest matching rule decides, allow wins a tie, and a group of our own replaces the one for all", () => {
	const r = robots("User-agent: *\nContent-Signal: ai-train=no, search=yes, ai-input=yes\nDisallow: /search\n\nAllow: /search/about\nDisallow: /*?q=*&all$\nCrawl-delay: 4\nUser-agent: other\nDisallow: /", "OfficeResearch");
	assert.deepEqual(["/", "/search", "/search/x", "/search/about", "/a?q=1&all", "/a?q=1&all=2", "/robots.txt"].map((p) => r.allows(p)), [true, false, false, true, false, true, true]);
	assert.deepEqual([r.delay_s, r.ai_input], [4, "yes"]);
	const own = robots("User-agent: *\nDisallow: /\nContent-Signal: ai-input=yes\nUser-agent: OFFICERESEARCH\nUser-agent: b\nDisallow: /private # why\nAllow: /private", "OfficeResearch");
	assert.deepEqual([own.allows("/x"), own.allows("/private"), own.ai_input], [true, true, null]);
	assert.equal(robots("User-agent: *\nContent-Signal: ai-input=yes\nContent-Signal: ai-input=no", "x").ai_input, "no", "one no is a no");
	assert.deepEqual(["", "Disallow:", "User-agent: *\nDisallow:", "<html>not found</html>"].map((t) => robots(t, "x").allows("/a")), [true, true, true, true]);
	assert.deepEqual([matches("/a*b*c", "/a1b2c3"), matches("/a*b$", "/a1b2b"), matches("/a*b$", "/ab1"), matches("/ab*b$", "/ab"), matches("*", "/x"), matches("/a$", "/ab")], [true, true, false, false, true, false]);
});

test("only a public address is connected to, and the lookup hands on the one it checked", async () => {
	for (const a of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "168.63.129.16", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1"]) assert.equal(isPublic(a), false, a);
	for (const a of ["8.8.8.8", "151.101.1.1", "172.32.0.1", "2606:4700::1111"]) assert.equal(isPublic(a), true, a);
	const look = (all: { address: string; family: number }[], options = {}) =>
		new Promise<unknown>((resolve) => publicLookup((_h, done) => done(null, all))("site.example", options, (e, a, f) => resolve(e ?? [a, f])));
	assert.deepEqual(await look([{ address: "8.8.8.8", family: 4 }]), ["8.8.8.8", 4]);
	assert.deepEqual(await look([{ address: "8.8.8.8", family: 4 }], { all: true }), [[{ address: "8.8.8.8", family: 4 }], undefined]);
	assert.ok((await look([{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }])) instanceof NotPublic, "one private address among them refuses all");
	assert.ok((await look([])) instanceof NotPublic);
});

test("the GET sends no cookie, credential or name of ours, asks for no compression, and stops at its size limit", async () => {
	const seen: Record<string, unknown>[] = [];
	let answer = (res: ServerResponse) => void res.writeHead(200, { "content-type": 'Text/HTML; charset="UTF-8"', "set-cookie": "id=1" }).end("<p>hi</p>");
	const server = createServer((req, res) => (seen.push({ method: req.method, url: req.url, ...req.headers }), answer(res)));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	// https.request takes only an agent for https:, so this plain one says it is, and connects to the local server.
	const agent = Object.assign(new Agent(), { protocol: "https:", createConnection: () => connect((server.address() as AddressInfo).port, "127.0.0.1") });
	const get = publicGet({ agent });
	const send = () => get(new URL("https://docs.stripe.com/a?b=1"), AbortSignal.timeout(5_000));
	try {
		const got = await send();
		assert.deepEqual([got.status, got.type, got.charset, got.location, got.body.toString(), got.cut], [200, "text/html", "utf-8", null, "<p>hi</p>", false]);
		await send();
		assert.deepEqual(seen[1], { method: "GET", url: "/a?b=1", "user-agent": "OfficeResearch/1.0", accept: "text/html, text/plain;q=0.9, application/json;q=0.9", "accept-language": "en", "accept-encoding": "identity", host: "docs.stripe.com", connection: "close" });
		answer = (res) => void res.writeHead(200, { "content-type": "text/plain" }).end("a".repeat(BODY_LIMIT + 10));
		const long = await send();
		assert.deepEqual([long.body.length, long.cut], [BODY_LIMIT, true]);
		answer = (res) => void res.writeHead(200, { "content-encoding": "gzip" }).end("x");
		await assert.rejects(send(), Encoded);
		answer = (res) => void res.destroy();
		await assert.rejects(send());
	} finally {
		agent.destroy();
		await new Promise<void>((r) => server.close(() => r()));
	}
	await assert.rejects(publicGet({ lookup: publicLookup((_h, done) => done(null, [{ address: "127.0.0.1", family: 4 }])) })(new URL("https://docs.stripe.com/"), AbortSignal.timeout(5_000)), NotPublic, "the request itself looks the name up this way");
});

// A reader over sites that answer from a table, a virtual clock, and a task's reads in memory.
const SIGNAL = "User-agent: *\nContent-Signal: ai-input=yes\nDisallow: /private";
type Page = { status?: number; type?: string; body?: string | Buffer; to?: string; charset?: string } | Error;
function world(pages: Record<string, Page> = {}, o: { stopped?: boolean } = {}) {
	const at: Record<string, Page> = { "https://docs.stripe.com/robots.txt": { type: "text/plain", body: SIGNAL }, "https://www.twilio.com/robots.txt": { type: "text/plain", body: SIGNAL }, ...pages };
	const w = { now: Date.parse("2026-12-22T09:00:00Z"), log: [] as string[], waited: [] as number[], begun: [] as { host: string; url: string; source: string | null; per_day: number }[], ended: [] as (Kept | { refusal: Refusal; detail: string })[], at, stopped: o.stopped ?? false };
	const read = webReader({
		get: async (url): Promise<Got> => {
			w.log.push(`get ${url.href}`);
			const p = at[url.href] ?? { status: 404 };
			if (p instanceof Error) throw p;
			return { status: p.status ?? (p.to ? 302 : 200), type: p.type ?? "text/html", charset: p.charset ?? "utf-8", location: p.to ?? null, body: Buffer.from(p.body ?? ""), cut: false };
		},
		reads: {
			async begin(x) {
				if (w.begun.length >= x.reads) return "budget";
				if (w.begun.filter((b) => b.host === x.host).length >= x.per_day) return "site_limit";
				w.begun.push({ host: x.host, url: x.url, source: x.source, per_day: x.per_day });
				return { id: `web_${w.begun.length}` };
			},
			end: async (_id, x) => void w.ended.push(x),
		},
		record: async (operation, url) => void w.log.push(`${operation} ${url.href}`),
		stopped: async () => w.stopped,
		now: () => w.now,
		wait: async (ms) => void (w.waited.push(ms), (w.now += ms)),
	});
	const ask = (what: WebAsk, access = {}) => read({ ...what, task: "task_a", run: "run_a", access: { hosts: ["docs.stripe.com", "www.twilio.com"], searches: ["hacker-news", "ecfr"], reads: 9, ...access } });
	const refusal = async (url: string) => {
		const a = await ask({ url });
		assert.equal(a.ok, true, JSON.stringify(a));
		const e = w.ended.at(-1);
		return e && "refusal" in e ? [e.refusal, e.detail] : e;
	};
	return { ...w, w, ask, refusal };
}
const PAGE = "https://docs.stripe.com/payments";

test("a read asks the site's robots.txt once a day, then the page, each recorded before it leaves, a second apart", async () => {
	const body = '<title>Pay</title><main><p>Call (212) 555-0142 or jordan@example.com. It costs $5.</p><a href="/b">b</a><a href="https://example.com/"></a><a href="/b#c"></a></main>';
	const { w, ask, ended, log, begun } = world({ [PAGE]: { body } });
	assert.deepEqual(await ask({ url: `${PAGE}#top` }), { ok: true, read: "web_1" });
	assert.deepEqual(log, ["robots.get https://docs.stripe.com/robots.txt", "get https://docs.stripe.com/robots.txt", `page.get ${PAGE}`, `get ${PAGE}`]);
	assert.deepEqual(begun, [{ host: "docs.stripe.com", url: PAGE, source: null, per_day: 200 }]);
	assert.deepEqual(ended, [{ url: PAGE, title: "Pay", text: "Call [redacted:phone] or [redacted:email]. It costs $5.\nb", sha256: createHash("sha256").update(body).digest("hex"), truncated: false, links: ["https://docs.stripe.com/b"] }]);
	assert.deepEqual(w.waited, [1_000]);
	await ask({ url: PAGE });
	assert.equal(log.filter((l) => l.startsWith("robots.get")).length, 1, "the rules are held for the day");
	assert.deepEqual(w.waited, [1_000, 1_000]);
	w.now += 86_400_000;
	await ask({ url: PAGE });
	assert.equal(log.filter((l) => l.startsWith("robots.get")).length, 2, "and read again after it");
});

test("a site's robots.txt decides: its paths, its ai-input signal, its delay and its silence", async () => {
	const rules = async (robotsTxt: Page, url = PAGE) => {
		const x = world({ "https://docs.stripe.com/robots.txt": robotsTxt, [PAGE]: { body: "<p>x</p>" }, "https://docs.stripe.com/private/a": { body: "<p>x</p>" } });
		const got = await x.refusal(url);
		return [Array.isArray(got) ? got[0] : "read", x.log.filter((l) => l.startsWith("page.get")).length, x.w.waited.at(-1) ?? 0];
	};
	const text = (body: string) => ({ type: "text/plain", body });
	assert.deepEqual(await rules(text(SIGNAL)), ["read", 1, 1_000]);
	assert.deepEqual(await rules(text(SIGNAL), "https://docs.stripe.com/private/a"), ["robots", 0, 0]);
	assert.deepEqual(await rules(text("User-agent: *\nAllow: /")), ["robots", 0, 0], "no signal is no permission for a page");
	assert.deepEqual(await rules(text("User-agent: *\nContent-Signal: ai-input=no")), ["robots", 0, 0]);
	assert.deepEqual(await rules({ status: 404 }), ["robots", 0, 0], "nor is no robots.txt");
	assert.deepEqual(await rules({ status: 503 }), ["robots", 0, 0]);
	assert.deepEqual(await rules(text(`${SIGNAL}\nCrawl-delay: 21`)), ["robots", 0, 0]);
	const slow = world({ "https://docs.stripe.com/robots.txt": text(`${SIGNAL}\nCrawl-delay: 20`), [PAGE]: { body: "<p>x</p>" } });
	await slow.ask({ url: PAGE });
	await slow.ask({ url: PAGE });
	assert.deepEqual(slow.w.waited, [1_000, 20_000], "the site's own delay stands between two pages");
	const down = world({ "https://docs.stripe.com/robots.txt": new Error("reset"), [PAGE]: { body: "<p>x</p>" } });
	assert.deepEqual(await down.refusal(PAGE), ["no_answer", "docs.stripe.com did not answer"]);
	down.at["https://docs.stripe.com/robots.txt"] = text(SIGNAL);
	assert.equal((await down.refusal(PAGE)) instanceof Array, false, "a failed robots.txt is asked again, not held");
});

test("a redirect is followed only within the task's sites, each site's rules read for itself, three times at most", async () => {
	const to = (n: number) => `https://docs.stripe.com/r${n}`;
	const x = world({ [to(1)]: { to: "/r2" }, [to(2)]: { to: "https://www.twilio.com/docs" }, "https://www.twilio.com/docs": { to: to(4) }, [to(4)]: { body: "<p>here</p>" }, [to(0)]: { to: to(1) }, "https://docs.stripe.com/out": { to: "https://example.com/a" }, "https://docs.stripe.com/down": { to: "http://docs.stripe.com/" }, "https://docs.stripe.com/none": { status: 302 }, "https://docs.stripe.com/hide": { to: "/private/a" } });
	assert.equal(((await x.refusal(to(1))) as Kept).url, to(4));
	assert.ok(x.log.includes("robots.get https://www.twilio.com/robots.txt"));
	assert.deepEqual(await x.refusal(to(0)), ["redirected", "docs.stripe.com redirected more than 3 times"]);
	assert.match(String(await x.refusal("https://docs.stripe.com/out")), /^redirected,the site sends this address on, and example\.com is not a site you may read/);
	assert.ok(!x.log.some((l) => l.includes("example.com")), "nothing left for it");
	assert.match(String(await x.refusal("https://docs.stripe.com/down")), /^redirected,.*https/);
	assert.match(String(await x.refusal("https://docs.stripe.com/none")), /^redirected,.*no address/);
	assert.match(String(await x.refusal("https://docs.stripe.com/hide")), /^robots,/);
});

test("what a site answers with ends the read with its reason, and a page keeps its text to a limit", async () => {
	const x = world({
		[PAGE]: { status: 500 },
		"https://docs.stripe.com/pdf": { type: "application/pdf", body: "%PDF" },
		"https://docs.stripe.com/app": { body: "<div id=root></div><script>render()</script>" },
		"https://docs.stripe.com/in": new NotPublic("docs.stripe.com resolves to an address that is not public"),
		"https://docs.stripe.com/gz": new Encoded("the site answered in gzip"),
		"https://docs.stripe.com/txt": { type: "text/plain", body: `a\0b ${"9".repeat(TEXT_LIMIT)}` },
		"https://docs.stripe.com/latin": { charset: "windows-1252", body: Buffer.from([0x3c, 0x70, 0x3e, 0x80, 0x35]) },
		"https://docs.stripe.com/odd": { charset: "no-such-set", body: "<p>€5</p>" },
	});
	assert.deepEqual(await x.refusal(PAGE), ["http_error", "docs.stripe.com answered 500"]);
	assert.deepEqual(await x.refusal("https://docs.stripe.com/pdf"), ["unsupported", "the address is application/pdf, not a page of text"]);
	assert.deepEqual(await x.refusal("https://docs.stripe.com/app"), ["unsupported", "the page holds no text without running its scripts"]);
	assert.equal(((await x.refusal("https://docs.stripe.com/in")) as string[])[0], "not_public");
	assert.equal(((await x.refusal("https://docs.stripe.com/gz")) as string[])[0], "unsupported");
	const long = (await x.refusal("https://docs.stripe.com/txt")) as Kept;
	assert.deepEqual([long.text.startsWith("ab 9"), long.text.length <= TEXT_LIMIT, long.truncated, /\S{1001}/.test(long.text)], [true, true, true, false]);
	assert.deepEqual([((await x.refusal("https://docs.stripe.com/latin")) as Kept).text, ((await x.refusal("https://docs.stripe.com/odd")) as Kept).text], ["€5", "€5"]);
});

test("a search keeps only its named fields, as text, and asks only its own host", async () => {
	const url = "https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=30&query=receipt+chasing";
	const hits = [{ title: "A &amp; B", url: "https://example.com/a", points: 3, num_comments: null, story_text: "<p>I pay <i>$20</i></p>", author: "someone", _tags: ["x"] }, "odd"];
	const x = world({ [url]: { type: "application/json", body: JSON.stringify({ hits }) } });
	assert.equal((await x.ask({ source: "hacker-news", search: "receipt chasing" })).ok, true, "an API's host needs no robots.txt");
	assert.deepEqual(x.log.filter((l) => !l.startsWith("get")), ["robots.get https://hn.algolia.com/robots.txt", `search.get ${url}`]);
	const kept = x.ended[0] as Kept;
	assert.deepEqual([JSON.parse(kept.text), kept.title, kept.links, x.begun[0]!.source], [[{ title: "A & B", url: "https://example.com/a", points: 3, story_text: "I pay $20" }, {}], null, [], "hacker-news"]);
	for (const [body, robotsTxt] of [["<html>", undefined], [JSON.stringify({ hits: "none" }), undefined], [JSON.stringify({ hits }), "User-agent: *\nContent-Signal: ai-input=no"]] as const) {
		const y = world({ [url]: { type: "application/json", body }, ...(robotsTxt ? { "https://hn.algolia.com/robots.txt": { body: robotsTxt } } : {}) });
		await y.ask({ source: "hacker-news", search: "receipt chasing" });
		assert.equal((y.ended[0] as { refusal: string }).refusal, robotsTxt ? "robots" : "unsupported");
	}
	const silent = world({ [url]: { type: "application/json", body: JSON.stringify({ hits }) }, "https://hn.algolia.com/robots.txt": { status: 503 } });
	await silent.ask({ source: "hacker-news", search: "receipt chasing" });
	assert.deepEqual(silent.ended, [{ refusal: "robots", detail: "hn.algolia.com did not give its robots.txt: it answered 503" }]);
	const away = world({ [url]: { to: PAGE }, [PAGE]: { body: "<p>x</p>" } });
	await away.ask({ source: "hacker-news", search: "receipt chasing" });
	assert.equal((away.ended[0] as { refusal: string }).refusal, "redirected");
});

test("nothing leaves, and no read is counted, for an ask outside the access, a list the company does not hold, a spent budget or an owner stop", async () => {
	const x = world({ [PAGE]: { body: "<p>x</p>" } });
	for (const [what, access] of [[{ url: "https://example.com/" }, {}], [{ url: PAGE }, { hosts: ["www.twilio.com"] }], [{ source: "federal-register", search: "a" }, {}], [{ url: "https://example.com/" }, { hosts: ["example.com"] }], [{ url: PAGE }, { hosts: ["docs.stripe.com", "www.ecfr.gov"] }]] as [WebAsk, object][]) {
		const a = await x.ask(what, access);
		assert.equal(!a.ok && a.reason, "bad_address", JSON.stringify([what, access]));
	}
	x.w.stopped = true;
	const held = await x.ask({ url: PAGE });
	assert.equal(!held.ok && held.reason, "stopped");
	assert.deepEqual([x.log, x.begun], [[], []]);
	x.w.stopped = false;
	assert.equal((await x.ask({ url: PAGE }, { reads: 1 })).ok, true);
	const sent = x.log.length;
	assert.deepEqual([await x.ask({ url: PAGE }, { reads: 1 }), x.log.length], [{ ok: false, reason: "budget", detail: "your task has made its 1 reads" }, sent]);
	const day = world({ [PAGE]: { body: "<p>x</p>" } });
	for (let i = 0; i < SITES.find((s) => s.host === "docs.stripe.com")!.per_day; i++) day.begun.push({ host: "docs.stripe.com", url: "", source: null, per_day: 0 });
	const over = await day.ask({ url: PAGE }, { reads: 999 });
	assert.deepEqual([!over.ok && over.reason, day.log.length], ["site_limit", 0]);
});
