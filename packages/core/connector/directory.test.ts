// The account directory's rule (docs/spec/07-security.md#provider-accounts-belong-to-the-owner): which row speaks for an
// account, and what a manifest carries for it. Every manifest as committed carries no date and is the production one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { manifests } from "./account.ts";
import { type DirectoryRow, recorded, standing } from "./directory.ts";

const AT = "2026-12-20T10:00:00.000Z";
const row = (business: string | null, recoverable: boolean, provider = "stripe"): DirectoryRow => ({ provider, business, recoverable, confirmed_at: new Date(AT), renews_on: null });
const stripe = { provider: "stripe", account: { owner_login: "x", owner_recoverable_verified_at: null as string | null } };
const date = (m: unknown) => (m as typeof stripe).account.owner_recoverable_verified_at;

test("G-24: a confirmed login speaks for every business's account under it, a business's own row for its account alone, and a lost login loses them all", () => {
	assert.equal(date(recorded(stripe, [], "biz_a")), null, "no row, no date");
	assert.equal(date(recorded(stripe, [row(null, true)], "biz_a")), AT, "the login's");
	assert.equal(date(recorded(stripe, [row(null, true)], null)), AT, "for a venture with no account yet");
	assert.equal(date(recorded(stripe, [row(null, true, "sendgrid")], "biz_a")), null, "another provider's row");
	const own = [row(null, true), row("biz_a", false)];
	assert.equal(date(recorded(stripe, own, "biz_a")), null, "the business lost its own account");
	assert.equal(date(recorded(stripe, own, "biz_b")), AT, "another business's stands");
	assert.equal(date(recorded(stripe, [row("biz_a", true)], null)), null, "one business's account says nothing of the login");
	assert.equal(date(recorded(stripe, [row(null, false), row("biz_a", true)], "biz_a")), null, "a lost login");
	assert.equal(standing([row(null, true)], "stripe", "biz_a")?.business, null);
	assert.equal(date(recorded({ ...stripe, account: { ...stripe.account, owner_recoverable_verified_at: AT } }, [row(null, false)], null)), null, "the owner's word replaces a manifest's own date");
	assert.equal(recorded(undefined, [row(null, true)], null), undefined);
});

test("G-24: every committed manifest leaves the recovery date to the owner's command, and is tagged production", () => {
	const all = manifests() as { provider: string; environment: string; account: { owner_recoverable_verified_at: unknown } }[];
	assert.ok(all.length > 5);
	for (const m of all) assert.deepEqual([m.provider, m.account.owner_recoverable_verified_at, m.environment], [m.provider, null, "production"]);
});
