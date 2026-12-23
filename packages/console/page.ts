// Server-rendered pages. Every value goes through esc(); markup is only the template text below.
import { MICROS_PER_CENT } from "../core/cents.ts";
import type { Derived } from "../core/treasury/treasury.ts";
import { CATEGORIES } from "../core/treasury/policy.ts";
import { OWNER_DECISION_IDS } from "../core/authority/owner-decisions.ts";
import type { StartCheck } from "../control/authority/authority.ts";
import type { Unapproved } from "../control/treasury/treasury.ts";
import type { Preview } from "./preview.ts";
import type { Spend } from "../control/ledger/inference.ts";
import type { CheckName } from "../control/loop/watchdog.ts";
import { type Limit, LIMIT_FIELDS, LIMIT_REASON_MAX, type LimitField, type Limits } from "../core/ventures/capital.ts";
import type { LimitChange } from "../control/ventures/limits.ts";
import { priceOf } from "../control/authority/by-hand.ts";
import type { AlertRow, BatchItem, BusinessRow, Cash, CycleRow, DecisionsRow, InboxRow, KeptOpen, LoopView, HoldRow, StandingRow, StopRow } from "./read.ts";

export type Html = { readonly html: string };
const raw = (html: string): Html => ({ html });
export const esc = (v: unknown) =>
	String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
export function h(strings: TemplateStringsArray, ...values: unknown[]): Html {
	let out = strings[0] ?? "";
	values.forEach((v, i) => {
		const part = Array.isArray(v) ? v.map((x) => (x && typeof x === "object" && "html" in x ? (x as Html).html : esc(x))).join("") : v && typeof v === "object" && "html" in v ? (v as Html).html : v === false || v === null || v === undefined ? "" : esc(v);
		out += part + (strings[i + 1] ?? "");
	});
	return raw(out);
}

export const money = (cents: number) => `${cents < 0 ? "−" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const when = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ") + " UTC";
export const TITLE: Record<string, string> = {
	gm: "GM",
	director: "Director",
	ceo: "CEO",
	owner: "Owner",
	tools: "Tools",
	research: "Research",
	pilot: "Pilot",
	unallocated: "Unallocated",
	control: "Control process",
	audit: "Audit job",
	owner_batch: "Owner's weekly batch",
};
// A role title, a cycle owner or an alert's recipient as the owner reads it: research_lead is "Research lead".
export const role = (t: string) => TITLE[t] ?? `${t.charAt(0).toUpperCase()}${t.slice(1).replaceAll("_", " ")}`;
export const csrfField = (csrf: string) => h`<input type="hidden" name="csrf" value="${csrf}">`;

export type Notice = { kind: "done" | "refused"; text: string };
export type Shell = { title: string; path: string; owner: string; csrf: string; notice: Notice | null; stops: number };
// What the browser needs to ask the owner's passkey for a signature: the relying party and the enrolled credentials.
export type Signer = { rpId: string; credentials: string[] };
const NAV = [
	["/", "Cash"],
	["/statement", "Statement"],
	["/office", "Office"],
	["/approvals", "Approvals"],
	["/results", "Results"],
	["/batch", "Weekly batch"],
	["/loop", "Operating loop"],
	["/task-types", "Task types"],
	["/staffing", "Staffing"],
	["/standing", "Standing authorizations"],
	["/policy", "Policy"],
	["/decisions", "Owner decisions"],
	["/permissions", "Permissions"],
	["/passkey", "Passkey"],
	["/ventures", "Ventures"],
	["/accounts", "Accounts"],
	["/audit", "Audit"],
] as const;

export function layout(s: Shell, body: Html): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(s.title)} · TheOffice console</title><link rel="stylesheet" href="/static/console.css"><script type="module" src="/static/console.js"></script></head>
<body><div class="shell"><nav class="rail" aria-label="Console"><div class="brand">TheOffice</div><ul>${NAV.map(([href, label]) => `<li><a href="${href}"${s.path === href || (href !== "/" && s.path.startsWith(`${href}/`)) ? ' aria-current="page"' : ""}>${label}</a></li>`).join("")}</ul>
<div class="who"><span>${esc(s.owner)}</span><form method="post" action="/signout">${csrfField(s.csrf).html}<button class="link">Sign out</button></form></div></nav>
<main>${s.stops ? `<p class="banner stop" role="status">${s.stops === 1 ? "An owner stop is" : `${s.stops} owner stops are`} in force. <a href="/">Review stops</a></p>` : ""}
${s.notice ? `<p class="banner ${s.notice.kind}" role="status">${esc(s.notice.text)}</p>` : ""}<h1>${esc(s.title)}</h1>${body.html}</main></div></body></html>`;
}

export function signinPage(error: string | null): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · TheOffice console</title><link rel="stylesheet" href="/static/console.css"></head>
<body class="signin"><main><div class="brand">TheOffice</div><h1>Owner console</h1><p>Sign in with the owner's Microsoft Entra account.</p>${error ? `<p class="banner refused" role="alert">Sign-in failed: ${esc(error)}. Try again.</p>` : ""}<a class="button primary" href="/signin">Sign in with Microsoft</a></main></body></html>`;
}

// The signature move: cleared cash as one strip, split into reserve, committed and free.
function strip(d: Derived): Html {
	const total = Math.max(d.cleared, d.reserveTarget + d.obligations, 1);
	const pct = (c: number) => `${((100 * Math.max(c, 0)) / total).toFixed(2)}%`;
	const reserve = Math.min(d.reserveTarget, d.cleared);
	const committed = Math.min(d.obligations, Math.max(d.cleared - reserve, 0));
	return h`<div class="strip" role="img" aria-label="${`Cleared ${money(d.cleared)}: reserve ${money(d.reserveTarget)}, committed ${money(d.obligations)}, free ${money(d.freeCash)}`}">
<span class="reserve" style="--w:${pct(reserve)}"></span><span class="committed" style="--w:${pct(committed)}"></span><span class="free" style="--w:${pct(d.freeCash)}"></span></div>`;
}

function figures(d: Derived): Html {
	return h`<dl class="figures">
<div><dt>Cleared cash</dt><dd data-field="cleared">${money(d.cleared)}</dd></div>
<div class="reserve"><dt>Reserve</dt><dd data-field="reserveTarget">${money(d.reserveTarget)}</dd></div>
<div class="committed"><dt>Committed</dt><dd data-field="obligations">${money(d.obligations)}</dd></div>
<div class="free"><dt>Free cash</dt><dd data-field="freeCash">${money(d.freeCash)}</dd></div>
${d.shortfall > 0 ? h`<div class="short"><dt>Shortfall</dt><dd data-field="shortfall">${money(d.shortfall)}</dd></div>` : ""}</dl>`;
}

function stopForm(csrf: string, label: string, fields: Record<string, string>, danger = true): Html {
	return h`<form method="post" action="/stop" class="inline">${csrfField(csrf)}${Object.entries(fields).map(([k, v]) => h`<input type="hidden" name="${k}" value="${v}">`)}<button class="${danger ? "danger" : ""}">${label}</button></form>`;
}

const ACCOUNT_TROUBLE = { no_credit: "No credit left at its provider", sign_in_refused: "Its provider refuses the key" };
// What agents' sessions on API keys cost this month, against what the owner lets them spend (05's paid inference).
function spendPanel(x: Spend): Html {
	const month = new Date(`${x.month}-01T00:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
	const cap = x.held;
	const warning = cap && !cap.signed_cents ? "The limit is $0.00, so no session starts on an API key." : cap && cap.cap_cents < cap.signed_cents ? `Free cash covers ${money(cap.cap_cents)} of the limit, and no session goes past that.` : null;
	return h`
<section class="panel" aria-labelledby="spend"><h2 id="spend">Agent spend</h2>
<p class="meta">What agent sessions on API keys cost. ${warning ? h`<strong class="warn">${warning}</strong>` : ""}</p>
<dl class="figures">
<div><dt>Spent in ${month}</dt><dd data-field="agentSpend">${money(Math.round(x.spent_micros / MICROS_PER_CENT))}</dd></div>
<div><dt>Running, at most</dt><dd data-field="agentRunning">${money(Math.ceil(x.going_micros / MICROS_PER_CENT))}</dd></div>
<div><dt>Monthly limit</dt><dd data-field="agentCap">${cap ? money(cap.signed_cents) : "Set within a minute"}</dd></div></dl>
<div class="table-wrap"><table><thead><tr><th scope="col">Account</th><th scope="col">Tool</th><th scope="col">Status</th></tr></thead><tbody>
${x.accounts.map((a) => h`<tr><td>${a.id}</td><td>${a.tool}</td><td>${a.trouble ? h`<span class="pill stop">${ACCOUNT_TROUBLE[a.trouble]}</span>` : h`<span class="pill">${a.paused_until ? `Paused until ${when(a.paused_until.toISOString())}` : "Ready"}</span>`}</td></tr>`)}</tbody></table></div>
<p class="meta">To change the limit, set <code>paid_inference_overage_cents_per_month</code> on the <a href="/policy">Policy page</a>.</p></section>`;
}

const RELEASER: Record<string, string> = { compliance: "Compliance releases it once its case is decided", treasury: "The Controller releases it once the difference is explained" };

export function cashPage(c: Cash, stops: StopRow[], holds: HoldRow[], stoppable: readonly string[], csrf: string): Html {
	const d = c.derived;
	const row = (b: BusinessRow) =>
		h`<tr><td>${b.name}</td><td>${b.state.replace("_", " ")}</td><td>${b.stop ? h`<span class="pill stop">Stopped</span>` : h`<span class="pill">Running</span>`}</td>
<td class="act">${b.stop ? h`<form method="post" action="/resume" class="inline">${csrfField(csrf)}<input type="hidden" name="hold" value="${b.stop}"><button>Resume ${b.name}</button></form>` : stopForm(csrf, `Stop ${b.name}`, { scope: "business", business: b.id })}</td></tr>`;
	return h`<section class="panel cash" aria-labelledby="free"><h2 id="free">Free cash <span class="figure" data-field="freeCash">${money(d.freeCash)}</span></h2>
<p class="meta">Policy version ${c.policy.version}. Bank feed as of ${c.feedAsOf ? when(c.feedAsOf) : "never"}. ${c.openSuspense ? h`<strong class="warn">${c.openSuspense} open reconciliation ${c.openSuspense === 1 ? "difference" : "differences"}: commitments and resumes wait.</strong>` : "No open reconciliation differences."}</p>
${strip(d)}${figures(d)}</section>
<section class="panel" aria-labelledby="env"><h2 id="env">Envelopes</h2><table class="num"><thead><tr><th scope="col">Envelope</th><th scope="col">Remaining</th></tr></thead><tbody>
${CATEGORIES.map((k) => h`<tr><td>${TITLE[k]}</td><td data-envelope="${k}">${money(d.envelopes[k])}</td></tr>`)}</tbody></table>
<h3>Approval limits</h3><table class="num"><thead><tr><th scope="col">Approver</th><th scope="col">Up to</th></tr></thead><tbody>
${(["gm", "director", "ceo", "owner"] as const).map((r) => h`<tr><td>${TITLE[r]}</td><td data-limit="${r}">${money(d.limits[r])}</td></tr>`)}</tbody></table></section>${c.spend ? spendPanel(c.spend) : ""}
<section class="panel" aria-labelledby="biz"><h2 id="biz">Businesses</h2>${c.businesses.length ? h`<div class="table-wrap"><table class="businesses"><thead><tr><th scope="col">Business</th><th scope="col">Stage</th><th scope="col">Status</th><th scope="col"><span class="sr">Action</span></th></tr></thead><tbody>${c.businesses.map(row)}</tbody></table></div>` : h`<p class="empty">No businesses yet. A business appears here once the CEO funds one.</p>`}</section>
<section class="panel" aria-labelledby="stops"><h2 id="stops">Owner stops</h2>${stops.length ? h`<ul class="stops">${stops.map((s) => h`<li><span>Stopped: ${s.label}, since ${when(s.placedAt)}</span><form method="post" action="/resume" class="inline">${csrfField(csrf)}<input type="hidden" name="hold" value="${s.hold}"><button aria-label="${`Resume ${s.label}`}">Resume</button></form></li>`)}</ul>` : h`<p class="empty">Nothing is stopped.</p>`}
<p class="meta">A stop refuses every new capability in its scope at once. Resume waits until reconciliation shows no open difference.</p>
${c.businesses.length ? h`<form method="post" action="/stop" class="stop-class">${csrfField(csrf)}<input type="hidden" name="scope" value="action_class"><label>Business<select name="business">${c.businesses.map((b) => h`<option value="${b.id}">${b.name}</option>`)}</select></label><label>Action<select name="kind">${stoppable.map((k) => h`<option>${k}</option>`)}</select></label><button class="danger">Stop this action class</button></form>` : ""}
<div class="stop-wide">${stopForm(csrf, "Stop the entity", { scope: "entity" })} ${stopForm(csrf, "Stop the whole portfolio", { scope: "portfolio" })}</div></section>${holds.length
		? h`
<section class="panel" aria-labelledby="holds"><h2 id="holds">Holds</h2><ul class="stops">${holds.map((x) => h`<li><span>${x.class[0]!.toUpperCase()}${x.class.slice(1)} hold on ${x.label}, since ${when(x.placedAt)}. ${x.class === "audit" ? h`<a href="/audit">Release it on the Audit page</a>` : `${RELEASER[x.class] ?? "It waits on you"}.`}</span>${x.class === "audit" ? "" : h`<form method="post" action="/holds/release" class="inline">${csrfField(csrf)}<input type="hidden" name="hold" value="${x.hold}"><button aria-label="${`Release the ${x.class} hold on ${x.label}`}">Release</button></form>`}</li>`)}</ul>
<p class="meta">A hold refuses every new action it covers. Release one yourself only when its role cannot, for example because the hold also covers a request of theirs.</p></section>`
		: ""}`;
}

// What a request asks for, field by field, so the owner approves what they read. The page shows its kind, business and
// expiry beside it, and leaves out the hashes and row ids that only bind it.
const BINDING = ["kind", "entity", "business", "expires_at", "thread", "contact", "in_pattern"];
const words = (k: string) => k.replace(/_cents$/, "").replace(/_bps$/, "").replaceAll("_", " ");
function saying(k: string, v: unknown): string {
	if (v === null) return "none";
	if (typeof v === "number") return k.endsWith("_cents") ? money(v) : k.endsWith("_bps") ? `${v / 100}%` : String(v);
	if (typeof v === "boolean") return v ? "yes" : "no";
	if (Array.isArray(v)) return v.length ? v.map((x) => saying(k, x)).join("; ") : "none";
	if (typeof v === "object") return shown(v).map(([f, x]) => `${words(f)} ${saying(f, x)}`).join(", ");
	return k.endsWith("_at") ? when(String(v)) : String(v) || "none";
}
const shown = (x: object) => Object.entries(x).filter(([k]) => !BINDING.includes(k) && !k.endsWith("sha256"));
const details = (r: InboxRow): Html => h`<details class="ask-detail"><summary aria-label="${`What the ${r.kind} request asks for`}">What it asks for</summary><dl class="facts">${shown(r.action).map(([k, v]) => h`<div><dt>${words(k)}</dt><dd>${saying(k, v)}</dd></div>`)}</dl>${r.message === null ? "" : h`<p class="sub">The message, as it would be sent:</p><pre class="doc message">${r.message}</pre>`}</details>`;

export function inboxPage(rows: InboxRow[], csrf: string, ms: number): Html {
	const line = (r: InboxRow) => h`<tr id="${r.request}"><td><span class="kind">${r.kind}</span><div class="sub">${r.counterparty ?? ""}</div>${details(r)}</td><td>${r.businessName ?? "entity"}</td><td class="n">${r.amountCents === null ? "" : money(r.amountCents)}</td><td>${r.requester}${r.hop > 1 ? h` <span class="pill">hop ${r.hop}</span>` : ""}</td><td>${when(r.expiresAt)}</td>
<td class="act"><form method="post" action="/approvals/decide" class="inline">${csrfField(csrf)}<input type="hidden" name="request" value="${r.request}"><button name="outcome" value="approved" class="primary" aria-label="${`Approve ${r.kind} from ${r.counterparty ?? "its requester"}`}">Approve</button> <button name="outcome" value="rejected" aria-label="${`Reject ${r.kind} from ${r.counterparty ?? "its requester"}`}">Reject</button></form></td></tr>`;
	return h`<p class="meta">${rows.length} ${rows.length === 1 ? "request waits" : "requests wait"} on the owner, soonest to expire first. Each approval covers the exact request digest shown to control.</p>
${rows.length ? h`<table class="inbox"><thead><tr><th scope="col">Request</th><th scope="col">Business</th><th scope="col" class="n">Amount</th><th scope="col">Requested by</th><th scope="col">Expires</th><th scope="col"><span class="sr">Decide</span></th></tr></thead><tbody>${rows.map(line)}</tbody></table>` : h`<p class="empty">Nothing waits on you. Requests the owner must decide land here.</p>`}
<p class="meta" data-load-ms="${ms}">Loaded in ${ms} ms.</p>`;
}

// `limits` is G-18's panel, below the items, when the console serves the owner-capital limits.
// What an item asks the owner to enter as they clear it, besides their minutes. Each day field starts empty: the owner
// says when, and control refuses a day that cannot be.
const REFEREE: Record<string, string> = { counsel: "Counsel", accountant: "The accountant", owner: "You" };
function asks(x: BatchItem): Html {
	if (x.question) return h`<label class="answer">Your answer, for the ${role(x.question.asked_by)}'s task<textarea name="answer" required maxlength="8000" rows="4"></textarea></label>`;
	if (x.card) return h`<label>The card's monthly limit now, dollars <input name="card_limit" inputmode="decimal" autocomplete="off" required></label>`;
	if (x.compliance) {
		const c = x.compliance;
		return h`<fieldset class="case"><legend>The decision on case ${c.id}</legend>
<label>Decision<select name="case_outcome" required><option value="">Choose one</option><option value="allow">Allow</option><option value="allow_with_conditions">Allow with conditions</option><option value="block">Block</option></select></label>
<label>${c.referee === "owner" ? "Your name" : `Name of the ${c.referee} who decided`}<input name="decided_by" maxlength="200" autocomplete="off" required></label>
<label>Decided on<input name="decided_on" type="date" required></label>
<label>Review again on<input name="review_on" type="date" required></label>
<label class="wide">Conditions, one on each line, when it is allowed with conditions<textarea name="conditions" rows="3" maxlength="8000"></textarea></label>
${c.terms ? h`<label class="wide">Data classes the vendor receives, separated by commas. Leave it empty if it receives none<input name="data_classes" maxlength="1000" autocomplete="off"></label>
<div class="wide checks"><span>The vendor's terms allow</span><label><input type="checkbox" name="automated_access"> automated access</label><label><input type="checkbox" name="agent_use"> use by agents</label><label><input type="checkbox" name="commercial_use"> commercial use</label></div>` : null}</fieldset>`;
	}
	if (x.capital)
		return h`<fieldset class="case"><legend>Your answer</legend>
<label>Decision<select name="capital_outcome" required><option value="">Choose one</option><option value="approved">Approve</option><option value="declined">Decline</option></select></label>
<label class="wide">Why, for the CEO, when you decline<input name="capital_reason" maxlength="500" autocomplete="off"></label></fieldset>`;
	if (x.market_test)
		return h`<fieldset class="case"><legend>Your answer</legend>
<label>May it run?<select name="test_outcome" required><option value="">Choose one</option><option value="approved">Approve the test</option><option value="declined">Decline</option></select></label>
<label class="wide">Why, for the Research lead, when you decline<input name="test_reason" maxlength="500" autocomplete="off"></label></fieldset>`;
	if (x.by_hand)
		return h`<fieldset class="case"><legend>Your answer</legend>
<label>${x.by_hand.purchase ? "Did you buy it?" : "Did you do it?"}<select name="hand_outcome" required><option value="">Choose one</option><option value="done">${x.by_hand.purchase ? "Bought at this price" : "Done"}</option><option value="not_done">${x.by_hand.purchase ? "Not bought" : "Not done"}</option></select></label>
<label class="wide">Why not, for the role that asked<input name="hand_reason" maxlength="500" autocomplete="off"></label></fieldset>`;
	if (x.standing) return h``;
	return h`<label class="postal">Postal address, when this sets up the virtual mailbox <input name="postal_address" maxlength="300" autocomplete="off" placeholder="One line, as mail footers print it"></label>`;
}

// The CEO's proposed standing authorization on its batch item: its terms, what they would have covered, and the form
// that opens the same document the Standing authorizations page signs.
function proposal(s: NonNullable<BatchItem["standing"]>, csrf: string): { facts: Html; form: Html } {
	const plan = s.conditions[0];
	const n = s.past.requests;
	const facts = h`<div><dt>Would approve</dt><dd>${s.kind} from ${s.counterparty}${plan ? `, only at ${money(plan.unit_cents)} a month for at least ${plan.min_term_months} ${plan.min_term_months === 1 ? "month" : "months"}` : ""}</dd></div><div><dt>Caps</dt><dd>${money(s.caps.per_action_cents)} each, ${money(s.caps.period_cents)} in any ${s.caps.period_days} days</dd></div><div><dt>Lasts</dt><dd>${s.days} days from your signature</dd></div><div><dt>Why</dt><dd class="question">${s.reason}</dd></div>
<div><dt>Last 90 days</dt><dd>It would have approved ${n} ${n === 1 ? "request" : "requests"} that came to you, ${money(s.past.cents)} in all${s.past.missed ? `, and left you ${s.past.missed} outside its terms` : ""}.<ul class="past">${s.past.instances.map((p) => h`<li>${when(p.at)} · ${money(p.cents)} · ${p.state.replaceAll("_", " ")}</li>`)}</ul></dd></div>`;
	if (s.signedAt) return { facts, form: h`<p class="says">You signed one for this on ${when(s.signedAt)}. Press Done to close the item.</p>` };
	const fields: Record<string, string> = { kind: s.kind, business: s.business, counterparty: s.counterparty, per_action: dollarsOf(s.caps.per_action_cents), period: dollarsOf(s.caps.period_cents), period_days: String(s.caps.period_days), days: String(s.days), plan_unit: plan ? dollarsOf(plan.unit_cents) : "", plan_term: plan ? String(plan.min_term_months) : "" };
	return { facts, form: h`<form method="post" action="/standing/draft" class="inline propose">${csrfField(csrf)}${Object.entries(fields).map(([k, v]) => h`<input type="hidden" name="${k}" value="${v}">`)}<button>Review and sign</button><span class="sub">Or sign other terms under <a href="/standing">Standing authorizations</a>, or press Done to leave it unsigned.</span></form>` };
}
const dollarsOf = (cents: number) => (cents / 100).toFixed(2);

// The CEO's proposal of more owner cash on its batch item: what the owner decides on, as control compared it (G-18).
function capital(p: NonNullable<BatchItem["capital"]>): Html {
	const after = p.venture_committed_cents + p.commitment_cents;
	const share = (100 * after) / (p.portfolio_committed_cents + p.commitment_cents);
	return h`<div><dt>Asks for</dt><dd>${money(p.commitment_cents)}. All this venture may ever spend rises from ${money(p.venture_committed_cents)} to ${money(after)}.</dd></div><div><dt>To pay for</dt><dd class="question">${p.purpose}</dd></div><div><dt>Stops when</dt><dd class="question">${p.stop_condition}</dd></div>
<div><dt>If it goes badly</dt><dd>${p.loss_cents ? `It loses ${money(p.loss_cents)} in the CEO's low case` : "It loses nothing in the CEO's low case"}. The limit is ${money(p.downside_limit_cents)}.</dd></div><div><dt>Share of all ventures</dt><dd>${p.concentration === "checked" ? `${share.toFixed(1)}% of the money committed to ventures. The limit is ${limitValue("concentration_limit_bps", p.concentration_limit_bps)}.` : "No other venture holds money, so there is no share to limit."}</dd></div>
<div><dt>The cash</dt><dd>Your answer moves no money. If the account does not hold it, record the deposit under <a href="/statement">Statement</a> before you send it.</dd></div>`;
}

// A market test on its batch item: what it tries, the most it can lose, the rule it is judged by, and what the owner does
// if they approve it. Nobody has bought anything yet, and the item says so.
const percent = (bps: number) => `${Math.round(bps / 100)}%`;
function marketTest(t: NonNullable<BatchItem["market_test"]>): Html {
	return h`<div><dt>What it tests</dt><dd class="question">${t.hypothesis}</dd></div><div><dt>Known so far</dt><dd>Research and a simulation only. Nobody has bought this yet.</dd></div><div><dt>If you approve</dt><dd>The company opens the venture and sells the real offer. You buy its advertising by hand when an item here asks, from a prepaid account that cannot spend more than its budget. Open that account at the advertising service, then record it under <a href="/accounts">Accounts</a> with ${money(t.spend_ceiling_cents)}, charged once, as its price.</dd></div>
<div><dt>Most it can cost</dt><dd>${money(t.max_cents)}: ${money(t.spend_ceiling_cents)} of advertising and ${money(t.stack_cents)} of services.</dd></div><div><dt>It passes if</dt><dd>${t.pass_at_least} ${t.pass_at_least === 1 ? "customer pays" : "customers pay"} within ${t.window_days} days of the first advert. If fewer do, the CEO is asked to close the venture.</dd></div><div><dt>How sure it is</dt><dd>A bad idea passes ${percent(t.false_pass_bps)} of the time, and a good one fails ${percent(t.false_fail_bps)} of the time.</dd></div><div><dt>Refunds</dt><dd class="question">${t.refund_policy}</dd></div>`;
}

// An approved purchase on its batch item: what to buy, as the role that asked wrote it, and what control approved.
const purchase = (p: NonNullable<NonNullable<BatchItem["by_hand"]>["purchase"]>): Html => h`<div><dt>What to buy</dt><dd class="question">${p.instructions ?? "The request does not say. Buy the plan whose price you recorded on the Accounts page."}</dd></div><div><dt>Price</dt><dd>${priceOf(p)}</dd></div><div><dt>Pay with</dt><dd>${p.payment_details}, only at the address below</dd></div>`;

export function batchPage(items: BatchItem[], csrf: string, limits: Html | null = null): Html {
	const total = items.reduce((a, x) => a + x.blockedCents, 0);
	return h`<p class="meta">${items.length} open ${items.length === 1 ? "item blocks" : "items block"} ${money(total)}. A stop's steps come first, then items older than 7 days, then the value each blocks.</p>
<p class="meta">Owner minutes: open an item to start its clock. It counts only while the item is open, this tab is in view, and you have clicked, typed, scrolled or moved the pointer in the last minute. Done records the minutes counted, rounded up, at least one.</p>
${items.length ? h`<ol class="batch">${items.map((x) => item(x, csrf))}</ol>` : h`<p class="empty">The batch is empty. Owner exceptions the CEO gathers appear here, sorted by what they block.</p>`}${limits}`;
}
function item(x: BatchItem, csrf: string): Html {
	const p = x.standing ? proposal(x.standing, csrf) : null;
	return h`<li class="${x.overdue ? "overdue" : ""}" data-exception="${x.exception}"><details><summary><span class="what"><strong>${x.act}</strong><span class="sub">${x.businessName ?? "entity-wide"} · opened ${when(x.openedAt)} · due ${when(x.deadline)}${x.overdue ? " · older than 7 days" : ""}</span></span><span class="n">${money(x.blockedCents)}</span></summary>
<dl class="item"><div><dt>Act</dt><dd>${x.act}</dd></div>${x.question ? h`<div><dt>Question</dt><dd class="question">${x.question.text}</dd></div>` : ""}${x.compliance ? h`<div><dt>Activity</dt><dd>${x.compliance.activity}</dd></div><div><dt>Rests on</dt><dd>${x.compliance.authorities.join(", ") || "No source named"}</dd></div><div><dt>Who decides</dt><dd>${REFEREE[x.compliance.referee]}. ${x.compliance.referee === "owner" ? "Record your decision below." : "Record their decision below."}</dd></div>` : ""}${p?.facts}${x.capital ? capital(x.capital) : ""}${x.market_test ? marketTest(x.market_test) : ""}${x.by_hand?.purchase ? purchase(x.by_hand.purchase) : ""}<div><dt>Where</dt><dd>${x.question || x.compliance || x.capital || x.market_test || p ? "Below" : x.link ? h`<a href="${x.link}">Open the request in Approvals</a>` : x.page ? h`<a href="${x.page}" rel="noreferrer">${new URL(x.page).host}</a>` : "Outside the console"}</dd></div><div><dt>When done</dt><dd>${x.compliance ? "An allowed case releases the action it holds. A blocked one keeps it held." : x.capital ? "Approved, the venture may spend up to the new figure. Declined, it stays as it is and the CEO reads why." : p ? "Requests inside signed terms stop coming to you. Unsigned, each still does." : x.by_hand?.purchase ? "Bought, the bank line that pays for it matches by itself. Not bought, the money it holds is free again and the role that asked reads why." : x.by_hand ? "The role that asked reads your answer, with why when you did not do it." : x.resumes ? `Resumes: ${x.resumes}.` : "Nothing recorded waits on it."}</dd></div></dl>
${p?.form}<form method="post" action="/batch/clear" class="inline">${csrfField(csrf)}<input type="hidden" name="exception" value="${x.exception}"><input type="hidden" name="active_seconds" value="0">${asks(x)}<span class="timer"><span>Owner minutes on this item</span> <output>0:00</output></span> <button class="primary" aria-label="${`Done: ${x.act}`}">Done</button></form></details></li>`;
}

// G-18's owner-capital limits on the weekly batch: each limit in force and who set it, the owner's form to set or clear
// an override, which the passkey then signs, and every change the CEO made, newest first.
const LIMIT_NAME: Record<LimitField, string> = { downside_limit_cents: "Downside", concentration_limit_bps: "Concentration" };
const LIMIT_BOUNDS: Record<LimitField, string> = {
	downside_limit_cents: "the loss in the low case of the proposal's capital memo option",
	concentration_limit_bps: "the venture's share of committed tranche capital after the proposal, when another venture holds some",
};
const SETTER: Record<Limit["source"], string> = { owner: "You", ceo: "CEO", default: "Policy default" };
export const limitValue = (field: LimitField, v: number) => (field === "downside_limit_cents" ? money(v) : `${(v / 100).toFixed(2)}%`);
// The owner's change in a sentence, shown above the document the passkey signs: 5500 basis points read as 55%.
export function limitSentence(field: LimitField, v: number | null): string {
	const name = LIMIT_NAME[field].toLowerCase();
	if (v === null) return `Clear your ${name} limit, so the CEO's value, or the launch default, applies again.`;
	return `Set the ${name} limit to ${field === "downside_limit_cents" ? money(v) : `${v / 100}%`}.`;
}
export function limitsPanel(limits: Limits, changes: readonly LimitChange[], csrf: string): Html {
	const ceo = changes.filter((c) => c.by === "ceo").reverse();
	// A limit whose latest change of yours no longer verifies is in force for nobody until you sign it again.
	const resign = LIMIT_FIELDS.filter((f) => limits[f].source === "owner_resign_required").map((f) => LIMIT_NAME[f].toLowerCase());
	const which = `${resign.join(" and ")} ${resign.length === 1 ? "limit" : "limits"}`;
	const row = (field: LimitField) => {
		const l = limits[field];
		const [value, setter] = l.source === "owner_resign_required" ? ["None", h`<span class="pill warn">Sign again</span>`] : [limitValue(field, l.value), h`<span class="pill${l.source === "owner" ? " ok" : ""}">${SETTER[l.source]}</span>`];
		return h`<tr data-limit="${field}"><td><strong>${LIMIT_NAME[field]}</strong><span class="sub">${LIMIT_BOUNDS[field]}</span></td><td class="n" data-label="In force">${value}</td><td data-label="Set by">${setter}</td><td class="when" data-label="Since">${l.at ? when(l.at) : "Launch policy"}</td></tr>`;
	};
	const change = (c: LimitChange) =>
		h`<tr data-change="${String(c.id)}"><td class="when" data-label="When">${when(c.at)}</td><td data-label="Limit">${LIMIT_NAME[c.field]}</td><td class="n" data-label="Value">${c.value === null ? "Cleared" : limitValue(c.field, c.value)}</td><td class="wide" data-label="Reason">${c.reason}</td></tr>`;
	return h`${resign.length ? h`<p class="banner refused resign" role="alert">The signature on your latest change to the ${which} no longer verifies: the passkey that signed it was removed, or the signature is not yours. The CEO can propose no more owner cash until you sign the ${which} again, with a value or a clear.</p>` : ""}
<section class="panel" aria-labelledby="limits"><h2 id="limits">Owner-capital limits</h2>
<p class="meta">The CEO may propose more owner cash only within these. Your value overrides the CEO's. Clearing yours lets the CEO's value, or the launch default, apply again.</p>
<div class="table-wrap"><table class="limits"><thead><tr><th scope="col">Limit</th><th scope="col">In force</th><th scope="col">Set by</th><th scope="col">Since</th></tr></thead><tbody>${row("downside_limit_cents")}${row("concentration_limit_bps")}</tbody></table></div>
<h3>Set or clear your value</h3>
<form method="post" action="/batch/limits/draft" class="grid">${csrfField(csrf)}
<label>Limit<select name="field"><option value="downside_limit_cents">Downside, dollars</option><option value="concentration_limit_bps">Concentration, percent</option></select></label>
<label>New value<input name="value" inputmode="decimal" aria-describedby="limit-clear"></label>
<p class="sub wide" id="limit-clear">Leave the new value empty to clear yours.</p>
<label class="wide">Reason<input name="reason" required maxlength="${LIMIT_REASON_MAX}" placeholder="why this limit, for the record"></label>
<div class="wide"><button class="primary">Review and sign</button></div></form></section>
<section class="panel" aria-labelledby="ceo-limits"><h2 id="ceo-limits">Limit changes by the CEO ${ceo.length ? h`<span class="pill">${ceo.length}</span>` : ""}</h2>
${ceo.length ? h`<div class="table-wrap"><table class="limits"><thead><tr><th scope="col">When</th><th scope="col">Limit</th><th scope="col">Value</th><th scope="col">Reason</th></tr></thead><tbody>${ceo.map(change)}</tbody></table></div>` : h`<p class="empty">The CEO has changed no limit. Each change the CEO makes lands here, newest first.</p>`}</section>`;
}

// The watchdog's checks (docs/spec/14-operating-loop.md#watchdog), named as the owner reads them.
const CHECK: Record<CheckName, string> = {
	cycles: "Missed cycle",
	p0: "P0 queue",
	tasks: "Overdue task",
	routes: "Plan routes",
	feed: "Bank feed",
	owner_queue: "Owner queue",
	caps: "Caps",
	staffing: "Staffing",
	money: "Money invariants",
	backups: "Backups",
	audit: "Audit",
	actions: "Stuck action",
	sandbox: "No GitLab project",
	subscriptions: "Skipped mail subscription",
	tickets: "Ticket past its due time",
	brain: "Brain limits",
	evaluations: "Changed task type stopped",
};

// The operating loop: each cycle's last run, missed ones first, and the open alerts, oldest first. The console only
// shows them; control records runs and the watchdog raises and clears alerts.
export function loopPage(v: LoopView): Html {
	const runs = [...v.runs].sort((a, b) => Number(b.state === "missed") - Number(a.state === "missed"));
	const missed = runs.filter((r) => r.state === "missed").length;
	const run = (r: CycleRow) =>
		h`<tr data-run="${`${r.cycle}/${r.business ?? ""}`}"><td class="wide"><span class="kind">${r.cycle}</span></td><td>${r.businessName ?? "Entity"}</td><td>${r.owner ? role(r.owner) : "Not in the registry"}</td><td class="when">${when(r.plannedAt)}</td>
<td>${r.state === "missed" ? h`<span class="pill warn">Missed</span>` : h`<span class="pill ok">Completed</span>`}</td><td class="wide">${r.reason ?? ""}</td></tr>`;
	const alert = (a: AlertRow) =>
		h`<tr data-alert="${a.key}"><td class="wide">${a.subject}</td><td>${CHECK[a.check as CheckName] ?? a.check}</td><td>${a.to.map((t) => `${role(t.title)}${t.businessName ? ` of ${t.businessName}` : ""}`).join(", ")}</td><td class="when">${when(a.raisedAt)}</td></tr>`;
	return h`<section class="panel" aria-labelledby="runs"><h2 id="runs">Cycles ${missed ? h`<span class="pill warn">${missed} missed</span>` : ""}</h2>
<p class="meta">Each cycle's last recorded run, missed runs first. Control records a run once: completed when its output parses by its deadline, missed when the deadline passes without it, when its output arrives after the deadline, or when it does not parse.</p>
${runs.length ? h`<table class="loop"><thead><tr><th scope="col">Cycle</th><th scope="col">For</th><th scope="col">Owner</th><th scope="col">Planned</th><th scope="col">Last run</th><th scope="col">Why missed</th></tr></thead><tbody>${runs.map(run)}</tbody></table>` : h`<p class="empty">No cycle has recorded a run yet. Each cycle's last run lands here once control records it.</p>`}</section>
<section class="panel" aria-labelledby="alerts"><h2 id="alerts">Open alerts ${v.alerts.length ? h`<span class="pill">${v.alerts.length}</span>` : ""}</h2>
${v.alerts.length ? h`<p class="meta">Oldest first. An alert stays open until a later watchdog pass no longer finds its condition.</p><table class="loop"><thead><tr><th scope="col">Alert</th><th scope="col">Check</th><th scope="col">Goes to</th><th scope="col">Open since</th></tr></thead><tbody>${v.alerts.map(alert)}</tbody></table>` : h`<p class="empty">No open alerts. When a watchdog check trips, its alert lands here and stays until the condition clears.</p>`}</section>`;
}

export function standingPage(rows: StandingRow[], businesses: { id: string; name: string }[], kinds: readonly string[], csrf: string): Html {
	return h`<section class="panel"><h2>In force and past</h2>${rows.length ? h`<div class="table-wrap"><table class="standing"><thead><tr><th scope="col">Covers</th><th scope="col">Business</th><th scope="col" class="n">Per action</th><th scope="col" class="n">Per period</th><th scope="col">Expires</th><th scope="col">Status</th></tr></thead><tbody>
${rows.map((s) => h`<tr><td>${s.kind} from ${s.counterparty}</td><td data-label="Business">${s.businessName}</td><td class="n" data-label="Per action">${money(s.caps.per_action_cents)}</td><td class="n" data-label="Per period">${money(s.caps.period_cents)} / ${s.caps.period_days} d</td><td data-label="Expires">${when(s.expiresAt)}</td><td data-label="Status">${s.live ? h`<span class="pill ok">Live</span>` : h`<span class="pill">Lapsed</span>`}</td></tr>`)}</tbody></table></div>` : h`<p class="empty">No standing authorizations. Sign one to approve a repeated spend without a per-request approval.</p>`}</section>
<section class="panel"><h2>New standing authorization</h2><p class="meta">It approves requests that would route to you alone. Treasury still checks every envelope, ceiling and the velocity cap. It lapses after at most 90 days.</p>
<form method="post" action="/standing/draft" class="grid standing">${csrfField(csrf)}
<label>Business<select name="business" required>${businesses.map((b) => h`<option value="${b.id}">${b.name}</option>`)}</select></label>
<label>Action<select name="kind">${kinds.map((k) => h`<option>${k}</option>`)}</select></label>
<label>Counterparty<input name="counterparty" required placeholder="vendor key, such as example-hosting"></label>
<label>Per-action cap, dollars<input name="per_action" inputmode="decimal" required></label>
<label>Period cap, dollars<input name="period" inputmode="decimal" required></label>
<label>Period, days<input name="period_days" type="number" min="1" max="90" value="30" required></label>
<label>Lasts, days<input name="days" type="number" min="1" max="90" value="90" required></label>
<label class="wide">Only on the plan (optional)<span class="pair"><input name="plan_unit" inputmode="decimal" placeholder="monthly price, dollars"><input name="plan_term" type="number" min="0" placeholder="minimum term, months"></span></label>
<div class="wide"><button class="primary">Review and sign</button></div></form></section>`;
}

// The body the owner signs, shown in full. The browser asks the owner's passkey for an assertion whose challenge is
// the SHA-256 of exactly this text, and control verifies it against the owner's enrolled passkeys.
// `says` is the change in a sentence or a list of them, above the document, for a document a person cannot read at a glance.
export function signPanel(action: string, body: string, csrf: string, what: string, signer: Signer, says: string | Html | null = null): Html {
	const sentence = typeof says === "string" ? h`<p class="says">${says}</p>` : (says ?? "");
	if (!signer.credentials.length)
		return h`<section class="panel sign"><h2>Sign ${what}</h2>${sentence}<pre class="doc">${body}</pre><p class="banner refused" role="alert">No passkey is enrolled yet. Create one on the <a href="/passkey">Passkey</a> page; signing works once the operator signs its record with the owner key.</p></section>`;
	return h`<section class="panel sign"><h2>Sign ${what}</h2>${sentence}<p class="meta">Your passkey signs exactly this document: the browser asks for it, and your device confirms it is you. Control checks the signature before it records anything.</p>
<pre class="doc">${body}</pre>${signForm(action, body, csrf, signer, "Sign with passkey")}</section>`;
}

const signForm = (action: string, body: string, csrf: string, signer: Signer, label: string, kind = "primary") =>
	h`<form method="post" action="${action}" data-sign data-rp-id="${signer.rpId}" data-credentials="${signer.credentials.join(" ")}">${csrfField(csrf)}<input type="hidden" name="body" value="${body}"><input type="hidden" name="signature" value="">
<button class="${kind}">${label}</button> <span class="signer-status" role="status"></span></form>`;

const ROWS: [string, (d: Derived) => number][] = [
	["Cleared cash", (d) => d.cleared],
	["Reserve", (d) => d.reserveTarget],
	["Committed", (d) => d.obligations],
	["Free cash", (d) => d.freeCash],
	["Shortfall", (d) => d.shortfall],
	...CATEGORIES.map((k): [string, (d: Derived) => number] => [`Envelope: ${TITLE[k]}`, (d) => d.envelopes[k]]),
	...(["gm", "director", "ceo", "owner"] as const).map((r): [string, (d: Derived) => number] => [`Limit: ${TITLE[r]}`, (d) => d.limits[r]]),
];
export const PREVIEW_ROWS = ROWS.map(([label]) => label);

// The open reservations a policy would not approve (05-treasury, recheck before execution), and what ends each. With
// csrf, the policy is in force and a one-off has its Release; one control keeps open never has one.
type Flagged = { rows: Unapproved[]; kept: ReadonlyMap<string, KeptOpen>; businesses: { id: string; name: string }[] };
const KEPT: Record<KeptOpen, string> = {
	subscription_month: "Cancel the subscription to end it",
	capability_claimed: "An executor claimed it, so it stays reserved until that call finishes",
	change_attempted: "Its change plan called the provider, so it stays with the plan",
};
function flaggedTable(f: Flagged, csrf: string | null): Html {
	const name = (id: string) => f.businesses.find((b) => b.id === id)?.name ?? id;
	const end = (u: Unapproved) => {
		const kept = f.kept.get(u.reservation);
		return kept
			? KEPT[kept]
			: csrf && h`<form method="post" action="/reservations/release">${csrfField(csrf)}<input type="hidden" name="reservation" value="${u.reservation}"><button class="danger">Release</button></form>`;
	};
	return h`<table class="num flagged"><thead><tr><th scope="col">Business</th><th scope="col">Vendor</th><th scope="col" class="n">Reserved</th><th scope="col">Approved by</th><th scope="col">Would need</th><th scope="col"><span class="visually-hidden">Ends by</span></th></tr></thead><tbody>${f.rows.map((u) => h`<tr data-reservation="${u.reservation}"><td>${u.business === null ? "Company hosting" : name(u.business)}</td><td>${u.vendor}</td><td class="n" data-label="Reserved">${money(u.amount)}</td><td data-label="Approved by">${TITLE[u.approver === "standing" ? "owner" : u.approver]}</td><td data-label="Would need">${u.needs ? TITLE[u.needs] : "nobody's limit"}</td><td>${end(u)}</td></tr>`)}</tbody></table>`;
}

export function policyPage(document: unknown, version: number, csrf: string, errors: string[] | null, draft: string | null, inForce: Flagged | null = null): Html {
	return h`<p class="meta">The current policy is version ${version}. Edit the JSON, then preview it against today's treasury state before you sign.</p>
${errors ? h`<div class="banner refused" role="alert"><strong>Refused. This policy cannot be loaded:</strong><ul>${errors.map((e) => h`<li>${e}</li>`)}</ul></div>` : ""}
${inForce?.rows.length ? h`<section class="panel" aria-labelledby="flagged"><h2 id="flagged">Open reservations this policy would not approve</h2><p class="meta">A policy change cancels none of them. Releasing a one-off frees its money at once, and its request can no longer execute. One an executor already claimed stays reserved until that call finishes, and a subscription's months until the subscription is cancelled.</p>${flaggedTable(inForce, csrf)}</section>` : ""}
<form method="post" action="/policy/preview" class="editor">${csrfField(csrf)}<label for="document">Policy document</label><textarea id="document" name="document" rows="28" spellcheck="false">${draft ?? JSON.stringify(document, null, 2)}</textarea><button class="primary">Preview</button></form>`;
}

export function previewPage(p: Preview, businesses: { id: string; name: string }[], kept: ReadonlyMap<string, KeptOpen>, csrf: string, body: string, signer: Signer): Html {
	const reviewed = p.reviewed;
	const cell = (column: string, d: Derived | null, f: (d: Derived) => number, base: number) => {
		if (!d) return h`<td class="n muted" data-label="${column}">n/a</td>`;
		const v = f(d);
		return h`<td class="n${v !== base ? " changed" : ""}" data-label="${column}">${money(v)}</td>`;
	};
	return h`<section class="panel"><h2>Side by side</h2><p class="meta">Every number is treasury's own derive() over the same state. Envelopes and the reserve share move only at the next treasury review${reviewed.ok ? "" : h`, which would be refused now: ${reviewed.reason}`}.</p>
<table class="num preview"><thead><tr><th scope="col">Figure</th><th scope="col" class="n">Current policy</th><th scope="col" class="n">Proposed, now</th><th scope="col" class="n">Proposed, after review</th></tr></thead><tbody>
${ROWS.map(([label, f]) => h`<tr><td>${label}</td>${cell("Current policy", p.current, f, f(p.current))}${cell("Proposed, now", p.proposed, f, f(p.current))}${cell("Proposed, after review", reviewed.ok ? reviewed.value : null, f, f(p.current))}</tr>`)}</tbody></table></section>
<section class="panel" aria-labelledby="unapproved"><h2 id="unapproved">Open reservations this policy would not approve</h2>${
		p.unapproved.length
			? h`<p class="meta">Publishing cancels none of them. Once this policy is in force, the Policy page lists each one, and you can release a one-off there: its money is free at once, and its request can no longer execute. A subscription's months stay reserved until the subscription is cancelled.</p>${flaggedTable({ rows: p.unapproved, kept, businesses }, null)}`
			: h`<p class="empty">No open reservation needs a higher approver under this policy.</p>`
	}</section>
${signPanel("/policy/publish", body, csrf, "the policy version", signer)}`;
}

// What G-31's start check says of the latest record, in the owner's words.
function startVerdict(c: StartCheck): Html {
	if (c.version === null) return h`<p class="meta">No owner decision record is signed yet. Production will not start without one. A change is a new version you sign with your passkey.</p>`;
	if (!c.verifies)
		return h`<p class="banner refused" role="alert">Version ${c.version} is not in force: its signature no longer verifies under the owner key or any enrolled passkey, because the passkey that signed it was removed. Production will not start until you sign it again with an enrolled passkey.</p>`;
	if (c.refusals.length) {
		const why = c.refusals.map((r) => {
			const [kind, id] = r.split(":");
			return `${id} ${kind === "owner_decision_stale" ? "is past its review date" : "is missing"}`;
		});
		return h`<p class="banner refused" role="alert">Version ${c.version} is signed, but production will not start: ${why.join(", ")}. Sign a new version that answers ${why.length === 1 ? "it" : "them"}.</p>`;
	}
	return h`<p class="meta">Version ${c.version} is in force. A change is a new version you sign with your passkey.</p>`;
}

// The owner decision record (G-31): what control's start check says of it, and an editor whose draft the owner signs
// with the passkey.
export function decisionsPage(d: DecisionsRow, check: StartCheck, csrf: string, errors: string[] | null, draft: string | null): Html {
	const current = d?.decisions ?? {};
	return h`${startVerdict(check)}
<section class="panel"><table class="decisions"><thead><tr><th scope="col">Decision</th><th scope="col">Answer</th><th scope="col">Decided</th><th scope="col">Review by</th></tr></thead><tbody>
${OWNER_DECISION_IDS.map((id) => {
	const x = current[id];
	return x ? h`<tr><td>${id}</td><td>${x.answer}</td><td data-label="Decided">${x.decided_on}</td><td data-label="Review by">${x.review_on}</td></tr>` : h`<tr><td>${id}</td><td colspan="3"><span class="pill stop">Missing</span></td></tr>`;
})}</tbody></table></section>
${errors ? h`<div class="banner refused" role="alert"><strong>Refused. This record cannot be signed:</strong><ul>${errors.map((e) => h`<li>${e}</li>`)}</ul></div>` : ""}
<form method="post" action="/decisions/preview" class="editor">${csrfField(csrf)}<label for="document">Decisions, by id</label><textarea id="document" name="document" rows="20" spellcheck="false">${draft ?? JSON.stringify(current, null, 2)}</textarea><button class="primary">Review and sign</button></form>`;
}

// The owner's passkeys (07-security, the owner's signature). The browser creates a passkey for the console; an
// enrolled passkey signs its record, or for the first one the operator signs it with the owner key. Each enrolled
// passkey has a removal that another passkey signs, or, when the owner lost it, the operator with the owner key,
// offline. No private key leaves the owner's authenticator or the operator's machine.
export function passkeyPage(signer: Signer, owner: string, entity: string, csrf: string, at: string): Html {
	const n = signer.credentials.length;
	const ids = signer.credentials.join(" ");
	const removal = (id: string) => JSON.stringify({ credential_id: id, entity, removed_at: at });
	return h`<section class="panel"><p>Policy versions, standing authorizations and the owner decision record carry your passkey's signature. The passkey lives in your device or security key; the console never sees a private key.</p>
${n ? h`<h2>Enrolled passkeys</h2><p class="meta">A record keeps its signature while the passkey that signed it stays enrolled. Removing one withdraws it from every record it signed: if it signed the owner decision record in force, sign that record again with another passkey first, or production will not start.</p><ul class="passkeys">${signer.credentials.map((id) => h`<li><code>${id}</code>${signForm("/passkey/remove", removal(id), csrf, signer, "Remove", "danger")}</li>`)}</ul>` : h`<p class="meta">No passkey is enrolled yet.</p>`}
<form data-enroll data-rp-id="${signer.rpId}" data-owner="${owner}" data-credentials="${ids}" data-entity="${entity}"><button class="primary">${n ? "Add a passkey" : "Create a passkey"}</button> <span class="signer-status" role="status"></span><p class="meta">${n ? "An enrolled passkey signs the new one's record, so it takes effect at once." : "The operator then signs its record with the owner key."}</p></form>
${n ? h`<form method="post" action="/passkey/enroll" data-enroll-sign data-rp-id="${signer.rpId}" data-credentials="${ids}" hidden>${csrfField(csrf)}<input type="hidden" name="body" value=""><input type="hidden" name="signature" value=""></form>
<h2>Lost a passkey?</h2><p class="meta">Remove it with the owner key. Give the operator its removal record below; the operator signs it offline, <code>node packages/control/authority/passkey.ts record.json owner-key.pem</code>, and gives back the signed record to paste here. With no passkey left, this page then creates a new one, which the operator signs the same way.</p>
<ul class="passkeys">${signer.credentials.map((id) => h`<li><code>${id}</code><pre class="doc" data-removal="${id}">${removal(id)}</pre></li>`)}</ul>
<form method="post" action="/passkey/remove" class="editor">${csrfField(csrf)}<label for="document">The removal the operator signed</label><textarea id="document" name="document" rows="4" spellcheck="false"></textarea><button class="danger">Remove with the owner key</button></form>` : h`<div data-record hidden><h2>Give this record to the operator</h2><p class="meta">The operator signs it with the owner key, <code>node packages/control/authority/passkey.ts record.json owner-key.pem</code>, and gives back the signed record to paste below.</p><pre class="doc" data-passkey-record></pre></div>
<form method="post" action="/passkey/enroll" class="editor">${csrfField(csrf)}<label for="document">The record the operator signed</label><textarea id="document" name="document" rows="6" spellcheck="false"></textarea><button class="primary">Enroll</button></form>`}</section>`;
}
