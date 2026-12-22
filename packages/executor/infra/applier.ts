// The executor's Azure applier (build plan PR-12h). control/infra's apply hands it one resource's change under a live
// grant, and it deploys the change's template as an Azure Resource Manager deployment in the resource's group. Right
// before the deployment's PUT, the one call that changes anything, it runs the check control hands it: authority.blockers
// and treasury's recheck again, so a hold, a stop or a release placed since apply's own checks stops the call. The
// deployment's status reads are the lookup of that call and change nothing, so they are not checked again. The
// deployment's name comes from the change's idempotency key, so `lookup` finds a deployment whose answer was lost, which
// is how reconciliation records a change whose call never answered. Every deployment's end goes to `record`.
//
// A `remove` deploys nothing. It deletes the resource by its id with the api-version its own template names, and it is
// done once Resource Manager answers 404 for the resource, as Resource Manager itself checks a deletion
// ("Azure Resource Manager resource group and resource deletion", Microsoft Learn, read 22 December 2026).
import { createHash } from "node:crypto";
import type { Applied, Applier, ApplyCall, Recheck } from "../../core/infra/grant.ts";
import { apiVersionOf, templateSha } from "../../core/infra/plan.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Clock } from "../connector.ts";
import type { Send } from "./send.ts";

export type Deployment = { template: Readonly<Record<string, unknown>>; parameters: Readonly<Record<string, unknown>> };
export type Deployed = { idempotency_key: string; resource: string; name: string; id: string; state: "Succeeded" | "Failed" | "Canceled"; at: number };

export type ApplierConfig = {
	send: Send;
	clock: Clock;
	record: (d: Deployed) => Promise<void>;
	pollMs?: number;
	// How long a deployment may run before apply gives up on it. The change stays in flight for reconciliation.
	timeoutMs?: number;
};

// The ARM deployment of a change (L48): the `infra` library template control handed over with the call, and the
// plan's value of each of its parameters. The template must hash to the SHA-256 the plan names, which the board
// approved under the plan's digest, and the plan gives exactly the template's parameters. Otherwise there is none, and
// the change fails with no call.
export function deployment(call: ApplyCall): Deployment | null {
	const t = call.template;
	if (!t || templateSha(t.body) !== t.sha256) return null;
	const declared = t.body.parameters;
	const names = typeof declared === "object" && declared !== null && !Array.isArray(declared) ? Object.keys(declared).sort() : [];
	if (names.join() !== Object.keys(t.variables).sort().join()) return null;
	return { template: t.body, parameters: Object.fromEntries(names.map((n) => [n, { value: t.variables[n] }])) };
}

// The calls that delete a resource and read whether it is still there. A resource inside another has a longer id, and each
// length is an operation of its own in the manifest. Null when the template is not the plan's or does not name the
// resource's type, so the change fails with no call.
const DEPTHS = ["resource", "child", "grandchild"] as const;
export function removal(call: ApplyCall): { remove: string; read: string; params: Record<string, string>; query: { "api-version": string } } | null {
	const t = call.template;
	const version = t && templateSha(t.body) === t.sha256 ? apiVersionOf(t.body, call.resource) : null;
	const [, , subscription, , group, , namespace, ...rest] = call.resource.split("/");
	const depth = DEPTHS[rest.length / 2 - 1];
	if (!version || !depth) return null;
	const names = ["type", "name", "child_type", "child", "grandchild_type", "grandchild"];
	return { remove: `${depth}.delete`, read: `${depth}.get`, params: { subscription: subscription!, group: group!, namespace: namespace!, ...Object.fromEntries(rest.map((v, i) => [names[i]!, v])) }, query: { "api-version": version } };
}

export const deploymentName = (key: string): string => `office-change-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;

const TERMINAL = ["Succeeded", "Failed", "Canceled"] as const;
type Terminal = (typeof TERMINAL)[number];
const terminal = (s: string): s is Terminal => (TERMINAL as readonly string[]).includes(s);

export function azureApplier(cfg: ApplierConfig): Applier & { lookup(call: ApplyCall): Promise<Applied | "running" | "not_found"> } {
	const pollMs = cfg.pollMs ?? 15_000;
	const timeoutMs = cfg.timeoutMs ?? 30 * 60_000;
	// The deployment's path parameters, from the change's resource id and idempotency key.
	const params = (call: ApplyCall) => {
		const m = /^\/subscriptions\/([^/]+)\/resourcegroups\/([^/]+)\//i.exec(call.resource);
		if (!m) throw new Error(`${call.resource} is not an Azure resource id`);
		return { subscription: m[1]!, group: m[2]!, deployment: deploymentName(call.idempotency_key) };
	};
	type Params = ReturnType<typeof params>;
	const read = async (p: Params) => {
		const got = (await cfg.send({ operation: "deployment.get", params: p, query: {}, body: null, key: null })) as { id?: unknown; properties?: { provisioningState?: unknown } };
		return { id: String(got.id ?? ""), state: String(got.properties?.provisioningState ?? "") };
	};
	const finish = async (call: ApplyCall, p: Params, id: string, state: Terminal): Promise<Applied> => {
		await cfg.record({ idempotency_key: call.idempotency_key, resource: call.resource, name: p.deployment, id, state, at: cfg.clock.now() });
		return { receipt: id, outcome: state === "Succeeded" ? "succeeded" : "failed" };
	};
	const missing = (e: unknown): null => {
		if ((e as { status?: number }).status === 404) return null;
		throw e;
	};
	type Removal = NonNullable<ReturnType<typeof removal>>;
	// The resource as Resource Manager reads it now, or null once it is gone.
	const found = (x: Removal) => cfg.send({ operation: x.read, params: x.params, query: x.query, body: null, key: null }).then((got) => got as { properties?: { provisioningState?: unknown } }, missing);
	const removed = async (call: ApplyCall): Promise<Applied> => {
		const name = deploymentName(call.idempotency_key);
		await cfg.record({ idempotency_key: call.idempotency_key, resource: call.resource, name, id: call.resource, state: "Succeeded", at: cfg.clock.now() });
		return { receipt: `removed/${name}`, outcome: "succeeded" };
	};
	async function remove(call: ApplyCall, recheck: Recheck): Promise<Applied> {
		const x = removal(call);
		if (!x) return { receipt: `no-template/${deploymentName(call.idempotency_key)}`, outcome: "failed" };
		const refused = await recheck(new Date(cfg.clock.now()).toISOString() as Instant);
		if (refused) return { outcome: "refused", refused };
		// One already gone answers 404 or 204.
		await cfg.send({ operation: x.remove, params: x.params, query: x.query, body: null, key: call.idempotency_key }).catch(missing);
		const until = cfg.clock.now() + timeoutMs;
		while (await found(x)) {
			if (cfg.clock.now() >= until) throw new Error(`${call.resource} is still there ${timeoutMs / 60_000} minutes after its removal`);
			await cfg.clock.sleep(pollMs);
		}
		return removed(call);
	}
	return {
		async apply(call, recheck) {
			if (call.change === "remove") return remove(call, recheck);
			const p = params(call);
			const d = deployment(call);
			if (!d) return { receipt: `no-template/${p.deployment}`, outcome: "failed" };
			const refused = await recheck(new Date(cfg.clock.now()).toISOString() as Instant);
			if (refused) return { outcome: "refused", refused };
			await cfg.send({ operation: "deployment.put", params: p, query: {}, body: { properties: { mode: "Incremental", template: d.template, parameters: d.parameters } }, key: call.idempotency_key });
			const until = cfg.clock.now() + timeoutMs;
			for (;;) {
				const s = await read(p);
				if (terminal(s.state)) return finish(call, p, s.id, s.state);
				if (cfg.clock.now() >= until) throw new Error(`deployment ${p.deployment} is still ${s.state || "unknown"} after ${timeoutMs / 60_000} minutes`);
				await cfg.clock.sleep(pollMs);
			}
		},
		// The change's deployment, if it ended; `running` while it runs; `not_found` when no deployment of that name exists,
		// so reconciliation can withdraw a call that never landed once the manifest's max_landing_seconds have passed. A
		// removal ended once its resource is gone, and one whose resource is there and not deleting may never have landed.
		async lookup(call) {
			if (call.change === "remove") {
				const x = removal(call);
				const there = x && (await found(x));
				if (x && !there) return removed(call);
				return there?.properties?.provisioningState === "Deleting" ? "running" : "not_found";
			}
			const p = params(call);
			const s = await read(p).catch(missing);
			if (!s) return "not_found";
			return terminal(s.state) ? finish(call, p, s.id, s.state) : "running";
		},
	};
}
