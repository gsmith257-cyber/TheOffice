// The JSON Schema subset task-type files use for their input and output (docs/spec/14-operating-loop.md#task-types).
// parseSchema refuses any keyword outside the subset, so a schema can never ask for a check this validator would
// silently skip. Every field fails closed on what it holds (G-35): each string, integer and boolean names its data class
// in `x-data-class`, and each string and integer says in `x-money` whether it is an amount of money. Objects and lists
// name neither; their fields do.
import { DATA_CLASSES, type DataClass } from "../authority/kinds.ts";

export type Schema =
	| { type: "object"; properties: Readonly<Record<string, Schema>>; required: readonly string[] }
	| { type: "array"; items: Schema; maxItems: number | null }
	| { type: "string"; enum: readonly string[] | null; pattern: RegExp | null; maxLength: number | null; money: boolean; dataClass: DataClass }
	| { type: "integer"; minimum: number | null; maximum: number | null; money: boolean; dataClass: DataClass }
	| { type: "boolean"; dataClass: DataClass };

export class BadSchema extends Error {}

// The same schema with no field required at any depth, for a value that states only some of them.
export function partial(s: Schema): Schema {
	if (s.type === "object") return { ...s, required: [], properties: Object.fromEntries(Object.entries(s.properties).map(([k, x]) => [k, partial(x)])) };
	return s.type === "array" ? { ...s, items: partial(s.items) } : s;
}

const KEYWORDS: Record<Schema["type"], readonly string[]> = {
	object: ["type", "properties", "required", "additionalProperties", "description"],
	array: ["type", "items", "maxItems", "description"],
	string: ["type", "enum", "pattern", "maxLength", "description", "x-data-class", "x-money"],
	integer: ["type", "minimum", "maximum", "description", "x-data-class", "x-money"],
	boolean: ["type", "description", "x-data-class"],
};

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const whole = (v: unknown, at: string): number | null => {
	if (v === undefined) return null;
	if (!Number.isSafeInteger(v)) throw new BadSchema(`${at} is not a whole number`);
	return v as number;
};
function dataClass(raw: Record<string, unknown>, at: string): DataClass {
	const dc = raw["x-data-class"];
	if (dc === undefined) throw new BadSchema(`${at} names no data class: every field states x-data-class, one of ${DATA_CLASSES.join(", ")}`);
	if (!DATA_CLASSES.includes(dc as DataClass)) throw new BadSchema(`${at}.x-data-class must be one of ${DATA_CLASSES.join(", ")}`);
	return dc as DataClass;
}
function money(raw: Record<string, unknown>, at: string): boolean {
	const m = raw["x-money"];
	if (m === undefined) throw new BadSchema(`${at} does not say whether it is money: every integer and string states x-money true or false`);
	if (typeof m !== "boolean") throw new BadSchema(`${at}.x-money is true or false`);
	return m;
}

function pattern(source: string, at: string): RegExp {
	try {
		return new RegExp(source, "u");
	} catch {
		throw new BadSchema(`${at}.pattern is not a regular expression`);
	}
}

export function parseSchema(raw: unknown, at = "schema"): Schema {
	if (!isObj(raw)) throw new BadSchema(`${at} is not an object`);
	const type = raw.type as Schema["type"];
	if (typeof type !== "string" || !Object.hasOwn(KEYWORDS, type)) throw new BadSchema(`${at}.type must be one of ${Object.keys(KEYWORDS).join(", ")}`);
	for (const k of Object.keys(raw)) if (!KEYWORDS[type].includes(k)) throw new BadSchema(`${at}: ${k} is not in the task-type schema subset for ${type}`);
	switch (type) {
		case "object": {
			if (raw.additionalProperties !== false) throw new BadSchema(`${at} must set additionalProperties: false`);
			if (!isObj(raw.properties)) throw new BadSchema(`${at}.properties is not an object`);
			const properties = Object.fromEntries(Object.entries(raw.properties).map(([k, v]) => [k, parseSchema(v, `${at}.${k}`)]));
			const required = raw.required ?? [];
			if (!Array.isArray(required) || required.some((r) => typeof r !== "string" || !Object.hasOwn(properties, r))) throw new BadSchema(`${at}.required names a property it does not define`);
			return { type, properties, required: required as string[] };
		}
		case "array":
			return { type, items: parseSchema(raw.items, `${at}[]`), maxItems: whole(raw.maxItems, `${at}.maxItems`) };
		case "string": {
			if (raw.enum !== undefined && (!Array.isArray(raw.enum) || !raw.enum.length || raw.enum.some((e) => typeof e !== "string"))) throw new BadSchema(`${at}.enum is not a list of strings`);
			if (raw.pattern !== undefined && typeof raw.pattern !== "string") throw new BadSchema(`${at}.pattern is not a string`);
			return { type, enum: (raw.enum as string[] | undefined) ?? null, pattern: raw.pattern === undefined ? null : pattern(raw.pattern as string, at), maxLength: whole(raw.maxLength, `${at}.maxLength`), money: money(raw, at), dataClass: dataClass(raw, at) };
		}
		case "integer":
			return { type, minimum: whole(raw.minimum, `${at}.minimum`), maximum: whole(raw.maximum, `${at}.maximum`), money: money(raw, at), dataClass: dataClass(raw, at) };
		case "boolean":
			return { type, dataClass: dataClass(raw, at) };
	}
}

// Every way the value breaks the schema, as paths. Empty when it conforms. Keys are the value's and the schema's own,
// so a key such as `constructor` or `__proto__` is checked like any other.
export function validate(s: Schema, v: unknown, at = "$"): string[] {
	switch (s.type) {
		case "object": {
			if (!isObj(v)) return [`${at} is not an object`];
			const out = s.required.filter((k) => !Object.hasOwn(v, k)).map((k) => `${at}.${k} is missing`);
			for (const [k, x] of Object.entries(v)) out.push(...(Object.hasOwn(s.properties, k) ? validate(s.properties[k]!, x, `${at}.${k}`) : [`${at}.${k} is not allowed`]));
			return out;
		}
		case "array":
			if (!Array.isArray(v)) return [`${at} is not a list`];
			return [...(s.maxItems !== null && v.length > s.maxItems ? [`${at} has more than ${s.maxItems} items`] : []), ...v.flatMap((x, i) => validate(s.items, x, `${at}[${i}]`))];
		case "string":
			if (typeof v !== "string") return [`${at} is not a string`];
			if (s.enum && !s.enum.includes(v)) return [`${at} is not one of ${s.enum.join(", ")}`];
			if (s.pattern && !s.pattern.test(v)) return [`${at} does not match its pattern`];
			return s.maxLength !== null && v.length > s.maxLength ? [`${at} is longer than ${s.maxLength}`] : [];
		case "integer":
			if (!Number.isSafeInteger(v)) return [`${at} is not a whole number`];
			if (s.minimum !== null && (v as number) < s.minimum) return [`${at} is below ${s.minimum}`];
			return s.maximum !== null && (v as number) > s.maximum ? [`${at} is above ${s.maximum}`] : [];
		case "boolean":
			return typeof v === "boolean" ? [] : [`${at} is not true or false`];
	}
}

// The data classes a schema's fields hold, and whether any field is an amount of money.
export function holds(s: Schema): { dataClasses: Set<DataClass>; money: boolean } {
	if (s.type === "object" || s.type === "array") {
		const out = { dataClasses: new Set<DataClass>(), money: false };
		for (const k of s.type === "object" ? Object.values(s.properties) : [s.items]) {
			const h = holds(k);
			for (const d of h.dataClasses) out.dataClasses.add(d);
			out.money ||= h.money;
		}
		return out;
	}
	return { dataClasses: new Set([s.dataClass]), money: s.type !== "boolean" && s.money };
}
