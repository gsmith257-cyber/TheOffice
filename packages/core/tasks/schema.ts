// The JSON Schema subset task-type files use for their input and output (docs/spec/14-operating-loop.md#task-types).
// parseSchema refuses any keyword outside the subset, so a schema can never ask for a check this validator would
// silently skip. Two annotations say what a field holds: `x-data-class` names its data class, and `x-money: true` marks
// an amount in cents. Whether a task type touches money or customer data comes from these (G-35).
import { DATA_CLASSES, type DataClass } from "../authority/kinds.ts";

export type Schema =
	| { type: "object"; properties: Readonly<Record<string, Schema>>; required: readonly string[]; dataClass: DataClass | null }
	| { type: "array"; items: Schema; maxItems: number | null; dataClass: DataClass | null }
	| { type: "string"; enum: readonly string[] | null; pattern: RegExp | null; maxLength: number | null; dataClass: DataClass | null }
	| { type: "integer"; minimum: number | null; maximum: number | null; money: boolean; dataClass: DataClass | null }
	| { type: "boolean"; dataClass: DataClass | null };

export class BadSchema extends Error {}

const KEYWORDS: Record<Schema["type"], readonly string[]> = {
	object: ["type", "properties", "required", "additionalProperties", "description", "x-data-class"],
	array: ["type", "items", "maxItems", "description", "x-data-class"],
	string: ["type", "enum", "pattern", "maxLength", "description", "x-data-class"],
	integer: ["type", "minimum", "maximum", "description", "x-money", "x-data-class"],
	boolean: ["type", "description", "x-data-class"],
};

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const whole = (v: unknown, at: string): number | null => {
	if (v === undefined) return null;
	if (!Number.isSafeInteger(v)) throw new BadSchema(`${at} is not a whole number`);
	return v as number;
};

export function parseSchema(raw: unknown, at = "schema"): Schema {
	if (!isObj(raw)) throw new BadSchema(`${at} is not an object`);
	const type = raw.type as Schema["type"];
	if (!(type in KEYWORDS)) throw new BadSchema(`${at}.type must be one of ${Object.keys(KEYWORDS).join(", ")}`);
	for (const k of Object.keys(raw)) if (!KEYWORDS[type].includes(k)) throw new BadSchema(`${at}: ${k} is not in the task-type schema subset for ${type}`);
	const dc = raw["x-data-class"];
	if (dc !== undefined && !DATA_CLASSES.includes(dc as DataClass)) throw new BadSchema(`${at}.x-data-class must be one of ${DATA_CLASSES.join(", ")}`);
	const dataClass = (dc as DataClass | undefined) ?? null;
	switch (type) {
		case "object": {
			if (raw.additionalProperties !== false) throw new BadSchema(`${at} must set additionalProperties: false`);
			if (!isObj(raw.properties)) throw new BadSchema(`${at}.properties is not an object`);
			const properties = Object.fromEntries(Object.entries(raw.properties).map(([k, v]) => [k, parseSchema(v, `${at}.${k}`)]));
			const required = raw.required ?? [];
			if (!Array.isArray(required) || required.some((r) => typeof r !== "string" || !(r in properties))) throw new BadSchema(`${at}.required names a property it does not define`);
			return { type, properties, required: required as string[], dataClass };
		}
		case "array":
			return { type, items: parseSchema(raw.items, `${at}[]`), maxItems: whole(raw.maxItems, `${at}.maxItems`), dataClass };
		case "string": {
			if (raw.enum !== undefined && (!Array.isArray(raw.enum) || !raw.enum.length || raw.enum.some((e) => typeof e !== "string"))) throw new BadSchema(`${at}.enum is not a list of strings`);
			if (raw.pattern !== undefined && typeof raw.pattern !== "string") throw new BadSchema(`${at}.pattern is not a string`);
			return { type, enum: (raw.enum as string[] | undefined) ?? null, pattern: raw.pattern === undefined ? null : new RegExp(raw.pattern as string, "u"), maxLength: whole(raw.maxLength, `${at}.maxLength`), dataClass };
		}
		case "integer": {
			if (raw["x-money"] !== undefined && raw["x-money"] !== true) throw new BadSchema(`${at}.x-money is true or absent`);
			return { type, minimum: whole(raw.minimum, `${at}.minimum`), maximum: whole(raw.maximum, `${at}.maximum`), money: raw["x-money"] === true, dataClass };
		}
		case "boolean":
			return { type, dataClass };
	}
}

// Every way the value breaks the schema, as paths. Empty when it conforms.
export function validate(s: Schema, v: unknown, at = "$"): string[] {
	switch (s.type) {
		case "object": {
			if (!isObj(v)) return [`${at} is not an object`];
			const out = s.required.filter((k) => !(k in v)).map((k) => `${at}.${k} is missing`);
			for (const [k, x] of Object.entries(v)) {
				const p = s.properties[k];
				out.push(...(p ? validate(p, x, `${at}.${k}`) : [`${at}.${k} is not allowed`]));
			}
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

// The data classes a schema's fields declare, and whether any field is an amount of money.
export function holds(s: Schema): { dataClasses: Set<DataClass>; money: boolean } {
	const out = { dataClasses: new Set<DataClass>(s.dataClass ? [s.dataClass] : []), money: s.type === "integer" && s.money };
	const kids = s.type === "object" ? Object.values(s.properties) : s.type === "array" ? [s.items] : [];
	for (const k of kids) {
		const h = holds(k);
		for (const d of h.dataClasses) out.dataClasses.add(d);
		out.money ||= h.money;
	}
	return out;
}
