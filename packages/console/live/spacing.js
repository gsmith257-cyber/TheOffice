// Runs in the page. It returns one line for each place the layout breaks DESIGN.md's clear space: a button, or a link
// drawn as one, with under 8px to a neighbour it neither holds nor sits in (text, a field, a button, a border, or a
// card or table edge around it), a button cut off by a scrolling wrapper, and anything wider than the window.
() => {
	const CLEAR = 8;
	const WIDTH = document.documentElement.clientWidth;
	const BUTTONS = "button, .button, summary, input[type=submit], input[type=button], .views";
	const style = (el) => getComputedStyle(el);
	const painted = (color) => !(color === "transparent" || color === "rgba(0, 0, 0, 0)" || /\/ 0\)$/.test(color));
	const shown = (el) => {
		if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
		const s = style(el);
		const r = el.getBoundingClientRect();
		return r.width > 1 && r.height > 1 && s.clipPath !== "inset(50%)" && !el.closest(".sr, .visually-hidden");
	};
	// What is left of a box once every scrolling or clipping box from `clip` outwards has cut it, or null. A text is cut
	// by its own element too, an element's box only by those around it.
	const visible = (el, box, clip = el.parentElement) => {
		let { left, top, right, bottom } = box;
		for (let a = clip; a && a !== document.body; a = a.parentElement) {
			const s = style(a);
			const r = a.getBoundingClientRect();
			if (s.overflowX !== "visible") (left = Math.max(left, r.left)), (right = Math.min(right, r.right));
			if (s.overflowY !== "visible") (top = Math.max(top, r.top)), (bottom = Math.min(bottom, r.bottom));
		}
		return right - left > 0.5 && bottom - top > 0.5 ? { left, top, right, bottom } : null;
	};
	const words = (s) => s.replace(/\s+/g, " ").trim().slice(0, 40);
	const name = (el) => `${el.tagName.toLowerCase()}${[...el.classList].map((c) => `.${c}`).join("")}`;
	const called = (el) => `${name(el)} "${words(el.getAttribute("aria-label") || el.innerText || el.value || "")}"`;
	// The sides of an element's box the eye sees as lines: its borders, or all four where a fill or shadow draws it.
	const sides = (el) => {
		const s = style(el);
		const under = el.parentElement ? style(el.parentElement).backgroundColor : "";
		const filled = (painted(s.backgroundColor) && s.backgroundColor !== under) || s.boxShadow !== "none";
		return ["Top", "Right", "Bottom", "Left"].filter((side) => filled || (parseFloat(s[`border${side}Width`]) > 0 && s[`border${side}Style`] !== "none" && painted(s[`border${side}Color`])));
	};
	const all = [...document.body.querySelectorAll("*")].filter(shown);
	// The segmented view switch is one control, so its two halves are not measured against each other.
	const buttons = all.filter((el) => el.matches(BUTTONS) && !el.parentElement.closest(".views"));
	const things = [];
	for (const el of all) {
		const r = el.getBoundingClientRect();
		const lines = sides(el);
		const whole = el.matches(`input, select, textarea, img, svg, ${BUTTONS}`) || lines.length === 4;
		const boxes = whole
			? [r]
			: lines.map((side) => ({
					Top: { left: r.left, right: r.right, top: r.top, bottom: r.top + 1 },
					Bottom: { left: r.left, right: r.right, top: r.bottom - 1, bottom: r.bottom },
					Left: { left: r.left, right: r.left + 1, top: r.top, bottom: r.bottom },
					Right: { left: r.right - 1, right: r.right, top: r.top, bottom: r.bottom },
				})[side]);
		for (const box of boxes) {
			const v = visible(el, box);
			if (v) things.push({ el, box: v, label: whole ? called(el) : `a rule of ${name(el)}` });
		}
	}
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const el = node.parentElement;
		if (!node.textContent.trim() || el.closest("option, script") || !(style(el).display === "contents" || shown(el))) continue;
		const range = document.createRange();
		range.selectNodeContents(node);
		for (const r of range.getClientRects()) {
			const v = visible(el, r, el);
			if (v) things.push({ el, box: v, label: `the text "${words(node.textContent)}"` });
		}
	}
	const gap = (a, b) => Math.hypot(Math.max(0, a.left - b.right, b.left - a.right), Math.max(0, a.top - b.bottom, b.top - a.bottom));
	const px = (n) => `${Math.round(n * 10) / 10}px`;
	const found = [];
	for (const button of buttons) {
		const r = button.getBoundingClientRect();
		const seen = visible(button, r);
		if (!seen) continue;
		if (seen.right - seen.left < r.width - 1) found.push(`${called(button)} is cut off by a scrolling wrapper`);
		let near = null;
		for (const t of things) {
			if (button === t.el || button.contains(t.el) || t.el.contains(button)) continue;
			const d = gap(r, t.box);
			if (d < CLEAR - 0.05 && (!near || d < near.d)) near = { d, label: t.label };
		}
		if (near) found.push(`${called(button)} is ${px(near.d)} from ${near.label}`);
		// The edges of what it sits in, out to the window.
		for (let a = button.parentElement; a && a !== document.body; a = a.parentElement) {
			const box = a.getBoundingClientRect();
			const room = { Top: r.top - box.top, Right: box.right - r.right, Bottom: box.bottom - r.bottom, Left: r.left - box.left };
			// A collapsed table border is centred on the cell's box, so only half of it lies inside.
			const inside = a.matches("td, th, tr") && style(a).borderCollapse === "collapse" ? 0.5 : 1;
			for (const side of sides(a)) {
				const d = room[side] - inside * parseFloat(style(a)[`border${side}Width`]);
				if (d < CLEAR - 0.05) found.push(`${called(button)} is ${px(d)} inside the ${side.toLowerCase()} edge of ${name(a)}`);
			}
		}
		const edge = Math.min(r.left, WIDTH - r.right);
		if (edge < CLEAR - 0.05 && seen.right - seen.left >= r.width - 1) found.push(`${called(button)} is ${px(edge)} from the window's edge`);
	}
	if (document.documentElement.scrollWidth > WIDTH) {
		const wide = all.filter((el) => visible(el, el.getBoundingClientRect())?.right > WIDTH + 0.5);
		found.push(`the page is ${document.documentElement.scrollWidth}px wide in a ${WIDTH}px window: ${wide.slice(0, 4).map(name).join(", ")}`);
	}
	return found;
};
