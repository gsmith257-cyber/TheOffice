// Loads the task-type registry from `task-types/`, with the role skills of `roles/` and the agent tools control serves.
// Load is all or nothing (packages/core/tasks/registry.ts); a refused registry throws with every error.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRegistry, type Registry, type TaskTypeFile } from "../../core/tasks/registry.ts";
import { loadSkill, loadThirdParty, Refused } from "../../runner/skills.ts";
import { TOOL_NAMES } from "../tools/tools.ts";

export const REPO = fileURLToPath(new URL("../../..", import.meta.url));

export class BadRegistry extends Error {}

export function taskTypeFiles(dir: string): TaskTypeFile[] {
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((f) => f.endsWith(".json") && !f.endsWith(".eval.json"))
		.sort()
		.map((f) => ({ path: f.split(sep).join("/"), text: readFileSync(join(dir, f), "utf8") }));
}

export function loadTaskTypes(dir = join(REPO, "task-types"), rolesDir = join(REPO, "roles")): Registry {
	const thirdParty = loadThirdParty(rolesDir);
	const skills = readdirSync(rolesDir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(rolesDir, d.name, "SKILL.md")));
	const r = loadRegistry(taskTypeFiles(dir), {
		agents: [...new Set(skills.flatMap((d) => loadSkill(rolesDir, d.name).runs_as))],
		skill(name) {
			try {
				const s = loadSkill(rolesDir, name);
				return { name: s.name, runs_as: s.runs_as, uses: s.uses, tier: s.tier };
			} catch (e) {
				if (e instanceof Refused) return null;
				throw e;
			}
		},
		invoke: (name) => thirdParty.find((t) => t.name === name)?.invoke ?? null,
		tools: TOOL_NAMES,
		read(path) {
			const file = normalize(join(dir, path));
			return file.startsWith(dir + sep) && existsSync(file) ? readFileSync(file, "utf8") : null;
		},
	});
	if (!r.ok) throw new BadRegistry(`task-types/ does not load:\n${r.errors.join("\n")}`);
	return r.registry;
}
