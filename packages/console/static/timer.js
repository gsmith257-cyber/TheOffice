// Owner minutes on a batch item (docs/spec/14-operating-loop.md#owner-minutes-are-a-cost). A second counts while the
// item is open, the console's tab is visible, and the owner clicked, typed, scrolled or moved the pointer within the
// last IDLE_MS. An idle or hidden tab adds nothing, and a reload starts from what the item had counted. Each item has
// its own count, which starts at zero when the owner first opens it and ends when the item is cleared. Done sends the
// count in seconds; the console records ceil(seconds / 60) minutes, at least 1.

export const IDLE_MS = 60_000;
// The most one tick credits, so a timer that the browser throttled or a machine that slept credits no gap.
export const TICK_MS = 1_000;

// One item's count. `saved` is what it had counted before a reload.
export function itemClock(saved = 0) {
	let ms = saved;
	let lastTick = null;
	let lastInput = Number.NEGATIVE_INFINITY;
	return {
		input(at) {
			lastInput = at;
		},
		tick(at, counting) {
			if (lastTick !== null && counting && at - lastInput <= IDLE_MS) ms += Math.min(Math.max(at - lastTick, 0), TICK_MS);
			lastTick = at;
		},
		get seconds() {
			return Math.floor(ms / 1000);
		},
		get ms() {
			return ms;
		},
	};
}

// Every item's count, kept in `storage` (the tab's sessionStorage) by exception id, so a reload keeps it.
export function clocks(storage) {
	const open = new Map();
	const key = (id) => `owner-minutes:${id}`;
	return {
		of(id) {
			if (!open.has(id)) open.set(id, itemClock(Number(storage.getItem(key(id))) || 0));
			return open.get(id);
		},
		save(id) {
			if (open.has(id)) storage.setItem(key(id), String(open.get(id).ms));
		},
		clear(id) {
			open.delete(id);
			storage.removeItem(key(id));
		},
	};
}

export const minutesOf = (seconds) => Math.max(1, Math.ceil(seconds / 60));
