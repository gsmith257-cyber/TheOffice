// The designer sandbox image (build plan PR-12e, gate G-80): its build definition pins each third-party skill at the
// commit roles/third-party.json pins, bakes impeccable's engine at the version and SHA-256 the pinned checkout's
// engine-checksums.txt records, and sets the switches that keep live mode, telemetry and the update check off. What the
// code controls is checked here; building the image is the operator's.
//   node packages/runner/sandbox/image.ts --verify ENGINE_FILE CHECKSUMS_FILE   verify a binary at build time
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ENGINE_PATH, IMPECCABLE_ENV, NETWORK, sameSet } from "./sandbox.ts";

export type ImageDef = {
	skills: { name: string; commit: string; path: string; dest: string }[];
	engine: { version: string; asset: string; sha256: string; manifest_line: string; dest: string };
	env: Record<string, string>;
	files: Record<string, string>;
	network: string[];
	steps: string[];
};
export type ThirdParty = { skills: { name: string; commit: string; path: string }[] };

export const DESIGNER: ImageDef = JSON.parse(readFileSync(new URL("./designer.image.json", import.meta.url), "utf8"));
export const THIRD_PARTY: ThirdParty = JSON.parse(readFileSync(new URL("../../../roles/third-party.json", import.meta.url), "utf8"));

// A step that fetches at build or run time. The image copies vendored sources only.
const FETCH = /\b(npx|curl|wget|npm (i|install|ci|exec)|pnpm (i|install|add|dlx)|yarn( (add|install|dlx))?|bunx|bun (add|install|x)|pip3? install|apt(-get)? install|apk add|docker pull|git (clone|fetch|pull)|go (install|get)|urllib|impeccable install)\b|impeccable\.style/;

export function checkImage(d: ImageDef, pins: ThirdParty = THIRD_PARTY): string[] {
	const out: string[] = [];
	for (const s of d.skills) {
		const pin = pins.skills.find((p) => p.name === s.name);
		if (!pin) out.push(`${s.name} is not in roles/third-party.json`);
		else if (pin.commit !== s.commit || pin.path !== s.path) out.push(`${s.name} is baked at ${s.commit} ${s.path}, not the pinned ${pin.commit} ${pin.path}`);
	}
	if (!d.skills.some((s) => s.name === "impeccable")) out.push("the designer image bakes in impeccable");
	const line = d.engine.manifest_line.trim().split(/\s+/);
	if (line.length !== 3 || line[0] !== d.engine.version || line[1] !== d.engine.asset || line[2] !== d.engine.sha256) out.push("the engine's version, asset and SHA-256 are not its checksum line");
	if (!/^[0-9a-f]{64}$/.test(d.engine.sha256)) out.push("the engine's SHA-256 is 64 lowercase hex digits");
	if (d.engine.dest !== ENGINE_PATH || d.env.IMPECCABLE_BIN !== ENGINE_PATH) out.push(`the engine is baked at ${ENGINE_PATH} and IMPECCABLE_BIN names it`);
	for (const [k, v] of Object.entries(IMPECCABLE_ENV)) if (d.env[k] !== v) out.push(`${k} must be ${v}`);
	const config = d.files["/work/.impeccable/config.json"];
	if (!config || JSON.parse(config).telemetry !== false) out.push("impeccable's config sets telemetry false");
	if (!sameSet(d.network, NETWORK)) out.push(`the image reaches ${NETWORK.join(", ")} only`);
	for (const s of d.steps) if (FETCH.test(s)) out.push(`a build step fetches: ${s}`);
	return out;
}

// The build step's check: the engine binary's SHA-256 is the definition's and the checkout's manifest line's.
export function verifyEngine(binary: Buffer, d: ImageDef, checksums: string): string | null {
	const got = createHash("sha256").update(binary).digest("hex");
	const listed = checksums.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).find((l) => l[0] === d.engine.version && l[1] === d.engine.asset)?.[2];
	if (listed !== d.engine.sha256) return `the checkout lists ${listed ?? "no digest"} for ${d.engine.asset} ${d.engine.version}, the image ${d.engine.sha256}`;
	return got === listed ? null : `the engine binary's SHA-256 is ${got}, not ${listed}`;
}

if (import.meta.main && process.argv[2] === "--verify") {
	const problem = verifyEngine(readFileSync(process.argv[3]!), DESIGNER, readFileSync(process.argv[4]!, "utf8")) ?? checkImage(DESIGNER)[0] ?? null;
	process.stdout.write(problem ? `refused: ${problem}\n` : "ok\n");
	process.exit(problem ? 1 : 0);
}
