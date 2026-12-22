// The live scripts' browser: Playwright from the machine, and the clear-space rule of spacing.js run on a page at the
// desktop and the phone width. SHOTS=<folder> also writes a screenshot of each measured page at each width.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export type Locator = { click(): Promise<void>; fill(v: string): Promise<void>; first(): Locator; nth(i: number): Locator; locator(selector: string): Locator; textContent(): Promise<string | null>; waitFor(): Promise<void>; selectOption(v: string): Promise<unknown>; setInputFiles(path: string): Promise<void> };
export type Cdp = { send(method: string, params?: object): Promise<Record<string, unknown>> };
export type Page = {
	goto(url: string): Promise<unknown>;
	reload(): Promise<unknown>;
	screenshot(o: { path: string; fullPage: boolean }): Promise<unknown>;
	locator(selector: string): Locator;
	getByRole(role: string, o: { name: string | RegExp; exact?: boolean }): Locator;
	getByLabel(text: string): Locator;
	getByText(text: string | RegExp): Locator;
	waitForURL(url: RegExp): Promise<void>;
	waitForLoadState(): Promise<void>;
	inputValue(selector: string): Promise<string>;
	on(event: "pageerror", f: (e: Error) => void): void;
	evaluate(expression: string): Promise<unknown>;
	clock: { install(o?: object): Promise<void>; runFor(ms: number): Promise<void> };
	mouse: { move(x: number, y: number): Promise<void> };
	viewportSize(): { width: number; height: number } | null;
	setViewportSize(size: { width: number; height: number }): Promise<void>;
};
export type Context = { newPage(): Promise<Page>; newCDPSession(p: Page): Promise<Cdp>; addInitScript(script: string): Promise<void> };
export type Browser = { newContext(o: object): Promise<Context>; close(): Promise<void>; version(): string };

const require = createRequire(import.meta.url);
export function playwright(): { chromium: { launch(): Promise<Browser> } } {
	try {
		return require("playwright");
	} catch {
		const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
		return createRequire(join(root, "noop.js"))("playwright");
	}
}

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
