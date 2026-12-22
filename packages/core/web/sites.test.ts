import assert from "node:assert/strict";
import { test } from "node:test";
import { badAccess, pageAddress, SEARCHES, searchAddress, SITES, URL_LIMIT, WORDS_LIMIT } from "./sites.ts";

const HOSTS = ["docs.stripe.com", "www.twilio.com"];

test("a page's address is https on an exact host of the list, with no port, login or fragment", () => {
	const at = (raw: string) => pageAddress(raw, HOSTS);
	const good = at("https://docs.stripe.com/payments?x=1#top");
	assert.equal(good.ok && good.url.href, "https://docs.stripe.com/payments?x=1");
	assert.equal(at("https://DOCS.stripe.com/").ok, true, "a host has no case");
	for (const raw of [
		"http://docs.stripe.com/",
		"https://docs.stripe.com:8443/",
		"https://docs.stripe.com.example/",
		"https://example.com/?u=https://docs.stripe.com/",
		"https://169.254.169.254/metadata",
		"file:///etc/passwd",
		"docs.stripe.com/payments",
		"",
		`https://docs.stripe.com/${"a".repeat(URL_LIMIT)}`,
	])
		assert.equal(at(raw).ok, false, raw.slice(0, 80));
	for (const part of ["username", "password"] as const) {
		const login = new URL("https://docs.stripe.com/");
		login[part] = "agent";
		assert.equal(at(login.href).ok, false, part);
	}
});

test("an address or a search that carries a secret, a card number or personal data never leaves, however it is encoded", () => {
	for (const x of ["4242 4242 4242 4242", "jordan@example.com", "(212) 555-0142", "password=aaaaaaaaaaaa"]) {
		assert.match(JSON.stringify(searchAddress("ecfr", `rules for ${x}`, ["ecfr"])), /only public words/, x);
		assert.match(JSON.stringify(pageAddress(`https://docs.stripe.com/search?q=${encodeURIComponent(x)}`, HOSTS)), /only public data/, x);
	}
	assert.match(JSON.stringify(pageAddress("https://docs.stripe.com/search?q=4242+4242+4242+4242", HOSTS)), /only public data/);
});

test("a search is one the task may run, and its words go in the source's own field beside its fixed ones", () => {
	const a = searchAddress("federal-register", "  dropped   call\nrules ", ["federal-register"]);
	assert.equal(a.ok && a.url.href, "https://www.federalregister.gov/api/v1/documents.json?per_page=20&order=relevance&conditions%5Bterm%5D=dropped+call+rules");
	const odd = searchAddress("hacker-news", "a&tags=comment#x", ["hacker-news"]);
	assert.equal(odd.ok && odd.url.searchParams.get("tags"), "story", "words never set another field");
	for (const [name, words, allowed] of [["ecfr", "x", ["hacker-news"]], ["none", "x", ["none"]], ["ecfr", "  ", ["ecfr"]], ["ecfr", "a".repeat(WORDS_LIMIT + 1), ["ecfr"]]] as const) assert.equal(searchAddress(name, words, allowed).ok, false, name);
});

test("a task type names only sites that serve pages and searches on the list, and every search's host is on it", () => {
	assert.equal(badAccess({ hosts: HOSTS, searches: SEARCHES.map((s) => s.name), reads: 1 }), null);
	assert.match(String(badAccess({ hosts: ["www.ecfr.gov"], searches: [], reads: 1 })), /www\.ecfr\.gov, which is no site .* that serves pages/, "only its search is used");
	assert.match(String(badAccess({ hosts: ["example.com"], searches: [], reads: 1 })), /example\.com/);
	assert.match(String(badAccess({ hosts: [], searches: ["bing"], reads: 1 })), /names bing/);
	for (const s of SEARCHES) assert.ok(SITES.some((x) => x.host === s.host), s.name);
	for (const s of SITES) assert.ok(s.basis && /^\d{4}-\d\d-\d\d$/.test(s.checked_on) && (s.pages || SEARCHES.some((x) => x.host === s.host)), s.host);
});
