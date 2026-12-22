// The account read (lead decisions L69 and L82, D1 a): the one read a connector manifest may name to show that an
// account exists at its provider. control verifies an owner exception's account through it, by the executor's
// /verify/account, before the exception's step is done, and a plan whose owner exception names a provider with no
// such read is refused (`no_account_reader`, spec/provisioning/plan.ts).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parseManifest } from "./manifest.ts";

export const ACCOUNT_READ = "account.read";

// What the executor's /verify/account answers (lead decision L82's frozen port): the account its provider named, or
// why it named none.
export type Account = { provider: string; id: string; merchant?: string; checkout_domain?: string; payment_ref?: string };
export type AccountVerified = { ok: true; account: Account } | { ok: false; reason: "no_reader" | "not_found" | "executor_unavailable" };

// Every manifest the executor runs: the connector registry's, one per provider folder, and the executor's own Resource
// Manager manifests beside its infra code, the company subscription's among them.
const DIRS = [new URL("../../connectors/", import.meta.url), new URL("../../executor/infra/", import.meta.url)];
const files = (): URL[] =>
	DIRS.flatMap((dir) =>
		readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
			const f = d.isDirectory() ? new URL(`${d.name}/manifest.json`, dir) : d.name.endsWith(".json") ? new URL(d.name, dir) : null;
			return f && existsSync(f) ? [f] : [];
		}),
	);

// Every manifest as its file holds it.
export const manifests = (): { provider: string }[] => files().map((f) => JSON.parse(readFileSync(f, "utf8")));
// The manifest of a provider's connector, or undefined when no connector exists for it.
export const manifestFor = (provider: string): unknown => manifests().find((m) => m.provider === provider);

// The providers whose manifest names an account read, sorted. A manifest that does not parse throws, naming its file.
export function accountReaders(): string[] {
	const out = new Set<string>();
	for (const f of files()) {
		const m = parseManifest(JSON.parse(readFileSync(f, "utf8")));
		if (!m.ok) throw new Error(`${f.pathname}: ${m.errors.join("; ")}`);
		if (m.value.operations[ACCOUNT_READ]) out.add(m.value.provider);
	}
	return [...out].sort();
}
