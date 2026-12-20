// The account verify behind control's provisioning (lead decisions L69 and L82, D1 a; docs/spec/07-security.md): an
// owner exception's step is done only once the account the owner made answers at its provider. The executor reads it
// with the manifest's account read (packages/core/connector/account.ts), through the provider's own path: the company
// subscription under the executor's managed identity, and a business's account through that business's connector,
// whose call is recorded before it is sent (G-70). The answer names the account, never a credential.
import { ACCOUNT_READ, type Account, type AccountVerified as Verified } from "../core/connector/account.ts";
import type { BusinessId } from "../core/ids.ts";
import type { Call } from "./connector.ts";

// Where one provider's account read goes: its send, and the path parameters the read needs, such as a business's
// mailbox. `undefined` from send means the connector answered nothing.
export type AccountSource = { send: (c: Call) => Promise<unknown>; params: Readonly<Record<string, string>> };

type Named = Omit<Account, "provider">;
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
// How each provider's account read names the account, and the merchant the vendor registry records for it. An answer
// that names no account is not_found.
const ACCOUNTS: Readonly<Record<string, (answer: unknown, params: Readonly<Record<string, string>>) => Named | null>> = {
	// GET /subscriptions: the first enabled subscription the identity can read.
	azure: (a) => {
		const s = ((a as { value?: unknown } | null)?.value as { subscriptionId?: unknown; state?: unknown }[] | undefined)?.find((x) => x?.state === "Enabled" && str(x.subscriptionId));
		return s ? { id: str(s.subscriptionId)!, merchant: "Microsoft Azure" } : null;
	},
	// GET /v1/account: the account the connector's restricted key belongs to.
	stripe: (a) => ((id) => (id?.startsWith("acct_") ? { id, merchant: "Stripe" } : null))(str((a as { id?: unknown } | null)?.id)),
	// GET /v3/user/username: the user the API key belongs to.
	sendgrid: (a) => ((id) => (id ? { id, merchant: "Twilio SendGrid" } : null))(((u) => (typeof u === "number" ? String(u) : str(u)))((a as { user_id?: unknown } | null)?.user_id)),
	// GET /v1.0/users/{mailbox}/mailFolders/inbox: the business's mailbox answers its inbox to the business's own app.
	"m365-mail": (a, p) => (str((a as { id?: unknown } | null)?.id) && str(p.mailbox) ? { id: p.mailbox!, merchant: "Microsoft 365" } : null),
};

// A provider's error answer that says the account or its credential is not there.
const absent = (e: unknown): boolean => [401, 403, 404].includes(Number((e as { status?: unknown } | null)?.status));

// `source` answers where the provider's account read goes for the business, "no_reader" when no manifest the executor
// loads names one, or null when the business has no account there the executor can reach, such as no connector.
export function accountVerifier(source: (provider: string, business: BusinessId | null) => Promise<AccountSource | "no_reader" | null>) {
	return async (x: { provider: string; business: BusinessId | null }): Promise<Verified> => {
		const name = Object.hasOwn(ACCOUNTS, x.provider) ? ACCOUNTS[x.provider]! : null;
		const src = name ? await source(x.provider, x.business) : "no_reader";
		if (src === "no_reader" || !name) return { ok: false, reason: "no_reader" };
		if (!src) return { ok: false, reason: "not_found" };
		let answer: unknown;
		try {
			answer = await src.send({ operation: ACCOUNT_READ, params: src.params, query: {}, body: null, key: null });
		} catch (e) {
			if (absent(e)) return { ok: false, reason: "not_found" };
			throw e;
		}
		const account = answer === undefined ? null : name(answer, src.params);
		return account ? { ok: true, account: { provider: x.provider, ...account } } : { ok: false, reason: "not_found" };
	};
}
