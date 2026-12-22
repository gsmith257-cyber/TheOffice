// Each playbook sends its session only to views its role reads (docs/spec/06-agents-and-models.md#runtime-contract).
//   node --test packages/control/tools/views.unit.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { loadTaskTypes } from "../tasks/load.ts";
import { TOOLS, VIEWS } from "./tools.ts";
import { viewsOf } from "./views.ts";

test("L125: a playbook names only views that exist and that its role reads, and its type grants query and each tool it names", () => {
	const types = [...loadTaskTypes().types.values()];
	assert.ok(types.length > 30);
	for (const t of types) {
		const title = t.role.replaceAll("-", "_") as RoleTitle;
		const reads = viewsOf(title).map((v) => v.view);
		const named = [...t.playbook.text.matchAll(/((?:`[a-z_]+`(?:,| and|, and)? )+)views?\b/g)].flatMap((m) => [...m[1]!.matchAll(/`([a-z_]+)`/g)].map((x) => x[1]!));
		assert.ok(named.length > 0 || t.name === "none", `${t.name} names a view`);
		for (const v of named) {
			assert.ok(Object.hasOwn(VIEWS, v), `${t.name}: no view is called ${v}`);
			assert.ok(reads.includes(v), `${t.name}: a ${title} does not read ${v}`);
		}
		for (const tool of Object.keys(TOOLS)) if (new RegExp(`\`${tool}\``).test(t.playbook.text)) assert.ok((t.tools as string[]).includes(tool), `${t.name} names ${tool} and does not grant it`);
	}
});

// What a skill or a playbook has a session do by telling a role, or the owner, needs the tool that does it (roles/COMMON.md,
// "Words your skill uses"). A result's review alone tells nobody: its verdict's reason says it (reviewer/acceptance.md).
test("L150: a type told to tell or ask a role grants consult, and one told to tell the owner grants submit", () => {
	const TELL_ROLE = /\b(?:tell|ask) the (?:GM|CEO|Controller|director|Research lead|Platform lead|Compliance)\b/i;
	const TELL_OWNER = /\btell the (?:(?:CEO|Controller) and the )?owner\b(?! role)/i;
	// The Controller's skill tells the owner only of an unexplained effect, a task type of its own.
	const NOT_OWNER = ["controller.monthly_close", "controller.suspense"];
	const seen = { role: 0, owner: 0 };
	for (const t of loadTaskTypes().types.values()) {
		if (t.name === "reviewer.acceptance") continue;
		const text = `${readFileSync(new URL(`../../../roles/${t.skill}/SKILL.md`, import.meta.url), "utf8")}\n${t.playbook.text}`;
		if (TELL_ROLE.test(text)) assert.ok((t.tools as string[]).includes("consult"), `${t.name} is told to ${TELL_ROLE.exec(text)![0]} and does not grant consult`);
		if (TELL_OWNER.test(text) && !NOT_OWNER.includes(t.name)) assert.ok((t.tools as string[]).includes("submit"), `${t.name} is told to ${TELL_OWNER.exec(text)![0]} and does not grant submit`);
		seen.role += Number(TELL_ROLE.test(text));
		seen.owner += Number(TELL_OWNER.test(text));
	}
	assert.ok(seen.role > 20 && seen.owner >= 5, JSON.stringify(seen));
});

test("L130: a type whose role skill tells it to ask with consult grants it", () => {
	for (const t of loadTaskTypes().types.values()) {
		const skill = readFileSync(new URL(`../../../roles/${t.skill}/SKILL.md`, import.meta.url), "utf8");
		if (skill.includes("`consult`")) assert.ok((t.tools as string[]).includes("consult"), `${t.name} runs ${t.skill}, which asks with consult, and does not grant it`);
	}
});

test("L125: the runtime contract lists every view", () => {
	const spec = readFileSync(new URL("../../../docs/spec/06-agents-and-models.md", import.meta.url), "utf8");
	const list = /answers one view of `control`'s: (.*?)\. The view `views`/.exec(spec)![1]!;
	assert.deepEqual([...list.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).sort(), Object.keys(VIEWS).sort());
});
