// Check every runtime role skill against the contract in roles/README.md.
//   node spec/roles/lint.ts            self-test, then check all skills
//   node spec/roles/lint.ts ceo gm     self-test, then check only these skills
// The self-test breaks a copy of the support skill one rule at a time and
// fails unless each broken copy is rejected for that rule.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const readme = readFileSync(join(root, "roles/README.md"), "utf8");
const ids = (cell: string) => [...cell.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]);

type Row = { runsAs: string[]; reports: string; tier: string };
const skills = new Map<string, Row>();
for (const m of readme.matchAll(/^\| `([a-z-]+)` \| [a-z]+ \| ([^|]+) \| ([^|]+) \| ([a-z]+) \|$/gm))
	skills.set(m[1], { runsAs: ids(m[2]), reports: ids(m[3])[0] ?? m[3].trim(), tier: m[4] });

// Every identity a skill runs as, or reports to, must be a role in the authority spec.
const authority = readFileSync(join(root, "docs/spec/04-authority.md"), "utf8");
const rolesTable = authority.slice(authority.indexOf("## Roles at launch"), authority.indexOf("## Permission kinds"));
const specRoles = new Set([...rolesTable.matchAll(/^\| ([A-Za-z][A-Za-z ]+?) \|/gm)].map((m) => m[1].toLowerCase().replace(/ /g, "-")));
specRoles.delete("role");

const HEADINGS = ["Purpose", "You receive", "You produce", "How to work", "Decision rules", "Escalate when", "Never", "Before you submit"];
const KEYS = "name,description,runs_as,reports_to,tier";
const KEYS_WITH_USES = `${KEYS},uses`;

// Third-party skills a role skill may load, pinned by commit, with licenses from the allowed list.
type ThirdParty = { name: string; commit: string; license: string; routes: string[]; used_by: string[]; invoke: string };
const thirdParty: ThirdParty[] = JSON.parse(readFileSync(join(root, "roles/third-party.json"), "utf8")).skills;
const allowedLicenses: string[] = JSON.parse(readFileSync(join(root, "spec/policy/operating.launch.json"), "utf8")).provisioning.open_source_allowed;
const TIERS = new Set(["small", "fast", "strong", "frontier"]);
const MODEL_IDS = /claude-[a-z0-9]|\b(opus|sonnet|haiku|fable)\b|\bgpt-?[0-9o]|\bo[134]-|gemini|llama|mistral/i;
const SLOP = /—|–|→|\b(additionally|crucial|delve|enhance|foster|leverage|utilize|seamless|robust|pivotal|showcase|testament|underscore|vibrant|simply)\b|\betc\.|\be\.g\.|\bi\.e\./i;
const MAX_LINES = 130;

// A dotted name in backticks is a policy key, an event, an action kind or a task type. It must
// resolve in a policy file or appear in backticks somewhere in the spec or its code, outside this lint.
const policies = ["spec/policy/operating.launch.json", "spec/treasury/policy.launch.json"].map((f) => JSON.parse(readFileSync(join(root, f), "utf8")));
const inPolicy = (key: string) =>
	policies.some((p) => key.split(".").reduce((o: any, part) => (o && typeof o === "object" ? o[part] : undefined), p) !== undefined);
const walk = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (["review", "roles"].includes(e.name) ? [] : walk(join(dir, e.name))) : [join(dir, e.name)]));
const specNames = new Set<string>();
for (const f of [...walk(join(root, "docs/spec")), ...walk(join(root, "spec"))].filter((f) => /\.(md|ts)$/.test(f)))
	for (const m of readFileSync(f, "utf8").matchAll(/`([a-z_]+(?:\.[a-z0-9_]+)+)`|"([a-z_]+\.[a-z_]+)"/g)) specNames.add(m[1] ?? m[2]);
const FILE_NAME = /\.(ts|json|md|sh|tla|cfg|py)$/;

const anchorCache = new Map<string, Set<string>>();
const anchors = (file: string) => {
	if (!anchorCache.has(file))
		anchorCache.set(
			file,
			new Set([...readFileSync(file, "utf8").matchAll(/^#+\s+(.*)$/gm)].map((h) => h[1].trim().toLowerCase().replace(/[^\w\- ]/g, "").replace(/ /g, "-"))),
		);
	return anchorCache.get(file)!;
};

function checkSkill(skill: string, row: Row, text: string, file: string): string[] {
	const out: string[] = [];
	const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
	if (!fm) return ["no frontmatter"];
	const meta: Record<string, string> = {};
	for (const line of fm[1].split("\n")) {
		const m = line.match(/^([a-z_]+):\s*(.*)$/);
		if (m) meta[m[1]] = m[2].trim();
	}
	const keys = Object.keys(meta).join(",");
	if (keys !== KEYS && keys !== KEYS_WITH_USES) out.push(`frontmatter keys are ${keys}, want ${KEYS}, optionally followed by uses`);
	const uses = (meta.uses ?? "").split(",").map((x) => x.trim()).filter(Boolean);
	for (const u of uses) {
		const t = thirdParty.find((x) => x.name === u);
		if (!t) out.push(`uses "${u}", which is not in roles/third-party.json`);
		else if (!t.used_by.includes(skill)) out.push(`uses "${u}", but roles/third-party.json does not list ${skill} in its used_by`);
	}
	for (const t of thirdParty) if (t.used_by.includes(skill) && !uses.includes(t.name)) out.push(`roles/third-party.json lists ${skill} for "${t.name}", but its frontmatter does not use it`);
	if (meta.name !== skill) out.push(`name is "${meta.name}", want "${skill}"`);
	const runsAs = (meta.runs_as ?? "").split(",").map((s) => s.trim()).filter(Boolean);
	if (runsAs.join(",") !== row.runsAs.join(",")) out.push(`runs_as is "${meta.runs_as}", want "${row.runsAs.join(", ")}"`);
	if (meta.reports_to !== row.reports) out.push(`reports_to is "${meta.reports_to}", want "${row.reports}"`);
	if (meta.tier !== row.tier || !TIERS.has(meta.tier)) out.push(`tier is "${meta.tier}", want "${row.tier}"`);
	const desc = meta.description ?? "";
	if (desc.length < 40 || desc.length > 400) out.push("description must be 40 to 400 characters");

	const body = text.slice(fm[0].length);
	const found = [...body.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
	if (JSON.stringify(found) !== JSON.stringify(HEADINGS)) out.push(`headings are [${found.join(", ")}], want [${HEADINGS.join(", ")}]`);
	const sections = body.split(/^## .+$/m).slice(1);
	sections.forEach((sec, i) => {
		if (sec.trim().length < 40) out.push(`section "${found[i]}" is nearly empty`);
	});
	const section = (name: string) => (found.indexOf(name) >= 0 ? sections[found.indexOf(name)] : "");
	if (!/^1\. /m.test(section("How to work"))) out.push(`"How to work" must be a numbered list`);
	const rules = section("Decision rules").split("\n").filter((l) => /^- /.test(l));
	if (!rules.length) out.push(`"Decision rules" must be a bullet list`);
	for (const bullet of rules)
		if (!/\]\(\.\.\/\.\.\/(docs\/spec|spec)\//.test(bullet)) out.push(`decision rule without a spec link: "${bullet.slice(0, 70)}"`);

	const lines = text.trimEnd().split("\n").length;
	if (lines > MAX_LINES) out.push(`${lines} lines, the limit is ${MAX_LINES}`);
	return [...out, ...checkText(text, file)];
}

// Checks that apply to every file the runner loads: model names, style, names and links.
function checkText(text: string, file: string): string[] {
	const out: string[] = [];
	const model = text.match(MODEL_IDS);
	if (model) out.push(`names a model ("${model[0]}"); name a tier instead`);
	const slop = text.match(SLOP);
	if (slop) out.push(`style: remove "${slop[0]}"`);
	for (const m of text.matchAll(/`([a-z_]+(?:\.[a-z0-9_]+)+)`/g))
		if (!FILE_NAME.test(m[1]) && !inPolicy(m[1]) && !specNames.has(m[1])) out.push(`unknown name \`${m[1]}\`: not a policy key and not in the spec`);

	for (const m of text.replace(/```[\s\S]*?```/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
		const link = m[1];
		if (/^https?:/.test(link)) continue;
		const [path, frag] = link.split("#");
		const target = resolve(dirname(file), path);
		if (!existsSync(target)) out.push(`broken link ${link}`);
		else if (frag && target.endsWith(".md") && !anchors(target).has(frag)) out.push(`broken anchor ${link}`);
	}
	return out;
}

const errors: string[] = [];

for (const t of thirdParty) {
	if (!/^[0-9a-f]{40}$/.test(t.commit)) errors.push(`roles/third-party.json: ${t.name} is not pinned to a full commit`);
	if (!allowedLicenses.includes(t.license)) errors.push(`roles/third-party.json: ${t.name}'s license ${t.license} is not in provisioning.open_source_allowed`);
	if (!t.routes?.length || !t.invoke?.startsWith("/")) errors.push(`roles/third-party.json: ${t.name} needs its routes and its invocation`);
	for (const u of t.used_by) if (!skills.has(u)) errors.push(`roles/third-party.json: ${t.name} is used by "${u}", which is not a skill`);
}

// roles/COMMON.md is loaded into every session. Its tool list must be the runtime contract's.
const commonFile = join(root, "roles/COMMON.md");
if (!existsSync(commonFile)) errors.push("roles/COMMON.md is missing");
else {
	const common = readFileSync(commonFile, "utf8");
	const contract = readFileSync(join(root, "docs/spec/06-agents-and-models.md"), "utf8");
	const table = contract.slice(contract.indexOf("## Runtime contract"), contract.indexOf("## Scheduling"));
	const specTools = [...table.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]).sort();
	const commonTools = [...common.matchAll(/^- `([a-z_]+)`:/gm)].map((m) => m[1]).sort();
	if (specTools.join() !== commonTools.join()) errors.push(`roles/COMMON.md lists tools [${commonTools}], the runtime contract has [${specTools}]`);
	for (const e of checkText(common, commonFile)) errors.push(`roles/COMMON.md: ${e}`);
}

// Self-test: each mutation of a known-good skill must be rejected with the expected message.
const base = "support";
const baseFile = join(root, "roles", base, "SKILL.md");
const baseRow = skills.get(base);
if (!baseRow || !existsSync(baseFile)) errors.push(`self-test: needs roles/${base}/SKILL.md and its README row`);
else {
	const good = readFileSync(baseFile, "utf8");
	const cut = (text: string, heading: string) => text.replace(new RegExp(`^## ${heading}\\n[\\s\\S]*?(?=^## )`, "m"), "");
	const mutations: [string, (t: string) => string, RegExp][] = [
		["drop the Never section", (t) => cut(t, "Never"), /headings are/],
		["swap two headings", (t) => t.replace("## Escalate when", "## TMP").replace("## Never", "## Escalate when").replace("## TMP", "## Never"), /headings are/],
		["unlinked decision rule", (t) => t.replace("## Decision rules\n\n", "## Decision rules\n\n- Always be polite.\n"), /decision rule without a spec link/],
		["procedure not numbered", (t) => t.replace(/^(\d+)\. /gm, "- "), /must be a numbered list/],
		["wrong tier", (t) => t.replace(/^tier: .*$/m, "tier: frontier"), /tier is/],
		["wrong identity", (t) => t.replace(/^runs_as: .*$/m, "runs_as: ceo"), /runs_as is/],
		["extra frontmatter key", (t) => t.replace(/^tier: (.*)$/m, "tier: $1\nmodel: x"), /frontmatter keys/],
		["names a model", (t) => t.replace("## Purpose\n", "## Purpose\n\nRun this on Opus.\n"), /names a model/],
		["em dash", (t) => t.replace("## Purpose\n", "## Purpose\n\nYou answer — fast.\n"), /style/],
		["broken anchor", (t) => t.replace("05-treasury.md#payment-rails", "05-treasury.md#no-such-heading"), /broken anchor/],
		["broken link", (t) => t.replace("../../docs/spec/05-treasury.md", "../../docs/spec/99-missing.md"), /broken link/],
		["invented policy key", (t) => t.replace("## Purpose\n", "## Purpose\n\nAnswer within `tickets.s9_due_days`.\n"), /unknown name/],
		["uses an unknown third-party skill", (t) => t.replace(/^tier: (.*)$/m, "tier: $1\nuses: magic-kit"), /not in roles\/third-party.json/],
		["too long", (t) => t + "\nfiller\n".repeat(MAX_LINES), /lines, the limit/],
	];
	const clean = checkSkill(base, baseRow, good, baseFile);
	if (clean.length) errors.push(`self-test: the unmutated ${base} skill fails: ${clean.join("; ")}`);
	for (const [name, mutate, want] of mutations) {
		const broken = mutate(good);
		if (broken === good) errors.push(`self-test: mutation "${name}" changed nothing`);
		else if (!checkSkill(base, baseRow, broken, baseFile).some((e) => want.test(e))) errors.push(`self-test: mutation "${name}" was not caught`);
	}
	if (!errors.length) console.log(`ok: self-test caught ${mutations.length} broken copies of ${base}`);
}

for (const [skill, row] of skills) {
	for (const id of [...row.runsAs, row.reports]) if (id !== "owner" && !specRoles.has(id)) errors.push(`${skill}: "${id}" is not a role in docs/spec/04-authority.md`);
	if (!row.runsAs.length) errors.push(`${skill}: the README row names no identity to run as`);
}
for (const dir of readdirSync(join(root, "roles"), { withFileTypes: true }))
	if (dir.isDirectory() && !skills.has(dir.name)) errors.push(`roles/${dir.name}: not a skill in roles/README.md`);

const only = process.argv.slice(2);
const targets = only.length ? only : [...skills.keys()];
for (const skill of targets) {
	const row = skills.get(skill);
	const file = join(root, "roles", skill, "SKILL.md");
	if (!row) errors.push(`${skill}: not a skill in roles/README.md`);
	else if (!existsSync(file)) errors.push(`${skill}: roles/<skill>/SKILL.md is missing`);
	else for (const e of checkSkill(skill, row, readFileSync(file, "utf8"), file)) errors.push(`${skill}: ${e}`);
}

console.log(errors.length ? errors.join("\n") : `ok: ${targets.length} skills match the contract`);
process.exit(errors.length ? 1 : 0);
