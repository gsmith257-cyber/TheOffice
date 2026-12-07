// Loading a role skill into a session, per roles/README.md#how-the-runner-loads-a-skill and gate G-67. The working
// directory gets roles/COMMON.md and exactly one role skill, plus the plain third-party skills that skill names in `uses`;
// a third-party plugin such as pstack loads whole from its pinned copy with --plugin-dir. A run whose identity is not in
// the skill's runs_as is refused before anything is written.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tool } from "./usage.ts";

export type Skill = { name: string; runs_as: readonly string[]; uses: readonly string[]; tier: string; text: string; sha256: string };
export type ThirdParty = { name: string; commit: string; path: string; invoke: string; routes: readonly Tool[] };

export class Refused extends Error {
	readonly reason: string;
	constructor(reason: string, message: string) {
		super(message);
		this.reason = reason;
	}
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function loadSkill(rolesDir: string, name: string): Skill {
	if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new Refused("unknown_skill", `${name} is not a skill name`);
	const file = join(rolesDir, name, "SKILL.md");
	if (!existsSync(file)) throw new Refused("unknown_skill", `roles/${name}/SKILL.md does not exist`);
	const text = readFileSync(file, "utf8");
	const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
	const field = (k: string) => new RegExp(`^${k}:\\s*(.*)$`, "m").exec(front)?.[1];
	if (field("name") !== name) throw new Refused("unknown_skill", `roles/${name}/SKILL.md names another skill`);
	return { name, runs_as: list(field("runs_as")), uses: list(field("uses")), tier: field("tier") ?? "", text, sha256: sha256(text) };
}

export function loadThirdParty(rolesDir: string): ThirdParty[] {
	const raw = JSON.parse(readFileSync(join(rolesDir, "third-party.json"), "utf8")) as { skills: ThirdParty[] };
	return raw.skills.map(({ name, commit, path, invoke, routes }) => ({ name, commit, path, invoke, routes }));
}

export type Staged = {
	// --plugin-dir paths, one per third-party plugin the skill uses.
	plugins: readonly string[];
	// The commands the session opens with: a plugin skill that cannot start itself, such as /pstack:poteto-mode.
	opensWith: string | null;
	// COMMON.md and the skill, which the CLI also gets as its instructions (launch.ts).
	instructions: string;
};

export type StageInput = {
	rolesDir: string;
	workDir: string;
	skill: Skill;
	identity: string;
	tool: Tool;
	// The image's pinned third-party copies: <root>/<name>/<commit>/ holds the source at that commit.
	thirdPartyRoot: string;
	thirdParty: readonly ThirdParty[];
};

// A role outside the skill's runs_as may not run it (G-67).
export function mayRun(skill: Skill, identity: string): void {
	if (!skill.runs_as.includes(identity)) throw new Refused("not_runs_as", `${identity} may not run skill ${skill.name}: its runs_as is ${skill.runs_as.join(", ")}`);
}

export function stage(s: StageInput): Staged {
	mayRun(s.skill, s.identity);
	const used = s.skill.uses.map((u) => {
		const t = s.thirdParty.find((x) => x.name === u);
		if (!t) throw new Refused("unknown_third_party", `${s.skill.name} uses ${u}, which roles/third-party.json does not pin`);
		if (!t.routes.includes(s.tool)) throw new Refused("wrong_route", `${u} does not load on ${s.tool}`);
		const dir = join(s.thirdPartyRoot, t.name, t.commit, t.path);
		if (!existsSync(dir)) throw new Refused("third_party_missing", `the image holds no copy of ${u} at ${t.commit}`);
		return { t, dir, plugin: existsSync(join(dir, ".claude-plugin", "plugin.json")) };
	});
	const common = readFileSync(join(s.rolesDir, "COMMON.md"), "utf8");
	mkdirSync(s.workDir, { recursive: true });
	writeFileSync(join(s.workDir, "COMMON.md"), common, { flag: "wx" });
	if (s.tool === "claude-code") {
		mkdirSync(join(s.workDir, ".claude", "skills", s.skill.name), { recursive: true });
		writeFileSync(join(s.workDir, ".claude", "skills", s.skill.name, "SKILL.md"), s.skill.text, { flag: "wx" });
		for (const u of used.filter((u) => !u.plugin)) cpSync(u.dir, join(s.workDir, ".claude", "skills", u.t.name), { recursive: true, errorOnExist: true, force: false });
	} else {
		// Codex reads AGENTS.md from its working directory as the session's instructions.
		writeFileSync(join(s.workDir, "AGENTS.md"), `${common}\n${s.skill.text}`, { flag: "wx" });
		for (const u of used.filter((u) => !u.plugin)) cpSync(u.dir, join(s.workDir, ".agents", "skills", u.t.name), { recursive: true, errorOnExist: true, force: false });
	}
	const plugins = used.filter((u) => u.plugin);
	return {
		plugins: plugins.map((u) => u.dir),
		opensWith: plugins.find((u) => u.t.invoke.startsWith(`/${u.t.name}:`))?.t.invoke ?? null,
		instructions: `${common}\n${s.skill.text}`,
	};
}
