// The drafts a session may send, as the `records` view lists them (drafts.ts), against the parser that judges them.
//   node --test packages/control/tools/drafts.unit.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDraft } from "../../core/authority/action.ts";
import { ACTION_KINDS, type ActionKind } from "../../core/authority/kinds.ts";
import { parseManifest } from "../../core/connector/manifest.ts";
import { parsePlan as parseChangePlan } from "../../core/infra/plan.ts";
import { parsePlan as parseProvisioning } from "../../core/provisioning/plan.ts";
import { CHANGE_PLAN, DRAFTS, draftsOf, MADE_ELSEWHERE, MANIFEST, PACKETS, PROVISIONING_PLAN, UNBUILT } from "./drafts.ts";
import { recordsOf } from "./records.ts";

const errors = (raw: unknown): string[] => {
	const r = parseDraft(raw);
	return r.ok ? [] : r.errors;
};
// The fields a kind's parser misses in an empty draft, less those control fills in.
const missing = (kind: string) => new Set(errors({ kind }).map((e) => /^action\.([a-z0-9_]+)/.exec(e)![1]!).filter((f) => f !== "entity" && f !== "business"));

test("L152: every action kind is one a session drafts, one another path makes or one authority always refuses, and each draft lists exactly its parser's fields", () => {
	assert.deepEqual([...Object.keys(DRAFTS), ...MADE_ELSEWHERE, ...UNBUILT].sort(), Object.keys(ACTION_KINDS).sort());
	for (const { kind, fields } of draftsOf("compliance")) {
		const required = Object.keys(fields).filter((f) => !f.endsWith("?"));
		// The text of a message goes beside the draft, and control writes its hash into it.
		const parser = missing(kind);
		if (kind === "mail.send") parser.delete("body_sha256");
		// The parser takes a purchase that says nothing to the owner, and server.ts asks every session to (L163).
		if (kind === "purchase") parser.add("instructions");
		assert.deepEqual(new Set(required), parser, kind);
		for (const f of Object.keys(fields).filter((x) => x.endsWith("?")).map((x) => x.slice(0, -1)))
			assert.ok(!errors({ kind, [f]: 0 }).includes(`action.${f} is not a field`), `${kind} takes ${f}`);
	}
});

test("L152: only Compliance is offered a contact change, and every other kind is any role's to ask for", () => {
	const kinds = (t: "gm" | "compliance") => draftsOf(t).map((d) => d.kind as ActionKind);
	assert.ok(kinds("compliance").includes("customer.change_contact"));
	assert.deepEqual(kinds("gm"), kinds("compliance").filter((k) => k !== "customer.change_contact"));
});

// Each field a parser misses in an empty record, by its last name, must stand in the text a session reads.
const names = (text: string, errs: readonly string[], skip: readonly string[] = []) => {
	assert.ok(errs.length > 3);
	for (const e of errs) {
		const field = /^([A-Za-z_.[\]0-9]+) /.exec(e)![1]!.split(".").at(-1)!;
		if (!skip.includes(field)) assert.match(text, new RegExp(`\\b${field}\\??:|[,{] ${field}\\??[,}: ]`), `${field}: ${e}`);
	}
};
const problems = <T>(r: { ok: true; value: T } | { ok: false; errors: readonly string[] }) => (r.ok ? [] : r.errors);

test("L152: the shapes of a change plan, a provisioning plan and a manifest name each field their parsers need", () => {
	names(CHANGE_PLAN, problems(parseChangePlan({})), ["entity", "business"]);
	names(CHANGE_PLAN, problems(parseChangePlan({ resources: [{ template: {} }], cost: { terms: {} }, network: {}, lifetime: {} })), ["entity", "business"]);
	names(PROVISIONING_PLAN, [...problems(parseProvisioning({ steps: [] })), ...problems(parseProvisioning({ steps: [{}] }))], ["business"]);
	names(MANIFEST, problems(parseManifest({})));
	names(MANIFEST, problems(parseManifest({ auth: {}, automated_access: {}, retry: {}, account: {}, usage_feed: {}, effects_feed: {}, operations: { "account.read": {} } })));
	for (const text of [PROVISIONING_PLAN, PACKETS]) assert.ok(text.includes(MANIFEST));
});

test("L152: the plans' texts stand in the records view of the roles that file them, and nowhere else", () => {
	const kinds = (t: Parameters<typeof recordsOf>[0]) => recordsOf(t, false).submit;
	const field = (t: Parameters<typeof recordsOf>[0], kind: string) => Object.values(kinds(t).find((k) => k.kind === kind)?.fields ?? {}).join(" ");
	assert.ok(field("gm", "provisioning.plan").includes(PROVISIONING_PLAN));
	for (const t of ["gm", "platform_lead"] as const) for (const k of ["change.plan", "provisioning.change"]) assert.ok(field(t, k).includes(CHANGE_PLAN), `${t} ${k}`);
	assert.ok(field("research_lead", "pitch.file").includes(PACKETS));
	for (const t of ["ceo", "controller", "worker"] as const) assert.ok(!kinds(t).some((k) => k.kind === "provisioning.plan"), t);
});
