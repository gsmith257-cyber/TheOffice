// The error rates of a test, computed by control and never typed by an agent
// (docs/spec/10-research-and-ventures.md#registering-an-experiment, G-41). Each metric design is one case of a tagged
// union with its own power function. paid_acquisition ports spec/research/power.ts, and power.unit.test.ts compares the
// two on that script's example table.

// Sales are Poisson with mean spend / CAC. The test passes at `pass_at_least` paid orders or more.
export type PaidAcquisition = { metric: "paid_acquisition"; spend_cents: number; pass_at_least: number; good_cac_cents: number; bad_cac_cents: number };
export type Design = PaidAcquisition;
export type Metric = Design["metric"];
// falseFail: a good offer fails the test. falsePass: a bad offer passes it.
export type Rates = { falseFail: number; falsePass: number };

function poissonAtLeast(k: number, mean: number): number {
	let term = Math.exp(-mean);
	let below = 0;
	for (let i = 0; i < k; i++) {
		below += term;
		term *= mean / (i + 1);
	}
	return 1 - below;
}

export const POWER: { readonly [M in Metric]: (d: Extract<Design, { metric: M }>) => Rates } = {
	paid_acquisition: (d) => ({
		falseFail: 1 - poissonAtLeast(d.pass_at_least, d.spend_cents / d.good_cac_cents),
		falsePass: poissonAtLeast(d.pass_at_least, d.spend_cents / d.bad_cac_cents),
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
