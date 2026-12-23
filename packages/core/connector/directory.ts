// The account directory (docs/spec/07-security.md#provider-accounts-belong-to-the-owner): what the owner last said of
// each account at a provider. Only the owner's console command writes it, and it alone gives a manifest its
// owner_recoverable_verified_at: a committed manifest carries null. The executor reads a connector's manifest through it
// at load, and control reads a pitch partner's.
//
// A row with no business is the owner's login at the provider, which every account there is under. A business's own row
// speaks for its account alone.
import type { Instant } from "../treasury/keys.ts";

export type DirectoryRow = { provider: string; business: string | null; recoverable: boolean; confirmed_at: Instant | Date; renews_on: string | null };
// The latest row of each account of entity $1.
export const DIRECTORY =
	"select distinct on (provider, business) provider, business, recoverable, confirmed_at, to_char(renews_on, 'YYYY-MM-DD') as renews_on from account_directory where entity = $1 order by provider, business, seq desc";

// The row that speaks for this business's account at the provider, or for the login when no business has one yet. A lost
// login loses every account under it.
export function standing(rows: readonly DirectoryRow[], provider: string, business: string | null): DirectoryRow | undefined {
	const at = (b: string | null) => rows.find((r) => r.provider === provider && r.business === b);
	const login = at(null);
	return login?.recoverable === false || business === null ? login : (at(business) ?? login);
}

// The manifest with the date the directory gives its account. With no row, the manifest keeps its own.
export function recorded(manifest: unknown, rows: readonly DirectoryRow[], business: string | null): unknown {
	const m = manifest as { provider?: string; account?: object } | undefined;
	const row = m?.account && standing(rows, String(m.provider), business);
	return row ? { ...m, account: { ...m.account, owner_recoverable_verified_at: row.recoverable ? new Date(row.confirmed_at).toISOString() : null } } : manifest;
}
