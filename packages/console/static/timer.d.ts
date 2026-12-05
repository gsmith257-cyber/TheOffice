export const IDLE_MS: number;
export const TICK_MS: number;
export type ItemClock = { input(at: number): void; tick(at: number, counting: boolean): void; readonly seconds: number; readonly ms: number };
export function itemClock(saved?: number): ItemClock;
export function clocks(storage: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }): {
	of(id: string): ItemClock;
	save(id: string): void;
	clear(id: string): void;
};
export function minutesOf(seconds: number): number;
