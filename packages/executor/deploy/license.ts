// The dependency license check CI runs on every pull request (build plan PR-12e, gate G-78,
// docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses). Its input is `pnpm licenses list --json`: each
// license with the packages and versions under it. A dependency passes when its license expression is satisfied by
// `provisioning.open_source_allowed` under the shared expression rule in packages/core/provisioning/license.ts, or when a
// decided compliance case allows that name and version. Anything else, an unknown license included, fails CI.
//   OFFICE_LICENSES_ALLOWED=MIT,ISC OFFICE_LICENSE_EXCEPTIONS='["pkg@1.0.0"]' node license.ts licenses.json
import { readFileSync } from "node:fs";
import { allowedLicense } from "../../core/provisioning/license.ts";

export type Listed = Readonly<Record<string, readonly { name: string; versions: readonly string[] }[]>>;
export type Finding = { dependency: string; license: string };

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
	const file = process.argv[2];
	if (!file) {
		process.stderr.write("license: names no licenses.json\n");
		process.exit(2);
	}
	const { allowed, exceptions } = licenseInputs(process.env);
	const found = checkLicenses(JSON.parse(readFileSync(file, "utf8")), allowed, exceptions);
	for (const f of found) process.stdout.write(`refused: ${f.dependency} is under ${f.license}, outside provisioning.open_source_allowed, and no decided compliance case allows it\n`);
	process.stdout.write(found.length ? `${found.length} dependencies need a compliance case\n` : "ok: every dependency's license is allowed\n");
	process.exit(found.length ? 1 : 0);
}
