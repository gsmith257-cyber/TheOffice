// The clear-space rule of spacing.js, run on a page at the desktop and the phone width. SHOTS=<folder> also writes a
// screenshot of each measured page at each width.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";

const rule = readFileSync(new URL("./spacing.js", import.meta.url), "utf8").trim().replace(/;$/, "");
const SIZES = [
	{ width: 1280, height: 860 },
	{ width: 390, height: 844 },
];

// Measures the page as it stands at both widths, adds what it finds under `name` to `found`, and leaves the window as
// it was. Returns how many widths it measured, for the caller's count.
export async function measure(page: Page, name: string, found: string[]): Promise<number> {
	const was = page.viewportSize();
	const shots = process.env.SHOTS;
	if (shots) mkdirSync(shots, { recursive: true });
	for (const size of SIZES) {
		await page.setViewportSize(size);
		for (const line of (await page.evaluate(`(${rule})()`)) as string[]) found.push(`${name} at ${size.width}: ${line}`);
		if (shots) await page.screenshot({ path: join(shots, `${name}-${size.width}.png`), fullPage: true });
	}
	if (was) await page.setViewportSize(was);
	return SIZES.length;
}
