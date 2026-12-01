// The executor's start check (G-26): a credential tagged for another environment, or a live-mode key in a
// development executor, stops the process before it loads a connector. It prints the reference, never the secret.
//   OFFICE_ENV=development EXECUTOR_CREDENTIALS=<file of Credential[]> node packages/executor/start.ts
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ENVIRONMENTS, type Environment } from "../core/connector/manifest.ts";
import { type Credential, credentialProblem } from "./credential.ts";

export function startProblems(environment: string | undefined, credentials: readonly Credential[]): string[] {
	if (!(ENVIRONMENTS as readonly unknown[]).includes(environment)) return [`OFFICE_ENV must be one of ${ENVIRONMENTS.join(", ")}`];
	return credentials.map((c) => credentialProblem(c, environment as Environment)).filter((p): p is string => p !== null);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const file = process.env.EXECUTOR_CREDENTIALS;
	const credentials: Credential[] = file ? JSON.parse(readFileSync(file, "utf8")) : [];
	const problems = startProblems(process.env.OFFICE_ENV, credentials);
	for (const p of problems) console.error(`executor: ${p}`);
	process.exit(problems.length ? 1 : 0);
}
