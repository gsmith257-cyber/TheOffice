// The error rates of a test, computed by control and never typed by an agent
// (docs/spec/10-research-and-ventures.md#registering-an-experiment, G-41). Each metric design is one case of a tagged
// union with its own power function. paid_acquisition ports spec/research/power.ts, and research.unit.test.ts compares
// the two.

// Sales are Poisson with mean spend / CAC. The test passes at `pass_at_least` paid orders or more.
export type PaidAcquisition = { metric: "paid_acquisition"; spend_cents: number; pass_at_least: number; good_cac_cents: number; bad_cac_cents: number };
export type Design = PaidAcquisition;
export type Metric = Design["metric"];
// falseFail: a good offer fails the test. falsePass: a bad offer passes it.
export type Rates = { falseFail: number; falsePass: number };

// The largest design control computes rates for: at most this many sales needed to pass, and at most this many expected
// at the better acquisition cost. The sum below takes one step per sale needed, so it stays under a millisecond, and
// `node spec/research/power.ts --check` checks it against exact sums up to these values.
export const MAX_SALES = 10_000;
export const expectedSales = (d: PaidAcquisition) => d.spend_cents / Math.min(d.good_cac_cents, d.bad_cac_cents);

// P(sales < k), summed in log space. exp(-mean) is 0 in a double above a mean of about 745, so a sum that starts from it
// reads a good offer that cannot make k sales as one that always passes.
function poissonBelow(k: number, mean: number): number {
	const step = Math.log(mean);
	let term = -mean; // ln P(sales = i)
	let top = term;
	let sum = 0; // the terms so far, over exp(top)
	for (let i = 0; i < k; i++) {
		if (i > 0) term += step - Math.log(i);
		if (term > top) {
			sum = sum * Math.exp(top - term) + 1;
			top = term;
		} else sum += Math.exp(term - top);
	}
	return Math.min(1, Math.exp(top) * sum);
}

export const POWER: { readonly [M in Metric]: (d: Extract<Design, { metric: M }>) => Rates } = {
	paid_acquisition: (d) => ({
		falseFail: poissonBelow(d.pass_at_least, d.spend_cents / d.good_cac_cents),
		falsePass: 1 - poissonBelow(d.pass_at_least, d.spend_cents / d.bad_cac_cents),
	}),
};

export const hasPower = (metric: string): metric is Metric => Object.hasOwn(POWER, metric);

// Basis points, rounded up, so a stored rate never understates the computed one. The epsilon keeps float noise on an
// exact boundary, such as 0.2 * 10000, from rounding up a whole point.
const bps = (x: number) => Math.max(0, Math.ceil(x * 10_000 - 1e-9));

export function ratesBps(d: Design): { false_fail_bps: number; false_pass_bps: number } {
	const r = POWER[d.metric](d);
	return { false_fail_bps: bps(r.falseFail), false_pass_bps: bps(r.falsePass) };
}

// As spec/research/power.ts prints a rate: a percentage with one decimal.
export const percent = (x: number) => `${(100 * x).toFixed(1)}%`;
