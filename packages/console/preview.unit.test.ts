// Build plan PR-09, Unit: a policy whose shares do not sum to 10,000 is refused, and each preview number the page
// shows matches derive() for the same state. The states are every state the treasury vectors reach.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Instant } from "../core/treasury/keys.ts";
import { parsePolicy, type Policy } from "../core/treasury/policy.ts";
import { apply, type Derived, derive, emptyState, parseEvent, type State } from "../core/treasury/treasury.ts";
import { PREVIEW_ROWS, previewPage } from "./page.ts";
import { previewPolicy } from "./preview.ts";

const vectors = JSON.parse(readFileSync(new URL("../../spec/treasury/vectors.json", import.meta.url), "utf8")) as { policy: Record<string, unknown>; scenarios: { steps: { event?: unknown }[] }[] };
const current = (parsePolicy(vectors.policy) as { ok: true; value: Policy }).value;
const AT = "2026-12-01T00:00:00.000Z" as Instant;

// A proposal that moves the reserve floor, every agent limit and the envelope shares.
const proposal = {
	...vectors.policy,
	reserve: { floor_cents: 25_000, share_bps: 1500 },
	free_cash_shares_bps: { tools: 2000, research: 1500, pilot: 4500, unallocated: 2000 },
	single_action_limits: { gm: { share_of_free_cash_bps: 400, max_cents: 4000 }, director: { share_of_free_cash_bps: 1200, max_cents: 12_000 }, ceo: { share_of_free_cash_bps: 3000, max_cents: 30_000 } },
};

function states(): State[] {
	const out: State[] = [];
	for (const sc of vectors.scenarios) {
		let s = emptyState();
		for (const step of sc.steps) {
			if (!step.event) continue;
			const e = parseEvent(step.event);
			if (!e.ok) throw new Error(e.errors.join("; "));
			s = apply(s, current, e.value).state;
			out.push(s);
		}
	}
	return out;
}

const cents = (cell: string) => {
	const m = /^(−?)\$([\d,]+)\.(\d\d)$/.exec(cell);
	if (!m) return cell;
	return (m[1] ? -1 : 1) * (Number((m[2] as string).replaceAll(",", "")) * 100 + Number(m[3]));
};

// The preview table as the page renders it: one row per figure, three columns.
function table(html: string): Map<string, (number | string)[]> {
	const body = /<table class="num preview">[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "";
	return new Map(
		[...body.matchAll(/<tr><td>([^<]+)<\/td>((?:<td[^>]*>[^<]*<\/td>){3})<\/tr>/g)].map((m) => [m[1] as string, [...(m[2] as string).matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((c) => cents(c[1] as string))]),
	);
}

const figures = (d: Derived): number[] => [
	d.cleared,
	d.reserveTarget,
	d.obligations,
	d.freeCash,
	d.shortfall,
	d.envelopes.tools,
	d.envelopes.research,
	d.envelopes.pilot,
	d.envelopes.unallocated,
	d.limits.gm,
	d.limits.director,
	d.limits.ceo,
	d.limits.owner,
];

test("Unit: a policy version whose shares do not sum to 10,000 is refused", () => {
	const off = { ...vectors.policy, free_cash_shares_bps: { tools: 1500, research: 2000, pilot: 5000, unallocated: 1499 } };
	const r = previewPolicy(emptyState(), current, off, AT);
	assert.deepEqual(r, { ok: false, errors: ["free_cash_shares_bps must sum to 10000"] });
	assert.equal(previewPolicy(emptyState(), current, { ...off, free_cash_shares_bps: { ...off.free_cash_shares_bps, unallocated: 1500 } }, AT).ok, true, "the same policy summing to 10,000 previews");
});

test("Unit: each preview number on the page matches derive() for the same state", () => {
	const all = states();
	assert.ok(all.length > 250, `replayed ${all.length} states`);
	let checked = 0;
	let reviewed = 0;
	const proposed = (parsePolicy(proposal) as { ok: true; value: Policy }).value;
	for (const s of all) {
		const p = previewPolicy(s, current, proposal, AT);
		assert.ok(p.ok);
		const rows = table(previewPage(p.value, [], new Set(), "csrf", "{}", { rpId: "localhost", credentials: ["credential"] }).html);
		assert.deepEqual([...rows.keys()], PREVIEW_ROWS);
		const after = apply(s, proposed, { type: "treasury.reviewed", id: "x" as never, at: AT });
		const want = [figures(derive(s, current)), figures(derive(s, proposed)), after.outcome.kind === "applied" ? figures(derive(after.state, proposed)) : PREVIEW_ROWS.map(() => "n/a")];
		if (after.outcome.kind === "applied") reviewed++;
		PREVIEW_ROWS.forEach((label, i) => {
			assert.deepEqual(rows.get(label), want.map((col) => col[i]), label);
			checked += 3;
		});
	}
	assert.ok(reviewed > 0, "some states preview the next review");
	assert.ok(checked > 10_000, `${checked} numbers checked`);
});

test("A reservation approved under a standing authorization ranks with the owner, so the same policy flags none", () => {
	let seen = 0;
	for (const s of states()) {
		if (!s.reservations.size) continue;
		seen++;
		const standing: State = { ...s, reservations: new Map([...s.reservations].map(([k, r]) => [k, { ...r, approver: "standing" as const }])) };
		const p = previewPolicy(standing, current, vectors.policy, AT);
		assert.ok(p.ok);
		assert.deepEqual(p.value.unapproved.filter((u) => u.needs !== null), []);
	}
	assert.ok(seen > 0, "some vector state holds an open reservation");
});

test("G-08: a proposal with a key the policy does not define is refused, and the refusal names the key", () => {
	const extra = { ...proposal, velocity_cap: { ...(vectors.policy.velocity_cap as object), burst_cents: 1 }, burst: 1 };
	const r = previewPolicy(emptyState(), current, extra, AT);
	assert.deepEqual(r.ok ? "accepted" : r.errors, ["velocity_cap.burst_cents is not a policy key", "burst is not a policy key"]);
});
