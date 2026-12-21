// Gate G-26 at the executor: it refuses a credential tagged for another environment, and a live-mode key in
// development, which uses provider test modes only (docs/spec/07-security.md#trust-boundaries).
import type { Environment } from "../core/connector/manifest.ts";

// A secret as the vault returns it, with the environment its scope belongs to. It stays in executor memory.
export type Credential = { ref: string; environment: Environment; secret: string };

// Live-mode key shapes: Stripe's `sk_live_`, `rk_live_` and `pk_live_` keys, and any key that says `live` the same way,
// and a Mercury token of a real account, whose sandbox twin says `mercury_sandbox_`.
const LIVE_KEY = /^(?:[a-z]{2,4}_live_|(?:secret-token:)?mercury_production_)/;

// Why the executor may not hold this credential. The message names the reference, never the secret.
export function credentialProblem(c: Credential, environment: Environment): string | null {
	if (c.environment !== environment) return `${c.ref} is tagged for ${c.environment}, and this executor runs in ${environment}`;
	if (environment === "development" && LIVE_KEY.test(c.secret)) return `${c.ref} is a live-mode key, and development uses test modes only`;
	return null;
}
