// Error rates of a paid-acquisition test, for experiment registration. See docs/spec/10-research-and-ventures.md.
// Sales are modeled as Poisson with mean spend / CAC. A test passes when sales >= threshold.
//   node spec/research/power.ts <spend_dollars> <threshold_sales> <good_cac> <bad_cac>
//   node spec/research/power.ts --example     prints the table the research document cites

function poissonAtLeast(k: number, mean: number): number {
	let term = Math.exp(-mean);
	let below = 0;
	for (let i = 0; i < k; i++) {
		below += term;
		term *= mean / (i + 1);
	}
	return 1 - below;
}

export function errorRates(spend: number, threshold: number, goodCac: number, badCac: number) {
	return {
		falseFail: 1 - poissonAtLeast(threshold, spend / goodCac),
		falsePass: poissonAtLeast(threshold, spend / badCac),
	};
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
} else {
	const [spend, k, good, bad] = process.argv.slice(2).map(Number);
	if ([spend, k, good, bad].some((x) => !Number.isFinite(x) || x <= 0)) {
		console.error("usage: node spec/research/power.ts <spend_dollars> <threshold_sales> <good_cac> <bad_cac>");
		process.exit(2);
	}
	const r = errorRates(spend, k, good, bad);
	console.log(`false fail ${pct(r.falseFail)}, false pass ${pct(r.falsePass)}`);
}
