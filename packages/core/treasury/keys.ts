import type { Parsed } from "../parse.ts";

declare const keyBrand: unique symbol;
export type Key<K extends string> = string & { readonly [keyBrand]: K };

export type EntityKey = Key<"entity">;
export type EditorKey = Key<"editor">;
export type EventKey = Key<"event">;
export type ReservationKey = Key<"reservation">;
export type CeilingKey = Key<"ceiling">;
export type ObligationKey = Key<"obligation">;
export type SuspenseKey = Key<"suspense">;
export type BusinessKey = Key<"business">;
export type VendorKey = Key<"vendor">;

declare const instantBrand: unique symbol;
export type Instant = string & { readonly [instantBrand]: true };

export type Parser<T> = (raw: unknown, path: string) => Parsed<T>;

export function field(raw: unknown, ...path: string[]): unknown {
	return path.reduce<unknown>((o, k) => (typeof o === "object" && o !== null && Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined), raw);
}

export function parseKey<K extends string>(raw: unknown, path: string): Parsed<Key<K>> {
	if (typeof raw !== "string" || raw === "") return { ok: false, errors: [`${path} must be a nonempty string`] };
	return { ok: true, value: raw as Key<K> };
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export function parseInstant(raw: unknown, path: string): Parsed<Instant> {
	const ms = typeof raw === "string" && ISO_INSTANT.test(raw) ? Date.parse(raw) : NaN;
	if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== (raw as string).slice(0, 19))
		return { ok: false, errors: [`${path} must be an ISO 8601 UTC time`] };
	return { ok: true, value: raw as Instant };
}

export function oneOf<T extends string>(table: readonly T[]): Parser<T> {
	return (raw, path) =>
		(table as readonly unknown[]).includes(raw) ? { ok: true, value: raw as T } : { ok: false, errors: [`${path} must be one of ${table.join(", ")}`] };
}

export function listOf<T>(item: Parser<T>): Parser<T[]> {
	return (raw, path) => {
		if (!Array.isArray(raw)) return { ok: false, errors: [`${path} must be a list`] };
		const parsed = raw.map((v, i) => item(v, `${path}[${i}]`));
		const errors = parsed.flatMap((r) => (r.ok ? [] : r.errors));
		return errors.length ? { ok: false, errors } : { ok: true, value: parsed.flatMap((r) => (r.ok ? [r.value] : [])) };
	};
}
