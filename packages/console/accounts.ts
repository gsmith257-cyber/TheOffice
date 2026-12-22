// The Accounts page (docs/spec/07-security.md#provider-accounts-belong-to-the-owner, L127): each provider the company has
// a login at, whether the owner said it can be recovered, and the forms that say so. Until they do, no connector at the
// provider goes live and no venture that needs it is incubated.
import type { AccountView, Standing } from "../control/authority/accounts.ts";
import { csrfField, type Html, h, when } from "./page.ts";

const NAME: Record<string, string> = { azure: "Microsoft Azure", gitlab: "GitLab", "m365-mail": "Microsoft 365", mercury: "Mercury", sendgrid: "SendGrid", stripe: "Stripe" };
export const named = (provider: string) => NAME[provider] ?? provider;

// The banner after the owner's word on a login, or on one business's account.
export const recorded = (provider: string, own: boolean, recoverable: boolean) =>
	recoverable ? `Recorded: you can recover the ${named(provider)} ${own ? "account" : "login"}.` : `Recorded: the ${named(provider)} ${own ? "account" : "login"} is lost to you. The executor holds every call through it.`;

const said = (s: Standing): Html =>
	s.state === "waiting"
		? h`<span class="pill warn">Not confirmed</span>`
		: h`<span class="pill${s.state === "lost" ? " warn" : ""}">${s.state === "lost" ? "Lost" : "Recoverable"}</span> <span class="sub">said ${when(s.said_at as string)}${s.renews_on ? `, renews ${s.renews_on}` : ""}</span>`;

const form = (a: AccountView, business: { id: string; name: string } | null, state: Standing["state"], csrf: string): Html => {
	const what = business ? `${business.name}'s ${named(a.provider)} account` : `the ${named(a.provider)} login`;
	return h`<form method="post" action="/accounts/confirm" class="account">${csrfField(csrf)}<input type="hidden" name="provider" value="${a.provider}"><input type="hidden" name="business" value="${business?.id ?? ""}">
${business ? null : h`<label>Renews on, if it does <input type="date" name="renews_on" value="${a.renews_on ?? ""}"></label>`}
<button name="outcome" value="recoverable"${state === "waiting" && !business ? h` class="primary"` : null} aria-label="I can recover ${what}">${state === "recoverable" ? "Confirm again" : "I can recover it"}</button>${state === "lost" ? null : h` <button name="outcome" value="lost" aria-label="I can no longer recover ${what}">I can no longer recover it</button>`}</form>`;
};

const account = (a: AccountView, csrf: string): Html => h`<section class="panel" id="${a.provider}" aria-labelledby="account-${a.provider}"><h2 id="account-${a.provider}">${named(a.provider)}</h2>
<p>${said(a)}</p>
<dl class="item"><div><dt>Account</dt><dd>${a.vendor}</dd></div><div><dt>Login</dt><dd>${a.owner_login}</dd></div><div><dt>Recovery</dt><dd>${a.recovery_email}</dd></div></dl>
${form(a, null, a.state, csrf)}
${a.businesses.length ? h`<div class="table-wrap"><table class="logins"><thead><tr><th scope="col">Business with an account here</th><th scope="col">Its account</th><th scope="col"><span class="sr">Change</span></th></tr></thead><tbody>${a.businesses.map((b) => h`<tr><td>${b.name}</td><td>${said(b)}</td><td class="act">${a.state === "lost" ? null : form(a, b, b.state, csrf)}</td></tr>`)}</tbody></table></div>` : null}</section>`;

export function accountsPage(accounts: AccountView[] | null, csrf: string): Html {
	if (!accounts) return h`<p class="empty">No account directory is wired to this console.</p>`;
	const waiting = accounts.filter((a) => a.state !== "recoverable").length;
	return h`<p>${waiting ? `${waiting} of ${accounts.length} logins ${waiting === 1 ? "waits" : "wait"} on you.` : "You confirmed every login."} Confirm one once you can sign in to it, with multi-factor sign-in on, and its recovery address is one that no agent can read.</p>
<p class="meta">Until then no connector at that provider goes live, and no venture that needs it starts. If you lose a login, say so here: the executor then holds every call through it.</p>
${accounts.map((a) => account(a, csrf))}`;
}

// What the Approvals page says of the logins that wait on the owner.
export function waitingAccounts(accounts: AccountView[]): Html | null {
	const waiting = accounts.filter((a) => a.state !== "recoverable");
	return waiting.length ? h`<p class="warn"><a href="/accounts">Confirm that you can recover ${waiting.length === 1 ? `the ${named(waiting[0]?.provider ?? "")} login` : `${waiting.length} provider logins`}</a>. No connector goes live at a provider until you do.</p>` : null;
}
