// Check the company library rules on fixtures.   node spec/library/check.ts
// `failures` runs every case against an implementation of library.ts: this model when run directly, the port in
// packages/core/library from its own test, and control on Postgres from its database test, so all three answer each
// case the same way.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import * as model from "./library.ts";
import type { Instance, Item, SearchRecord, Update } from "./library.ts";

// Each call may answer now or later: the database implementation answers through Postgres.
type Async<F> = F extends (...a: infer A) => infer R ? (...a: A) => R | Promise<R> : never;
export type Implementation = { checkItem: Async<typeof model.checkItem>; acceptResult: Async<typeof model.acceptResult>; updatesFor: Async<typeof model.updatesFor> };

const operating = JSON.parse(readFileSync(new URL("../policy/operating.launch.json", import.meta.url), "utf8"));
export const allowed: string[] = operating.provisioning.open_source_allowed;
export const policy = operating.library;
const h = (c: string) => c.repeat(64);

export const items: Item[] = [
	{ id: "lib_terms", version: "1.0.0", kind: "legal", status: "deprecated", owner_role: "compliance", author: "compliance", reviewer: "independent-reviewer", counsel_confirmed: true, license: "company-owned", files: [{ path: "terms.md", sha256: h("a") }] },
	{ id: "lib_terms", version: "1.1.0", kind: "legal", status: "approved", owner_role: "compliance", author: "compliance", reviewer: "independent-reviewer", counsel_confirmed: true, license: "company-owned", files: [{ path: "terms.md", sha256: h("b") }] },
	{ id: "lib_privacy", version: "1.0.0", kind: "legal", status: "withdrawn", owner_role: "compliance", author: "compliance", reviewer: "independent-reviewer", counsel_confirmed: true, license: "company-owned", files: [{ path: "privacy.md", sha256: h("c") }] },
	{ id: "lib_privacy", version: "2.0.0", kind: "legal", status: "approved", owner_role: "compliance", author: "compliance", reviewer: "independent-reviewer", counsel_confirmed: true, license: "company-owned", files: [{ path: "privacy.md", sha256: h("d") }] },
	{ id: "lib_brand_company", version: "1.0.0", kind: "brand", status: "approved", owner_role: "ceo", author: "designer@company", reviewer: "ceo", license: "company-owned", files: [{ path: "logo.svg", sha256: h("e") }] },
	{ id: "lib_starter", version: "1.0.0", kind: "code", status: "approved", owner_role: "platform-lead", author: "developer@biz_a", reviewer: "platform-lead", license: "MIT", files: [{ path: "gitlab:library/site-starter@v1.0.0", sha256: h("f") }] },
	{ id: "lib_font_display", version: "1.0.0", kind: "brand", status: "approved", owner_role: "gm", author: "designer@biz_a", reviewer: "gm@biz_a", license: "commercial font license, company-wide", terms_case: "case_font_terms", files: [{ path: "display.woff2", sha256: h("2") }] },
	{ id: "lib_footer", version: "0.1.0", kind: "legal", status: "draft", owner_role: "compliance", author: "compliance", license: "company-owned", files: [{ path: "footer.md", sha256: h("1") }] },
];

// Broken items, each refused for its own reason: a change to the approved terms, and the code it must get.
export const ITEM_CASES: [string, Partial<Item>, string][] = [
	["approved by its author", { reviewer: "compliance" }, "self_approved"],
	["approved with no reviewer", { reviewer: undefined }, "unreviewed"],
	["a legal template approved before counsel confirmed it", { counsel_confirmed: false }, "legal_unconfirmed"],
	["a version that is not semver", { version: "v2" }, "bad_version"],
	["a version with a leading zero, which semver forbids", { version: "01.0.0" }, "bad_version"],
	["a license outside the allowed list", { license: "GPL-3.0-only" }, "license_not_allowed"],
	["a license expression with an AND side outside the allowed list", { license: "MIT AND GPL-3.0-only" }, "license_not_allowed"],
	["a third-party asset with no terms case", { license: "commercial font license", terms_case: undefined }, "license_not_allowed"],
	["a file without a hash", { files: [{ path: "terms.md", sha256: "" }] }, "file_unpinned"],
	["a file path with a %, which the executor's read refuses", { files: [{ path: "terms%41.md", sha256: "a".repeat(64) }] }, "file_path"],
	["a file path with a backslash, which the executor's read refuses", { files: [{ path: "docs\\terms.md", sha256: "a".repeat(64) }] }, "file_path"],
	["a file path that leaves its item's tree", { files: [{ path: "../terms.md", sha256: "a".repeat(64) }] }, "file_path"],
	["an unknown kind", { kind: "music" as any }, "unknown_kind"],
	["no owner role", { owner_role: "" }, "no_owner_role"],
];

// Reuse before create: whether the task type's output is a kind the library holds, the result's search record, and
// the code it is refused with, or null when it is accepted.
const rec = (decision: SearchRecord["decision"], considered = ["lib_terms", "lib_privacy"]): SearchRecord => ({ query: "terms of service for a subscription", considered, decision });
export const RESULT_CASES: [string, boolean, SearchRecord | undefined, string | null][] = [
	["reuse of an approved item", true, rec({ kind: "reuse", item: "lib_terms", version: "1.1.0" }), null],
	["adapting a deprecated version", true, rec({ kind: "adapt", item: "lib_terms", version: "1.0.0" }), null],
	["something new, with a reason", true, rec({ kind: "new", reason: "no template covers usage-based billing" }), null],
	["a task type the library does not hold needs no search", false, undefined, null],
	["no search record", true, undefined, "missing_search"],
	["an empty query", true, { ...rec({ kind: "new", reason: "x" }), query: " " }, "missing_search"],
	["something new with no reason", true, rec({ kind: "new", reason: "" }), "new_without_reason"],
	["reuse of a deprecated version", true, rec({ kind: "reuse", item: "lib_terms", version: "1.0.0" }), "not_reusable"],
	["reuse of a withdrawn version", true, rec({ kind: "reuse", item: "lib_privacy", version: "1.0.0" }), "not_reusable"],
	["reuse of a draft", true, rec({ kind: "reuse", item: "lib_footer", version: "0.1.0" }, ["lib_footer"]), "not_reusable"],
	["reuse of a version that does not exist", true, rec({ kind: "reuse", item: "lib_terms", version: "9.0.0" }), "unknown_item"],
	["reuse of an item the search never considered", true, rec({ kind: "reuse", item: "lib_starter", version: "1.0.0" }), "decision_not_considered"],
];

export const instances: Instance[] = [
	{ business: "biz_a", item: "lib_terms", version: "1.0.0" },
	{ business: "biz_a", item: "lib_privacy", version: "1.0.0" },
	{ business: "biz_b", item: "lib_terms", version: "1.1.0" },
	{ business: "biz_b", item: "lib_starter", version: "1.0.0" },
];
// Newer code versions, approved by the Platform lead: 1.2.0 alone, then 1.10.0 beside 1.9.0.
export const starterAt = (...versions: string[]): Item[] => versions.map((version) => ({ ...items[5]!, version, reviewer: "platform-lead" }));

export async function failures(impl: Implementation): Promise<{ cases: number; failures: string[] }> {
	const failures: string[] = [];
	let cases = 0;
	const expect = (name: string, ok: boolean, detail = "") => {
		cases++;
		if (!ok) failures.push(`${name}${detail ? `: ${detail}` : ""}`);
	};

	// 1. Every fixture item is valid.
	for (const i of items) {
		const p = await impl.checkItem(i, allowed);
		expect(`item ${i.id}@${i.version} is valid`, p.length === 0, JSON.stringify(p));
	}

	// 2. Broken items are refused for their own reason.
	for (const [name, change, code] of ITEM_CASES) {
		const got = (await impl.checkItem({ ...items[1]!, ...change }, allowed)).map((p) => p.code);
		expect(`refused item: ${name}`, got.includes(code), `got [${got}], want ${code}`);
	}

	// 3. Reuse before create.
	for (const [name, reusable, record, code] of RESULT_CASES) {
		const got = (await impl.acceptResult(reusable, record, items)).map((p) => p.code);
		expect(`${code ? "refused" : "accepted"}: ${name}`, code === null ? got.length === 0 : got.includes(code), `got [${got}]`);
	}

	// 4. Updates reach every venture on an older version.
	const ups = await impl.updatesFor(items, instances, policy);
	const up = (b: string, i: string) => ups.find((u: Update) => u.business === b && u.item === i);
	expect("an older legal version is due in the legal window", up("biz_a", "lib_terms")?.due_days === policy.legal_update_days && up("biz_a", "lib_terms")?.to === "1.1.0", JSON.stringify(up("biz_a", "lib_terms")));
	expect("a withdrawn legal version is due now and blocks checkout", up("biz_a", "lib_privacy")?.due_days === 0 && up("biz_a", "lib_privacy")?.blocks_checkout === true && up("biz_a", "lib_privacy")?.to === "2.0.0");
	expect("instances on the newest version get no task", !up("biz_b", "lib_terms") && !up("biz_b", "lib_starter"));
	expect("exactly two update tasks", ups.length === 2, String(ups.length));
	const u = (await impl.updatesFor([...items, ...starterAt("1.2.0")], instances, policy)).find((x: Update) => x.item === "lib_starter");
	expect("a new code version is due in the general window", u?.due_days === policy.update_days && u?.blocks_checkout === false && u?.to === "1.2.0", JSON.stringify(u));
	const n = (await impl.updatesFor([...items, ...starterAt("1.10.0", "1.9.0")], instances, policy)).find((x: Update) => x.item === "lib_starter");
	expect("versions compare numerically, not as text", n?.to === "1.10.0", JSON.stringify(n));
	const withdrawn = [...items.filter((i) => i.id !== "lib_starter"), { ...items[5]!, status: "withdrawn" as const }, ...starterAt("1.1.0")];
	const x = (await impl.updatesFor(withdrawn, instances, policy)).find((y: Update) => y.item === "lib_starter");
	expect("a withdrawn code version is due now and holds no checkout", x?.due_days === 0 && x?.blocks_checkout === false && x?.to === "1.1.0", JSON.stringify(x));
	return { cases, failures };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const { failures: errors } = await failures(model);
	console.log(errors.length ? errors.join("\n") : `ok: ${items.length} items valid, ${ITEM_CASES.length} broken items refused, ${RESULT_CASES.length} reuse cases decided, updates reach every older instance`);
	process.exit(errors.length ? 1 : 0);
}
