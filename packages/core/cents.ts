import type { Parsed } from "./parse.ts";

declare const centsBrand: unique symbol;
export type Cents = number & { readonly [centsBrand]: true };

export function parseCents(raw: unknown, path: string = "cents"): Parsed<Cents> {
	if (typeof raw !== "number") return { ok: false, errors: [`${path} must be a number`] };
	if (!Number.isSafeInteger(raw)) return { ok: false, errors: [`${path} must be a safe integer`] };
	return { ok: true, value: raw as Cents };
}

// What an agent run costs is counted in millionths of a dollar, since one costs a few cents.
export const MICROS_PER_CENT = 10_000;
