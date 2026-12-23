// Whether a site's robots.txt lets this reader have a path, as RFC 9309 reads it: the group that names the reader, else
// the group for every reader; the longest rule that matches the path decides, and allow wins a tie. `ai_input` is what
// its Content-Signal says of text given to an AI as input: yes, no, or null when it says nothing.
export type Robots = { allows(path: string): boolean; delay_s: number; ai_input: "yes" | "no" | null };

type Group = { agents: string[]; rules: { allow: boolean; path: string }[]; delay_s: number; signals: string[] };

// A rule's path against ours: * is any text, and a $ at its end is the path's end. One pass, with no pattern built from
// what the site sent.
export function matches(rule: string, path: string): boolean {
	const anchored = rule.endsWith("$");
	const parts = (anchored ? rule.slice(0, -1) : rule).split("*");
	const first = parts.shift() as string;
	if (!path.startsWith(first)) return false;
	const last = parts.pop();
	if (last === undefined) return !anchored || path.length === first.length;
	let at = first.length;
	for (const p of parts) {
		const found = path.indexOf(p, at);
		if (found < 0) return false;
		at = found + p.length;
	}
	return anchored ? path.length - last.length >= at && path.endsWith(last) : path.indexOf(last, at) >= 0;
}

export function robots(text: string, reader: string): Robots {
	const groups: Group[] = [];
	let naming = false;
	for (const line of text.split(/\r?\n|\r/)) {
		const [key = "", ...rest] = (line.split("#")[0] as string).split(":");
		const [k, value] = [key.trim().toLowerCase(), rest.join(":").trim()];
		if (k === "user-agent") {
			if (!naming) groups.push({ agents: [], rules: [], delay_s: 0, signals: [] });
			groups.at(-1)!.agents.push(value.toLowerCase());
			naming = true;
			continue;
		}
		if (k === "allow" || k === "disallow" || k === "crawl-delay" || k === "content-signal") naming = false;
		const g = groups.at(-1);
		if (!g) continue;
		if ((k === "allow" || k === "disallow") && value) g.rules.push({ allow: k === "allow", path: value });
		if (k === "content-signal") g.signals.push(...[...value.toLowerCase().matchAll(/\bai-input\s*=\s*(yes|no)\b/g)].map((m) => m[1] as string));
		if (k === "crawl-delay" && Number(value) > 0) g.delay_s = Math.max(g.delay_s, Number(value));
	}
	const own = groups.filter((g) => g.agents.includes(reader.toLowerCase()));
	const mine = own.length ? own : groups.filter((g) => g.agents.includes("*"));
	const rules = mine.flatMap((g) => g.rules).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
	const signals = mine.flatMap((g) => g.signals);
	return { ai_input: signals.includes("no") ? "no" : signals.includes("yes") ? "yes" : null, allows: (path) => path === "/robots.txt" || (rules.find((r) => matches(r.path, path))?.allow ?? true), delay_s: Math.max(0, ...mine.map((g) => g.delay_s)) };
}
