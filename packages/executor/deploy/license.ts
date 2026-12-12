// The dependency license check CI runs on every pull request (build plan PR-12e, gate G-78,
// docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses). Its input is `pnpm licenses list --json`: each
// license with the packages and versions under it. A dependency passes when its license expression is satisfied by
// `provisioning.open_source_allowed` (an OR needs one allowed side, an AND both), or when a decided compliance case
// allows that name and version. Anything else, an unknown license included, fails CI.
//   OFFICE_LICENSES_ALLOWED=MIT,ISC OFFICE_LICENSE_EXCEPTIONS='["pkg@1.0.0"]' node license.ts licenses.json
import { readFileSync } from "node:fs";

export type Listed = Readonly<Record<string, readonly { name: string; versions: readonly string[] }[]>>;
export type Finding = { dependency: string; license: string };

// The license exceptions an allowed license may carry with WITH. None yet: an exception changes the license's terms, so
// one joins this list only by an owner decision, and until then `X WITH Y` fails CI unless a compliance case allows it.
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

export function checkLicenses(listed: Listed, allowed: readonly string[], exceptions: readonly string[]): Finding[] {
	const out: Finding[] = [];
	for (const [license, pkgs] of Object.entries(listed)) {
		if (allowedLicense(license, allowed)) continue;
		for (const p of pkgs)
			for (const v of p.versions) {
				const dependency = `${p.name}@${v}`;
				if (!exceptions.includes(dependency)) out.push({ dependency, license });
			}
	}
	return out.sort((a, b) => (a.dependency < b.dependency ? -1 : 1));
}

// The check's two inputs from the project variables the executor sets, as CI hands them to the job's environment. The
// exceptions are a JSON list of name@version strings, as setExceptions writes them; anything else fails the check.
export const licenseInputs = (env: Readonly<Record<string, string | undefined>>): { allowed: string[]; exceptions: string[] } => {
	const exceptions: unknown = JSON.parse(env.OFFICE_LICENSE_EXCEPTIONS || "[]");
	if (!Array.isArray(exceptions) || !exceptions.every((e) => typeof e === "string")) throw new Error(`OFFICE_LICENSE_EXCEPTIONS is not a JSON list of name@version strings: ${JSON.stringify(exceptions)}`);
	return { allowed: (env.OFFICE_LICENSES_ALLOWED ?? "").split(",").map((s) => s.trim()).filter(Boolean), exceptions };
};

if (import.meta.main) {
	const { allowed, exceptions } = licenseInputs(process.env);
	const found = checkLicenses(JSON.parse(readFileSync(process.argv[2]!, "utf8")), allowed, exceptions);
	for (const f of found) process.stdout.write(`refused: ${f.dependency} is under ${f.license}, outside provisioning.open_source_allowed, and no decided compliance case allows it\n`);
	process.stdout.write(found.length ? `${found.length} dependencies need a compliance case\n` : "ok: every dependency's license is allowed\n");
	process.exit(found.length ? 1 : 0);
}
