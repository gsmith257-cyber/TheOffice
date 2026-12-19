// An approved library.publish, run once per capability (B3, docs/spec/19-company-library.md#design-and-code): the
// version's tag `v<version>` on the item's project in the library group, at the commit control resolved, protected so
// nobody can create it again (tags.ts publish). The executor runs it from control's /library/publish port on the
// action control stored for the request, checked against the capability's signed digest. Every call, the tag's reads
// included, is recorded and claimed as infra/claim.ts says, so a replay sends nothing and an owner stop refuses every
// row. A tag at another commit, or a weaker protection the operator must fix, ends the request failed with no call
// that changes anything. A run that GitLab cuts off after its claim records its receipt too, so its request ends
// failed, and a new approval of the same version finds the tag it made and protects it, with no second tag (L49).
import type { KeyObject } from "node:crypto";
import type pg from "pg";
import type { ActionOf } from "../../core/authority/action.ts";
import { type SignedCapability, verifyCapability } from "../../core/authority/capability.ts";
import { digestOf } from "../../core/authority/digest.ts";
import type { LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Call, errorStatus, type Request, requestDigest } from "../connector.ts";
import { capabilityCalls, type ClaimRefusal, Unclaimed } from "../infra/claim.ts";
import type { Send } from "../infra/send.ts";
import { libraryTags, type PublishOutcome } from "./tags.ts";

export type LibraryPublished = PublishOutcome | { ok: false; reason: "bad_capability" | "not_this_action" | "failed" | ClaimRefusal; detail?: string };

export function libraryPublisher(cfg: {
	pool: pg.Pool;
	entity: LegalEntityId;
	controlKey: KeyObject;
	now: () => number;
	// The library group's Send (tags.ts librarySend), whose `record` commits each call's provider.called row first.
	send: (record: (r: Request, c: Call) => Promise<void>) => Send;
}) {
	const iso = () => new Date(cfg.now()).toISOString() as Instant;
	const run = capabilityCalls(cfg);

	return async function publish(signed: SignedCapability, a: ActionOf<"library.publish">): Promise<LibraryPublished> {
		const v = verifyCapability(signed, cfg.controlKey, iso());
		if (!v.ok) return { ok: false, reason: "bad_capability", detail: v.reason ?? v.errors.join("; ") };
		if (v.value.kind !== "library.publish" || v.value.digest !== digestOf(a) || v.value.business !== a.business) return { ok: false, reason: "not_this_action" };
		const { request, capability, nonce } = v.value;
		let claim: { capability: string; nonce: string } | null = { capability, nonce };
		const send = cfg.send(async (r, c) => {
			await run.called({ kind: "library.publish", business: a.business, request, operation: c.operation, call_sha256: requestDigest(r), claim });
			claim = null;
		});
		let out: PublishOutcome;
		try {
			out = await libraryTags(send).publish({ slug: a.slug, version: a.version, commit: a.commit });
		} catch (e) {
			// Refused at its claim: the capability is not this run's, so the run records nothing.
			if (claim !== null) {
				if (e instanceof Unclaimed) return { ok: false, reason: e.reason };
				throw e;
			}
			// Cut off after its claim, by an error answer, a lost one or a stop: the receipt ends the request failed, and a new
			// approval of the version finds the tag this run made, if any, and protects it (L49).
			const status = errorStatus(e);
			const stop = e instanceof Unclaimed ? e.reason : null;
			await run.executed({ business: a.business, request, capability, result: { operation: "library.publish", answer: stop ?? (status ? "refused" : "no_response"), ...(status ? { status } : {}), effect: null, trigger: "no_effect_confirmed", commit: a.commit } });
			return { ok: false, reason: "failed", detail: e instanceof Error ? e.message : String(e) };
		}
		const result = out.ok
			? { operation: "library.tags.create", answer: "effect", effect: null, trigger: "effect_confirmed" as const, tag: out.value.tag, commit: out.value.commit }
			: { operation: "library.tags.create", answer: "refused", reason: out.reason, effect: null, trigger: "no_effect_confirmed" as const, commit: out.commit };
		await run.executed({ business: a.business, request, capability, result });
		return out;
	};
}
