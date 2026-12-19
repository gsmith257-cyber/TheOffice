import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ACTION_KINDS, checkAutoApprove, checkRegistry, fixedApprovers, type KindRule } from "./kinds.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));

test("G-19: the registry is well formed, and no kind moves money by bank transfer", () => {
	assert.deepEqual(checkRegistry(), []);
	const planted: Record<string, KindRule> = { ...ACTION_KINDS, "bank.transfer": { ...ACTION_KINDS.purchase, rail: "bank_transfer" } };
	assert.deepEqual(checkRegistry(planted), [{ kind: "bank.transfer", problem: "bank_transfer_rail" }]);
});

test("G-19: the operating policy's auto-approve list passes the lint", () => {
	assert.deepEqual(checkAutoApprove(operating.auto_approve_action_kinds), []);
});

test("G-19: a kind with customer data on the auto-approve list fails, and so does any kind with a bank-transfer rail", () => {
	assert.deepEqual(checkAutoApprove(["mail.send"]), [
		{ kind: "mail.send", problem: "restricted_permission" },
		{ kind: "mail.send", problem: "customer_data" },
	]);
	const registry: Record<string, KindRule> = {
		...ACTION_KINDS,
		"notes.share": { ...ACTION_KINDS["ledger.correction"], permission: "consult", data: ["customer_personal"] },
		"notes.wire": { ...ACTION_KINDS["ledger.correction"], permission: "consult", rail: "bank_transfer" },
		"notes.read": { ...ACTION_KINDS["ledger.correction"], permission: "consult" },
	};
	assert.deepEqual(checkAutoApprove(["notes.share", "notes.wire", "notes.read", "nope"], registry), [
		{ kind: "notes.share", problem: "customer_data" },
		{ kind: "notes.wire", problem: "bank_transfer_rail" },
		{ kind: "nope", problem: "unknown_kind" },
	]);
});

test("G-23: vendor.update_payment_details has the owner as its fixed approver and no standing-authorization cover", () => {
	const k = ACTION_KINDS["vendor.update_payment_details"];
	assert.deepEqual(k.approval, { mode: "all", titles: ["owner"] });
	assert.equal(k.standingCover, false);
});

test("The venture's GM alone approves gitlab.create_project, and library.publish takes its approver from the version's review", () => {
	assert.deepEqual(fixedApprovers("gitlab.create_project"), ["gm"]);
	assert.equal(fixedApprovers("library.publish"), null);
	for (const k of ["gitlab.create_project", "library.publish"] as const) {
		assert.equal(ACTION_KINDS[k].effect, "external", `${k} runs at the executor under a capability`);
		assert.equal(ACTION_KINDS[k].standingCover, false, k);
	}
});
