// A page as the text a person reads on it (docs/spec/08-connectors.md#web-fetch). It takes one pass over the page, whose
// markup is whatever its site sent: an unclosed tag, quote or comment ends the text and never makes the pass longer.
export type PageText = { title: string | null; text: string; hrefs: readonly string[] };

// Elements whose content no reader sees as text.
const HIDDEN = new Set(["script", "style", "noscript", "svg", "template", "iframe", "textarea", "select", "object"]);
// A page's own menus. A page with a <main> gives only that.
const ASIDE = new Set(["nav", "footer"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "aside", "ul", "ol", "dl", "dt", "dd", "table", "tr", "br", "hr", "blockquote", "pre", "figure", "figcaption", "form", "h1", "h2", "h3", "h4", "h5", "h6"]);
const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", cent: "¢", middot: "·", bull: "•", times: "×" };
const TAG = /<(\/?)([a-z][a-z0-9-]*)/iy;
const HREF = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const LONGEST_TAG = 4_000;

export function entities(s: string): string {
	return s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (all, dec?: string, hex?: string, name?: string) => {
		if (name !== undefined) return NAMED[name.toLowerCase()] ?? all;
		const n = dec !== undefined ? Number(dec) : Number.parseInt(hex as string, 16);
		return n > 31 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : " ";
	});
}

// Where the tag that opened before `from` ends: its first > outside quotes.
function tagEnd(html: string, from: number): number {
	let quote = "";
	for (let i = from; i < html.length; i++) {
		const c = html[i] as string;
		if (quote) quote = c === quote ? "" : quote;
		else if (c === '"' || c === "'") quote = c;
		else if (c === ">") return i + 1;
	}
	return html.length;
}

const tidy = (s: string): string => {
	const lines = s.split("\n").map((l) => l.replace(/\s+/g, " ").trim());
	return lines.filter((l, i) => l !== "" || (i > 0 && lines[i - 1] !== "")).join("\n").trim();
};

export function pageText(html: string): PageText {
	const all: string[] = [];
	const main: string[] = [];
	const hrefs: string[] = [];
	let title: string | null = null;
	let [inMain, aside, i] = [0, 0, 0];
	const put = (s: string) => {
		if (aside) return;
		all.push(s);
		if (inMain) main.push(s);
	};
	// The text up to an element's own closing tag, whatever stands in it.
	const inside = (tag: string, from: number): [text: string, after: number] => {
		const close = new RegExp(`</${tag}(?=[\\s/>])`, "gi");
		close.lastIndex = from;
		const at = close.exec(html)?.index ?? html.length;
		return [html.slice(from, at), at];
	};
	while (i < html.length) {
		const lt = html.indexOf("<", i);
		put(entities(html.slice(i, lt < 0 ? html.length : lt)).replace(/\s+/g, " "));
		if (lt < 0) break;
		if (html.startsWith("<!--", lt)) {
			const end = html.indexOf("-->", lt + 4);
			i = end < 0 ? html.length : end + 3;
			continue;
		}
		TAG.lastIndex = lt;
		const m = TAG.exec(html);
		if (!m) {
			// A declaration such as <!doctype>, or a bare < in the text.
			const other = html[lt + 1] === "!" || html[lt + 1] === "?";
			if (!other) put("<");
			i = other ? tagEnd(html, lt + 1) : lt + 1;
			continue;
		}
		const [closing, tag] = [m[1] === "/", (m[2] as string).toLowerCase()];
		const end = tagEnd(html, TAG.lastIndex);
		i = end;
		if (!closing && tag === "title") {
			const [text, after] = inside(tag, end);
			title ??= tidy(entities(text)).slice(0, 300) || null;
			i = after;
		} else if (!closing && HIDDEN.has(tag) && !(tag === "svg" && html[end - 2] === "/")) i = inside(tag, end)[1];
		else if (ASIDE.has(tag)) aside = Math.max(0, aside + (closing ? -1 : 1));
		else if (tag === "a" && !closing) {
			const h = end - lt <= LONGEST_TAG ? HREF.exec(html.slice(lt, end)) : null;
			const href = h?.[1] ?? h?.[2] ?? h?.[3];
			if (href && !aside) hrefs.push(entities(href));
		} else if (tag === "li" && !closing) put("\n- ");
		else if ((tag === "td" || tag === "th") && !closing) put(" | ");
		else if (BLOCK.has(tag)) put(/^h[1-6]$/.test(tag) && !closing ? "\n\n# " : "\n");
		if (tag === "main") inMain = Math.max(0, inMain + (closing ? -1 : 1));
	}
	return { title, text: tidy(main.join("")) || tidy(all.join("")), hrefs };
}
