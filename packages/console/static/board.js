// The venture board's keyboard: the ticket columns are one tab stop. Arrow keys move to the next ticket in a column or
// to the nearest one in the next column that has any, and Home and End jump to a column's first and last ticket. The
// table view gives the same information without a script.
export function board() {
	const area = document.querySelector("[data-board]");
	if (!area) return;
	const columns = [...area.querySelectorAll("[data-col]")].map((c) => [...c.querySelectorAll("[data-card]")]);
	const cards = columns.flat();
	const place = (card) => {
		const col = columns.findIndex((c) => c.includes(card));
		return [col, col < 0 ? -1 : columns[col].indexOf(card)];
	};
	const stop = (card) => {
		for (const c of cards) c.tabIndex = c === card ? 0 : -1;
	};
	area.addEventListener("keydown", (e) => {
		const [col, row] = place(document.activeElement);
		if (col < 0) return;
		let target;
		if (e.key === "ArrowDown") target = columns[col][row + 1];
		else if (e.key === "ArrowUp") target = columns[col][row - 1];
		else if (e.key === "Home") target = columns[col][0];
		else if (e.key === "End") target = columns[col].at(-1);
		else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
			const step = e.key === "ArrowRight" ? 1 : -1;
			for (let c = col + step; c >= 0 && c < columns.length && !target; c += step) target = columns[c][Math.min(row, columns[c].length - 1)];
		} else return;
		e.preventDefault();
		if (target) {
			stop(target);
			target.focus();
		}
	});
	area.addEventListener("focusin", (e) => {
		if (cards.includes(e.target)) stop(e.target);
	});
}
