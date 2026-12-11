// The dependency license check CI runs on every pull request (build plan PR-12e, gate G-78,
// docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses). Its input is `pnpm licenses list --json`: each
// license with the packages and versions under it. A dependency passes when its license expression is satisfied by
// `provisioning.open_source_allowed` (an OR needs one allowed side, an AND both), or when a decided compliance case
// allows that name and version. Anything else, an unknown license included, fails CI.
//   OFFICE_LICENSES_ALLOWED=MIT,ISC OFFICE_LICENSE_EXCEPTIONS='["pkg@1.0.0"]' node license.ts licenses.json
import { readFileSync } from "node:fs";

export type Listed = Readonly<Record<string, readonly { name: string; versions: readonly string[] }[]>>;
export type Finding = { dependency: string; license: string };

// An SPDX expression against the allowed list. Parentheses group one level, as package licenses write them.
export function allowedLicense(expr: string, allowed: readonly string[]): boolean {
	const e = expr.trim().replace(/^\((.*)\)$/, "$1").trim();
	if (!e) return false;
	const or = e.split(/\s+OR\s+/);
	if (or.length > 1) return or.some((x) => allowedLicense(x, allowed));
	const and = e.split(/\s+AND\s+/);
	if (and.length > 1) return and.every((x) => allowedLicense(x, allowed));
	return allowed.includes(e);
}

export function checkLicenses(listed: Listed, allowed: readonly string[], exceptions: readonly string[]): Finding[] {
	const out: Finding[] = [];
	for (const [license, pkgs] of Object.entries(listed))
		for (const p of pkgs)
			for (const v of p.versions) {
				const dependency = `${p.name}@${v}`;
				if (!allowedLicense(license, allowed) && !exceptions.includes(dependency)) out.push({ dependency, license });
			}
	return out.sort((a, b) => (a.dependency < b.dependency ? -1 : 1));
}

if (import.meta.main) {
	const allowed = (process.env.OFFICE_LICENSES_ALLOWED ?? "").split(",").map((s) => s.trim()).filter(Boolean);
	const exceptions: string[] = JSON.parse(process.env.OFFICE_LICENSE_EXCEPTIONS || "[]");
	const found = checkLicenses(JSON.parse(readFileSync(process.argv[2]!, "utf8")), allowed, exceptions);
	for (const f of found) process.stdout.write(`refused: ${f.dependency} is under ${f.license}, outside provisioning.open_source_allowed, and no decided compliance case allows it\n`);
	process.stdout.write(found.length ? `${found.length} dependencies need a compliance case\n` : "ok: every dependency's license is allowed\n");
	process.exit(found.length ? 1 : 0);
}
