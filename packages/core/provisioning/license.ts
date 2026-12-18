// The one rule for a license expression against `provisioning.open_source_allowed` (docs/spec/18-venture-infrastructure.md#policy):
// venture CI's license job (packages/executor/deploy/license.ts, G-78) and the library's licenses (packages/control/library,
// G-82) both read an expression with it, so a dependency that passes CI is not refused at library submit.

// The license exceptions an allowed license may carry with WITH. None yet: an exception changes the license's terms, so
// one joins this list only by an owner decision, and until then `X WITH Y` needs a compliance case.
export const ALLOWED_EXCEPTIONS: readonly string[] = [];

// An SPDX license expression (SPDX 2.3 Annex D) against the allowed list: OR binds looser than AND, AND looser than
// WITH, parentheses nest, and identifiers match without regard to case while the operators are upper case. An OR needs
// one allowed side and an AND both; `id WITH exception` needs both on their lists. Anything that does not parse, an
// empty expression included, is refused.
export function allowedLicense(expr: string, allowed: readonly string[], exceptions: readonly string[] = ALLOWED_EXCEPTIONS): boolean {
	const tokens = expr.match(/\(|\)|[^\s()]+/g) ?? [];
	const has = (list: readonly string[], id: string) => list.some((x) => x.toLowerCase() === id.toLowerCase());
	const word = (t: string | undefined): t is string => t !== undefined && !["(", ")", "AND", "OR", "WITH"].includes(t);
	let i = 0;
	const term = (): boolean | null => {
		if (tokens[i] === "(") {
			i++;
			const inner = or();
			return inner !== null && tokens[i++] === ")" ? inner : null;
		}
		const id = tokens[i++];
		if (!word(id)) return null;
		if (tokens[i] !== "WITH") return has(allowed, id);
		const exception = tokens[++i];
		i++;
		return word(exception) ? has(allowed, id) && has(exceptions, exception) : null;
	};
	const chain = (op: "AND" | "OR", next: () => boolean | null): boolean | null => {
		const sides = [next()];
		while (tokens[i] === op) {
			i++;
			sides.push(next());
		}
		return sides.includes(null) ? null : op === "AND" ? sides.every(Boolean) : sides.some(Boolean);
	};
	const and = () => chain("AND", term);
	const or = () => chain("OR", and);
	const result = or();
	return result === true && i === tokens.length;
}
