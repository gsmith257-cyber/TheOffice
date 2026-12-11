// The simulation runner's code for a subscription pilot (build plan PR-15c, docs/spec/10-research-and-ventures.md#the-research-team).
// It is spec/research/simulate.ts, the reference model, with holdbacks added to the cash path: with `holdbacks` null it
// returns exactly what the reference returns for the same inputs and seed, and simulation.unit.test.ts checks that and
// the holdbacks' exact cases. Plain seeded code: no model calls, no clock, no I/O.

export type Holdbacks = {
	// The offer's refund window, from the model record, and the treasury's holdback policy in force.
	refund_window_days: number;
	refund_window_share_bps: number;
	dispute_share_bps: number;
	dispute_days: number;
	// The processor's dispute fee per payment, from the model record.
	dispute_fee_cents: number;
	// The price in cents, so each holdback rounds up to the cent as the treasury's does.
	price_cents: number;
};

export type Inputs = {
	price: number; // per subscriber-month, dollars
	variable_cost: number; // per subscriber-month, dollars
	monthly_spend: number; // acquisition spend, dollars
	months: number;
	cac: { low: number; mode: number; high: number }; // acquisition cost, triangular, dollars
	monthly_churn: number; // share of subscribers lost each month
	first_month_refund: number; // share of new subscribers refunded
	signal_sales: number; // sales needed for the test's pass rule
	runs: number;
	seed: number;
	holdbacks: Holdbacks | null;
};

// The reference model's result, on the cash path: with holdbacks, each run's net less what is still held at the end of
// the window. `mean_held` is the mean held, in dollars.
export type Result = {
	mean_net: number;
	p10_net: number;
	p50_net: number;
	p90_net: number;
	p_break_even: number;
	p_signal: number;
	expected_loss: number;
	mean_held: number;
};

function rng(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function triangular(u: number, { low, mode, high }: Inputs["cac"]): number {
	if (high === low) return low;
	const c = (mode - low) / (high - low);
	return u < c ? low + Math.sqrt(u * (high - low) * (mode - low)) : high - Math.sqrt((1 - u) * (high - low) * (high - mode));
}

function poisson(mean: number, r: () => number): number {
	const limit = Math.exp(-mean);
	let k = 0;
	let p = r();
	while (p > limit) {
		k++;
		p *= r();
	}
	return k;
}

function binomial(n: number, prob: number, r: () => number): number {
	let k = 0;
	for (let i = 0; i < n; i++) if (r() < prob) k++;
	return k;
}

export const MONTH_DAYS = 30;
// What one payment holds, in cents, `age` days after it was paid (docs/spec/05-treasury.md#receipts-and-holdbacks): its
// refund share until the offer's refund window closes, then its dispute share plus the processor's fee until the dispute
// window closes, then nothing. The two never stack, and each rounds up to the cent. A payment refunded in full holds the
// fee alone, from its last refund on, for the dispute window: for it, `age` counts from the refund.
export function heldCents(h: Holdbacks, age: number, refunded: boolean): number {
	if (age >= h.dispute_days) return 0;
	if (refunded) return h.dispute_fee_cents;
	if (age < h.refund_window_days) return Math.ceil((h.price_cents * h.refund_window_share_bps) / 10_000);
	return Math.ceil((h.price_cents * h.dispute_share_bps) / 10_000) + h.dispute_fee_cents;
}

export function simulate(x: Inputs): Result {
	const r = rng(x.seed);
	const nets: number[] = [];
	let signals = 0;
	let held = 0;
	for (let run = 0; run < x.runs; run++) {
		const cac = triangular(r(), x.cac);
		let subscribers = 0;
		let sales = 0;
		let net = 0;
		let heldCentsNow = 0;
		for (let m = 0; m < x.months; m++) {
			const added = poisson(x.monthly_spend / cac, r);
			sales += added;
			const refunded = binomial(added, x.first_month_refund, r);
			const kept = added - refunded;
			subscribers = binomial(subscribers, 1 - x.monthly_churn, r) + kept;
			net += subscribers * (x.price - x.variable_cost) - x.monthly_spend;
			// Each payment of month m is made at its start, so at the end of the window it is (months - m) months old. A
			// first-month refund falls by the end of that month at the latest, and its fee is held from the refund on, so
			// a refunded payment's age counts from the end of its first month.
			if (x.holdbacks) {
				const age = (x.months - m) * MONTH_DAYS;
				heldCentsNow += subscribers * heldCents(x.holdbacks, age, false) + refunded * heldCents(x.holdbacks, age - MONTH_DAYS, true);
			}
		}
		nets.push(net - heldCentsNow / 100);
		held += heldCentsNow / 100;
		if (sales >= x.signal_sales) signals++;
	}
	nets.sort((a, b) => a - b);
	const at = (q: number) => nets[Math.min(nets.length - 1, Math.floor(q * nets.length))]!;
	const mean = nets.reduce((a, b) => a + b, 0) / nets.length;
	return {
		mean_net: mean,
		p10_net: at(0.1),
		p50_net: at(0.5),
		p90_net: at(0.9),
		p_break_even: nets.filter((n) => n >= 0).length / nets.length,
		p_signal: signals / x.runs,
		expected_loss: nets.reduce((a, n) => a + Math.min(n, 0), 0) / nets.length,
		mean_held: held / x.runs,
	};
}
