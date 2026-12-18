// Monte Carlo of a subscription pilot's cash path. Plain seeded code: no model calls, so a run costs CPU seconds, not usage.
// See docs/spec/10-research-and-ventures.md, "The research team".
//   node spec/research/simulate.ts <inputs.json>   simulate a quant model's inputs
//   node spec/research/simulate.ts --example       the $49 digest example from the research document
//   node spec/research/simulate.ts --check         determinism and accuracy checks
import { readFileSync } from "node:fs";

export interface Inputs {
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
}

export interface Result {
	mean_net: number;
	p10_net: number;
	p50_net: number;
	p90_net: number;
	p_break_even: number;
	p_signal: number;
	expected_loss: number;
}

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

export function simulate(x: Inputs): Result {
	const r = rng(x.seed);
	const nets: number[] = [];
	let signals = 0;
	for (let run = 0; run < x.runs; run++) {
		const cac = triangular(r(), x.cac);
		let subscribers = 0;
		let sales = 0;
		let net = 0;
		for (let m = 0; m < x.months; m++) {
			const added = poisson(x.monthly_spend / cac, r);
			sales += added;
			const kept = added - binomial(added, x.first_month_refund, r);
			subscribers = binomial(subscribers, 1 - x.monthly_churn, r) + kept;
			net += subscribers * (x.price - x.variable_cost) - x.monthly_spend;
		}
		nets.push(net);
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
	};
}

const example: Inputs = {
	price: 49,
	variable_cost: 9,
	monthly_spend: 140,
	months: 3,
	cac: { low: 30, mode: 60, high: 120 },
	monthly_churn: 0.25,
	first_month_refund: 0.1,
	signal_sales: 5,
	runs: 20_000,
	seed: 42,
};

const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(0)}`;
const pct = (n: number) => `${(100 * n).toFixed(1)}%`;
const show = (r: Result) =>
	`net over the window: mean ${usd(r.mean_net)}, P10 ${usd(r.p10_net)}, median ${usd(r.p50_net)}, P90 ${usd(r.p90_net)}\n` +
	`chance of breaking even ${pct(r.p_break_even)}, chance of reaching the signal ${pct(r.p_signal)}, expected loss ${usd(r.expected_loss)}`;

// Imported, as the simulation runner's tests import it to compare their code with this one, it runs nothing.
const arg = import.meta.main ? process.argv[2] : undefined;
if (arg === "--example") {
	console.log(show(simulate(example)));
} else if (arg === "--check") {
	const failures: string[] = [];
	const a = simulate(example);
	const b = simulate(example);
	if (JSON.stringify(a) !== JSON.stringify(b)) failures.push("the same seed gave two different results");
	// A fixed $50 CAC, no churn, no refunds, one month, $500 spend: 10 subscribers expected, so the mean net is 10 x $40 - $500 = -$100.
	const fixed = simulate({ ...example, cac: { low: 50, mode: 50, high: 50 }, monthly_churn: 0, first_month_refund: 0, months: 1, monthly_spend: 500 });
	if (Math.abs(fixed.mean_net - -100) > 3) failures.push(`the fixed-CAC mean is ${fixed.mean_net.toFixed(2)}, want -100 within 3`);
	// With 10 customers expected, P(at least 5 sales) = 1 - P(Poisson(10) <= 4) = 0.9707.
	if (Math.abs(fixed.p_signal - 0.9707) > 0.01) failures.push(`the fixed-CAC signal chance is ${fixed.p_signal.toFixed(4)}, want 0.9707 within 0.01`);
	const base = { ...example, cac: { low: 50, mode: 50, high: 50 }, monthly_spend: 500 };
	// Half of new subscribers refunded: 5 kept, so -$300.
	const refunds = simulate({ ...base, monthly_churn: 0, first_month_refund: 0.5, months: 1 });
	if (Math.abs(refunds.mean_net - -300) > 3) failures.push(`the refund case mean is ${refunds.mean_net.toFixed(2)}, want -300 within 3`);
	// 20% churn over two months: 10 subscribers, then 8 + 10 = 18, so -$100 then +$220, net +$120.
	const churn = simulate({ ...base, monthly_churn: 0.2, first_month_refund: 0, months: 2 });
	if (Math.abs(churn.mean_net - 120) > 5) failures.push(`the churn case mean is ${churn.mean_net.toFixed(2)}, want 120 within 5`);
	// A spread of acquisition costs around $50 buys more customers than a fixed $50, because the mean of 1/CAC exceeds 1/mean CAC.
	const spread = simulate({ ...base, cac: { low: 20, mode: 50, high: 80 }, monthly_churn: 0, first_month_refund: 0, months: 1 });
	if (!(spread.mean_net - fixed.mean_net > 10)) failures.push(`a spread of acquisition costs gave ${spread.mean_net.toFixed(2)}, want more than ${(fixed.mean_net + 10).toFixed(2)}`);
	const dearer = simulate({ ...example, cac: { low: 60, mode: 90, high: 150 } });
	if (!(dearer.mean_net < a.mean_net && dearer.p_signal < a.p_signal)) failures.push("a dearer acquisition cost did not lower the mean and the signal chance");
	console.log(failures.length ? failures.join("\n") : "ok: deterministic, accurate on the fixed case, and monotonic in acquisition cost");
	process.exit(failures.length ? 1 : 0);
} else if (arg) {
	console.log(show(simulate(JSON.parse(readFileSync(arg, "utf8")))));
} else if (import.meta.main) {
	console.error("usage: node spec/research/simulate.ts <inputs.json> | --example | --check");
	process.exit(2);
}
