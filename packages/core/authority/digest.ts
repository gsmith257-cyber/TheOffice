// An action's digest: the SHA-256 of its canonical JSON (docs/spec/04-authority.md#approval-binds-the-whole-action).
// Canonical JSON sorts keys by code point, has no whitespace and holds safe integers only, as the database's
// canonical_json() does, so Postgres recomputes the same digest from the stored action.
import { createHash } from "node:crypto";
import { canonical } from "../treasury/signed-policy.ts";
import type { Action } from "./action.ts";

declare const digestBrand: unique symbol;
export type Digest = string & { readonly [digestBrand]: true };

export const isDigest = (v: unknown): v is Digest => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

export function digestOf(action: Action): Digest {
	return createHash("sha256").update(canonical(action), "utf8").digest("hex") as Digest;
}

export { canonical };
