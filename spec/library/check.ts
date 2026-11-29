// Check the company library rules on fixtures.   node spec/library/check.ts
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acceptResult, checkItem, updatesFor, type Instance, type Item, type SearchRecord } from "./library.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const operating = JSON.parse(readFileSync(join(root, "spec/policy/operating.launch.json"), "utf8"));
const allowed: string[] = operating.provisioning.open_source_allowed;
const policy = operating.library;

const errors: string[] = [];
const expect = (name: string, ok: boolean, detail = "") => {
	if (!ok) errors.push(`${name}${detail ? `: ${detail}` : ""}`);
};
const h = (c: string) => c.repeat(64);

const items: Item[] = [
	{ id: "lib_terms", version: "1.0.0", kind: "legal", status: "deprecated", owner_role: "compliance", author: "compliance", reviewer: "independent-reviewer", counsel_confirmed: true, license: "company-owned", files: [{ path: "terms.md", sha256: h("a") }] },
	{ id: "lib_terms", version: "1.1.0", kind: "legal", status: "approved", owner_role: "compliance", author: "compliance", reviewer: "independent-reviewer", counsel_confirmed: true, license: "company-owned", files: [{ path: "terms.md", sha256: h("b") }] },
	{ id: "lib_privacy", version: "1.0.0", kind: "legal", status: "withdrawn", owner_role: "compliance", author: "compliance", reviewer: "independent-reviewer", counsel_confirmed: true, license: "company-owned", files: [{ path: "privacy.md", sha256: h("c") }] },
	{ id: "lib_privacy", version: "2.0.0", kind: "legal", status: "approved", owner_role: "compliance", author: "compliance", reviewer: "independent-reviewer", counsel_confirmed: true, license: "company-owned", files: [{ path: "privacy.md", sha256: h("d") }] },
	{ id: "lib_brand_company", version: "1.0.0", kind: "brand", status: "approved", owner_role: "ceo", author: "designer@company", reviewer: "ceo", license: "company-owned", files: [{ path: "logo.svg", sha256: h("e") }] },
	{ id: "lib_starter", version: "1.0.0", kind: "code", status: "approved", owner_role: "platform-lead", author: "developer@biz_a", reviewer: "platform-lead", license: "MIT", files: [{ path: "gitlab:library/site-starter@v1.0.0", sha256: h("f") }] },
	{ id: "lib_font_display", version: "1.0.0", kind: "brand", status: "approved", owner_role: "gm", author: "designer@biz_a", reviewer: "gm@biz_a", license: "commercial font license, company-wide", terms_case: "case_font_terms", files: [{ path: "display.woff2", sha256: h("2") }] },
	{ id: "lib_footer", version: "0.1.0", kind: "legal", status: "draft", owner_role: "compliance", author: "compliance", license: "company-owned", files: [{ path: "footer.md", sha256: h("1") }] },
];

// 1. Every fixture item is valid.
for (const i of items) {
	const p = checkItem(i, allowed);
	expect(`item ${i.id}@${i.version} is valid`, p.length === 0, JSON.stringify(p));
}

// 2. Broken items are refused for their own reason.
const base = items[1];
const ITEM_CASES: [string, Partial<Item>, string][] = [
	["approved by its author", { reviewer: "compliance" }, "self_approved"],
	["approved with no reviewer", { reviewer: undefined }, "unreviewed"],
	["a legal template approved before counsel confirmed it", { counsel_confirmed: false }, "legal_unconfirmed"],
	["a version that is not semver", { version: "v2" }, "bad_version"],
	["a license outside the allowed list", { license: "GPL-3.0-only" }, "license_not_allowed"],
	["a third-party asset with no terms case", { license: "commercial font license", terms_case: undefined }, "license_not_allowed"],
	["a file without a hash", { files: [{ path: "terms.md", sha256: "" }] }, "file_unpinned"],
	["an unknown kind", { kind: "music" as any }, "unknown_kind"],
	["no owner role", { owner_role: "" }, "no_owner_role"],
];
for (const [name, change, code] of ITEM_CASES) {
	const got = checkItem({ ...base, ...change }, allowed).map((p) => p.code);
	expect(`refused item: ${name}`, got.includes(code), `got [${got}], want ${code}`);
}

// 3. Reuse before create.
const rec = (decision: SearchRecord["decision"], considered = ["lib_terms", "lib_privacy"]): SearchRecord => ({ query: "terms of service for a subscription", considered, decision });
const RESULT_CASES: [string, boolean, SearchRecord | undefined, string | null][] = [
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
for (const [name, reusable, record, code] of RESULT_CASES) {
	const got = acceptResult(reusable, record, items).map((p) => p.code);
	expect(`${code ? "refused" : "accepted"}: ${name}`, code === null ? got.length === 0 : got.includes(code), `got [${got}]`);
}

// 4. Updates reach every venture on an older version.
const instances: Instance[] = [
	{ business: "biz_a", item: "lib_terms", version: "1.0.0" },
	{ business: "biz_a", item: "lib_privacy", version: "1.0.0" },
	{ business: "biz_b", item: "lib_terms", version: "1.1.0" },
	{ business: "biz_b", item: "lib_starter", version: "1.0.0" },
];
const ups = updatesFor(items, instances, policy);
const up = (b: string, i: string) => ups.find((u) => u.business === b && u.item === i);
expect("an older legal version is due in the legal window", up("biz_a", "lib_terms")?.due_days === policy.legal_update_days && up("biz_a", "lib_terms")?.to === "1.1.0", JSON.stringify(up("biz_a", "lib_terms")));
expect("a withdrawn legal version is due now and blocks checkout", up("biz_a", "lib_privacy")?.due_days === 0 && up("biz_a", "lib_privacy")?.blocks_checkout === true && up("biz_a", "lib_privacy")?.to === "2.0.0");
expect("instances on the newest version get no task", !up("biz_b", "lib_terms") && !up("biz_b", "lib_starter"));
expect("exactly two update tasks", ups.length === 2, String(ups.length));
{
	const more = [...items, { ...items[5], version: "1.2.0", reviewer: "platform-lead" }];
	const u = updatesFor(more, instances, policy).find((x) => x.item === "lib_starter");
	expect("a new code version is due in the general window", u?.due_days === policy.update_days && u?.blocks_checkout === false && u?.to === "1.2.0", JSON.stringify(u));
	expect("versions compare numerically, not as text", updatesFor([...items, { ...items[5], version: "1.10.0", reviewer: "platform-lead" }, { ...items[5], version: "1.9.0", reviewer: "platform-lead" }], instances, policy).find((x) => x.item === "lib_starter")?.to === "1.10.0");
}

console.log(errors.length ? errors.join("\n") : `ok: ${items.length} items valid, ${ITEM_CASES.length} broken items refused, ${RESULT_CASES.length} reuse cases decided, updates reach every older instance`);
process.exit(errors.length ? 1 : 0);
