// Error rates of a paid-acquisition test, for experiment registration. See docs/spec/10-research-and-ventures.md.
// Sales are modeled as Poisson with mean spend / CAC. A test passes when sales >= threshold.
//   node spec/research/power.ts <spend_dollars> <threshold_sales> <good_cac> <bad_cac>
//   node spec/research/power.ts --example     prints the table the research document cites
//   node spec/research/power.ts --check       checks the rates against exact sums, large means included

// P(sales < k), summed in log space. exp(-mean) is 0 in a double above a mean of about 745, so a sum that starts from it
// reads a good offer that cannot make k sales as one that always passes. One step per sale of the threshold.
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

export function errorRates(spend: number, threshold: number, goodCac: number, badCac: number) {
	return {
		falseFail: poissonBelow(threshold, spend / goodCac),
		falsePass: 1 - poissonBelow(threshold, spend / badCac),
	};
}

// The exact P(sales < k) for a mean of p / q, as a ratio of integer sums: term i of e^mean, times n! q^n, is
// p^i q^(n-i) n! / i!. The series stops at n, 40 standard deviations past the mean, where the rest is below 1e-300.
function exactBelow(k: number, spend: bigint, cac: bigint): number {
	const gcd = (a: bigint, b: bigint): bigint => (b ? gcd(b, a % b) : a);
	const [p, q] = [spend / gcd(spend, cac), cac / gcd(spend, cac)];
	const n = Math.ceil(Number(p) / Number(q) + 40 * Math.sqrt(Number(p) / Number(q)) + 50);
	let term = q ** BigInt(n);
	for (let i = 2n; i <= BigInt(n); i++) term *= i;
	let below = 0n;
	let all = 0n;
	for (let i = 0; i <= n; i++) {
		if (i > 0) term = (term * p) / (q * BigInt(i));
		if (i < k) below += term;
		all += term;
	}
	return Number((below * 10n ** 18n) / all) / 1e18;
}

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

if (process.argv.includes("--example")) {
	console.log("spend  threshold  good CAC  bad CAC  false fail  false pass");
	for (const [spend, k, good, bad] of [
		[280, 5, 60, 90],
		[280, 6, 30, 90],
		[280, 4, 30, 90],
		[480, 6, 60, 120],
	]) {
		const r = errorRates(spend, k, good, bad);
		console.log(`$${spend}   ${k}          $${good}       $${bad}      ${pct(r.falseFail).padStart(6)}      ${pct(r.falsePass).padStart(6)}`);
	}
} else if (process.argv.includes("--check")) {
	// In cents: the example rows, then means past 745, then the largest design control registers, 10,000 sales.
	const rows = [
		[28_000, 5, 6_000, 9_000],
		[28_000, 6, 3_000, 9_000],
		[28_000, 4, 3_000, 9_000],
		[48_000, 6, 6_000, 12_000],
		[100_000, 2_000, 100, 300],
		[74_600, 800, 100, 248],
		[1_000_000, 10_000, 100, 200],
		[1_000_000, 9_800, 100, 105],
	];
	const wrong = rows.flatMap(([spend, k, good, bad]) => {
		const r = errorRates(spend, k, good, bad);
		const exact = { falseFail: exactBelow(k, BigInt(spend), BigInt(good)), falsePass: 1 - exactBelow(k, BigInt(spend), BigInt(bad)) };
		const off = Math.max(Math.abs(r.falseFail - exact.falseFail), Math.abs(r.falsePass - exact.falsePass));
		return off <= 1e-9 ? [] : [`${spend} cents, ${k} sales, ${good} against ${bad}: ${JSON.stringify(r)}, exact ${JSON.stringify(exact)}`];
	});
	if (wrong.length) {
		for (const w of wrong) console.log(`FAIL ${w}`);
		process.exit(1);
	}
	console.log(`ok: ${rows.length} designs within 1e-9 of their exact rates`);
} else {
	const [spend, k, good, bad] = process.argv.slice(2).map(Number);
	if ([spend, k, good, bad].some((x) => !Number.isFinite(x) || x <= 0)) {
		console.error("usage: node spec/research/power.ts <spend_dollars> <threshold_sales> <good_cac> <bad_cac>");
		process.exit(2);
	}
	const r = errorRates(spend, k, good, bad);
	console.log(`false fail ${pct(r.falseFail)}, false pass ${pct(r.falsePass)}`);
}
