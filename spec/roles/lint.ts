// Check every runtime role skill against the contract in roles/README.md.
//   node spec/roles/lint.ts            check all skills
//   node spec/roles/lint.ts ceo gm     check only these skills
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
const TIERS = new Set(["small", "fast", "strong", "frontier"]);
const MODEL_IDS = /claude-[a-z0-9]|\b(opus|sonnet|haiku|fable)\b|\bgpt-?[0-9o]|\bo[134]-|gemini|llama|mistral/i;
const SLOP = /—|–|→|\b(additionally|crucial|delve|enhance|foster|leverage|utilize|seamless|robust|pivotal|showcase|testament|underscore|vibrant|simply)\b|\betc\.|\be\.g\.|\bi\.e\./i;

const errors: string[] = [];
const err = (skill: string, msg: string) => errors.push(`${skill}: ${msg}`);

for (const [skill, row] of skills) {
	for (const id of [...row.runsAs, row.reports]) if (id !== "owner" && !specRoles.has(id)) err(skill, `"${id}" is not a role in docs/spec/04-authority.md`);
	if (!row.runsAs.length) err(skill, "the README row names no identity to run as");
}
for (const dir of readdirSync(join(root, "roles"), { withFileTypes: true }))
	if (dir.isDirectory() && !skills.has(dir.name)) errors.push(`roles/${dir.name}: not a skill in roles/README.md`);

const only = process.argv.slice(2);
const targets = only.length ? only : [...skills.keys()];
for (const skill of targets) {
	const row = skills.get(skill);
	if (!row) {
		err(skill, "not a skill in roles/README.md");
		continue;
	}
	const file = join(root, "roles", skill, "SKILL.md");
	if (!existsSync(file)) {
		err(skill, "roles/<skill>/SKILL.md is missing");
		continue;
	}
	const text = readFileSync(file, "utf8");
	const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
	if (!fm) {
		err(skill, "no frontmatter");
		continue;
	}
	const meta: Record<string, string> = {};
	for (const line of fm[1].split("\n")) {
		const m = line.match(/^([a-z_]+):\s*(.*)$/);
		if (m) meta[m[1]] = m[2].trim();
	}
	const keys = Object.keys(meta).join(",");
	if (keys !== "name,description,runs_as,reports_to,tier") err(skill, `frontmatter keys are ${keys}, want name,description,runs_as,reports_to,tier`);
	if (meta.name !== skill) err(skill, `name is "${meta.name}", want "${skill}"`);
	const runsAs = (meta.runs_as ?? "").split(",").map((s) => s.trim()).filter(Boolean);
	if (runsAs.join(",") !== row.runsAs.join(",")) err(skill, `runs_as is "${meta.runs_as}", want "${row.runsAs.join(", ")}"`);
	if (meta.reports_to !== row.reports) err(skill, `reports_to is "${meta.reports_to}", want "${row.reports}"`);
	if (meta.tier !== row.tier || !TIERS.has(meta.tier)) err(skill, `tier is "${meta.tier}", want "${row.tier}"`);
	const desc = meta.description ?? "";
	if (desc.length < 40 || desc.length > 400) err(skill, "description must be 40 to 400 characters");

	const body = text.slice(fm[0].length);
	const found = [...body.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
	if (JSON.stringify(found) !== JSON.stringify(HEADINGS)) err(skill, `headings are [${found.join(", ")}], want [${HEADINGS.join(", ")}]`);
	const sections = body.split(/^## .+$/m).slice(1);
	sections.forEach((sec, i) => {
		if (sec.trim().length < 40) err(skill, `section "${found[i]}" is nearly empty`);
	});
	const section = (name: string) => sections[HEADINGS.indexOf(name)] ?? "";
	if (!/^1\. /m.test(section("How to work"))) err(skill, `"How to work" must be a numbered list`);
	for (const bullet of section("Decision rules").split("\n").filter((l) => /^- /.test(l)))
		if (!/\]\(\.\.\/\.\.\/(docs\/spec|spec)\//.test(bullet)) err(skill, `decision rule without a spec link: "${bullet.slice(0, 70)}"`);
	if (!/^- /m.test(section("Decision rules"))) err(skill, `"Decision rules" must be a bullet list`);

	const lines = text.trimEnd().split("\n").length;
	if (lines > 130) err(skill, `${lines} lines, the limit is 130`);
	const model = text.match(MODEL_IDS);
	if (model) err(skill, `names a model ("${model[0]}"); name a tier instead`);
	const slop = text.match(SLOP);
	if (slop) err(skill, `style: remove "${slop[0]}"`);

	for (const m of text.replace(/```[\s\S]*?```/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
		const link = m[1];
		if (/^https?:/.test(link)) continue;
		const [path, frag] = link.split("#");
		const target = resolve(dirname(file), path);
		if (!existsSync(target)) {
			err(skill, `broken link ${link}`);
			continue;
		}
		if (frag && target.endsWith(".md")) {
			const anchors = new Set(
				[...readFileSync(target, "utf8").matchAll(/^#+\s+(.*)$/gm)].map((h) =>
					h[1].trim().toLowerCase().replace(/[^\w\- ]/g, "").replace(/ /g, "-"),
				),
			);
			if (!anchors.has(frag)) err(skill, `broken anchor ${link}`);
		}
	}
}

console.log(errors.length ? errors.join("\n") : `ok: ${targets.length} skills match the contract`);
process.exit(errors.length ? 1 : 0);
