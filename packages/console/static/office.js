// The office's browser code (build plan PR-16). It polls /office/live with the hash of each region it shows, puts in
// the regions, rows, desks and chips the server rendered, escaped and found changed, keeping every other element as it
// is, and animates each handoff the server names. The server
// names a handoff only when its event committed after this page's cursor, so nothing moves without an event. Reduced
// motion keeps the outline and the announcement and drops the travel.
export const POLL_MS = 500;
// A page that comes back after being hidden gets every handoff it missed: it moves at most this many batons and
// announces how many there were.
const BATONS = 3;

export function office() {
	const root = document.querySelector("#office");
	if (!root) return;
	let cursor = root.dataset.cursor;
	let desk = root.dataset.desk || "";
	const regions = new Map([...document.querySelectorAll("[data-region]")].map((el) => [el.dataset.region, el]));
	const still = matchMedia("(prefers-reduced-motion: reduce)");
	let busy = false;
	let stopped = false;

	// The session ended: the console sends a redirect to sign in, a 401, or a page that is not JSON. Polling stops for
	// good, and the page says so instead of showing an old office as current.
	function signedOut() {
		stopped = true;
		clearInterval(timer);
		for (const id of ["office-status", "office-announce"]) document.getElementById(id).textContent = "Signed out. Reload to sign in.";
	}

	// One keyed list of a region: a row, desk, chip or panel task per key. Each item the server sent replaces the one
	// with its key, and a desk it replaces keeps its chips, whose own list says what changed in them. Then the items
	// follow the server's order, moving only those out of place, and the ones it no longer lists go.
	function patch(box, order, items) {
		const have = new Map([...box.children].map((el) => [el.dataset.key, el]));
		for (const [key, html] of items) {
			const t = document.createElement("template");
			t.innerHTML = html;
			const fresh = t.content.firstElementChild;
			const old = have.get(key);
			if (old) {
				for (const inner of fresh.querySelectorAll("[data-list]")) inner.replaceWith(old.querySelector(`[data-list="${CSS.escape(inner.dataset.list)}"]`) ?? inner);
				old.replaceWith(fresh);
			}
			have.set(key, fresh);
		}
		if (!order) return;
		const listed = new Set(order);
		for (const [key, el] of have) if (!listed.has(key)) el.remove();
		let at = box.firstElementChild;
		for (const key of order) {
			const el = have.get(key);
			if (el === at) at = at.nextElementSibling;
			else box.insertBefore(el, at);
		}
	}

	function travel(from, to, text) {
		const baton = document.createElement("span");
		baton.className = "baton";
		baton.textContent = text;
		document.body.append(baton);
		const b = baton.getBoundingClientRect();
		const at = (r) => `translate(${r.left + r.width / 2 - b.width / 2}px, ${r.top + r.height / 2 - b.height / 2}px)`;
		baton.animate([{ transform: at(from), opacity: 0.2 }, { transform: at(from), opacity: 1, offset: 0.15 }, { transform: at(to.getBoundingClientRect()), opacity: 1 }], { duration: 700, easing: "cubic-bezier(0.16, 1, 0.3, 1)" }).finished.finally(() => baton.remove());
	}

	async function poll(focusPanel = false) {
		if (stopped || busy || document.visibilityState === "hidden") return;
		busy = true;
		try {
			const shown = Object.fromEntries([...regions].map(([k, el]) => [k, el.dataset.hash]));
			let live;
			try {
				const r = await fetch(`/office/live?${new URLSearchParams({ since: cursor, desk, ...shown })}`, { headers: { accept: "application/json" }, redirect: "manual" });
				if (r.type === "opaqueredirect" || r.status === 401 || (r.ok && !r.headers.get("content-type")?.startsWith("application/json"))) return signedOut();
				if (!r.ok) return;
				live = await r.json();
			} catch {
				// A network error or a broken answer: the next poll asks again.
				return;
			}
			const before = new Map(live.handoffs.map((x) => [x.event, document.getElementById(x.from)?.getBoundingClientRect() ?? null]));
			const focused = document.activeElement?.id;
			for (const [k, region] of Object.entries(live.regions)) {
				const el = regions.get(k);
				if (!el) continue;
				if ("html" in region) el.innerHTML = region.html;
				else for (const [id, order, items] of region.lists) patch(el.querySelector(`[data-list="${CSS.escape(id)}"]`), order, items);
				el.dataset.hash = region.hash;
			}
			document.getElementById("office-updated").textContent = `Updated ${new Date().toISOString().slice(11, 19)} UTC.`;
			if (focused && document.activeElement?.id !== focused) document.getElementById(focused)?.focus({ preventScroll: true });
			const last = live.handoffs.at(-1);
			if (last) document.getElementById("office-announce").textContent = live.handoffs.length > 1 ? `${live.handoffs.length} handoffs. The latest: ${last.text}` : last.text;
			const moved = live.handoffs.slice(-BATONS);
			// The handoffs this page marked, the latest 20, for the live script.
			root.dataset.animated = [...(root.dataset.animated ?? "").split(" ").filter(Boolean), ...moved.map((x) => x.event)].slice(-20).join(" ");
			for (const x of moved) {
				const to = document.getElementById(x.to);
				if (!to) continue;
				to.dataset.handoff = x.event;
				to.classList.add("received");
				setTimeout(() => to.classList.remove("received"), 1600);
				const from = before.get(x.event);
				if (from && !still.matches) travel(from, to, x.type);
			}
			cursor = live.cursor;
			root.dataset.cursor = cursor;
			if (focusPanel) document.getElementById("desk-title")?.focus();
		} finally {
			busy = false;
		}
	}

	// A desk on the map or a row in the timeline opens that desk's panel without leaving the page.
	document.addEventListener("click", (e) => {
		const a = e.target.closest?.("a[data-desk]");
		if (!a || stopped || e.metaKey || e.ctrlKey || e.shiftKey) return;
		e.preventDefault();
		desk = a.dataset.desk;
		root.dataset.desk = desk;
		history.replaceState(null, "", a.href);
		const go = () => (busy ? setTimeout(go, 50) : poll(true));
		go();
	});

	// Arrow keys, Home and End move between desks on the map; Tab and Enter work as everywhere else.
	document.getElementById("office-building").addEventListener("keydown", (e) => {
		const links = [...document.querySelectorAll("#office-building a[data-desk]")];
		const i = links.indexOf(document.activeElement);
		if (i < 0) return;
		const next = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: links.length - 1 }[e.key];
		if (next === undefined) return;
		e.preventDefault();
		links[Math.max(0, Math.min(links.length - 1, next))].focus();
	});

	const timer = setInterval(poll, POLL_MS);
}
