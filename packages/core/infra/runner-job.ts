// A venture's runner job (gate G-77, docs/spec/18-venture-infrastructure.md#runners): its name, and the rules its
// definition keeps. A runner job runs one CI job and exits, holds no secret but its runner token, gives its container no
// identity, and only the executor's identity can start or change it: the template grants no role on a runner job or on any
// scope above one, so the only start right is the one the operator gives the executor
// (packages/executor/infra/compute.json's bootstrap step). The library refuses an infra item that breaks one (L156).
import type { BusinessId } from "../ids.ts";

// `job-` and the ULID of its business id in lower case, 30 characters. A Container Apps job's name takes lower-case
// letters, digits and hyphens, starts with a letter and is under 32 characters, so the id's `biz_` prefix cannot stay.
// The stack's runner-job template (packages/control/infra/stack/) names each venture's job by the same rule.
export const runnerJob = (business: BusinessId): string => `job-${business.slice(business.indexOf("_") + 1).toLowerCase()}`;

type Resource = { type: string; name: string; identity?: any; scope?: unknown; properties: Record<string, any> };
export type Template = { resources: Resource[] };

const JOB = "microsoft.app/jobs";
const RUNNER_TOKEN = "runner-token";
// GitLab's own certificate, which is public. Container Apps mounts a file only from a secret, so the job lists it as one.
const GITLAB_CA = "gitlab-ca";
// The only environment variables a runner container may set in plain text; any other reads the runner token.
const PLAIN_ENV = new Set(["TZ", "RUNNER_BUILDS_DIR", "RUNNER_CACHE_DIR"]);
const CREDENTIAL = /TOKEN|SECRET|KEY|PASSWORD|CONNECTION|URL|URI|DSN/i;

// The resource type a role assignment's scope names, lower case, or "parent" for a resource group, subscription,
// management group or tenant, which every runner job inherits from, or null for a scope this check cannot read. An
// assignment written as a resource's providers/roleAssignments child is scoped to that resource; one with no scope is
// scoped to the deployment's resource group.
function scopeOf(r: Resource): string | null {
	const child = /^(.+?)\/providers\/(?:Microsoft\.Authorization\/)?roleAssignments$/i.exec(r.type);
	if (child) return child[1]!.toLowerCase();
	const s = r.scope ?? r.properties?.scope;
	if (s === undefined) return "parent";
	if (typeof s !== "string") return null;
	if (/resourceGroup\(|subscription\(|managementGroup|tenant\(/i.test(s)) return "parent";
	const id = /\/providers\/([^/]+\/[^/']+)/i.exec(s) ?? /([A-Za-z0-9]+\.[A-Za-z0-9.]+\/[A-Za-z0-9]+)/.exec(s);
	if (id) return id[1]!.toLowerCase();
	return /^\/subscriptions\//i.test(s) ? "parent" : null;
}

export function checkRunnerJob(t: Template): string[] {
	const out: string[] = [];
	const jobs = t.resources.filter((r) => r.type.toLowerCase() === JOB);
	if (!jobs.length) out.push("the template has no runner job");
	for (const j of jobs) {
		const c = j.properties.configuration ?? {};
		if (c.triggerType !== "Manual") out.push(`${j.name}: a runner job starts only when the executor starts it (Manual trigger), not ${c.triggerType}`);
		if (c.manualTriggerConfig?.parallelism !== 1 || c.manualTriggerConfig?.replicaCompletionCount !== 1) out.push(`${j.name}: one execution runs one replica`);
		// A retried replica would register as the runner again and take another CI job.
		if (c.replicaRetryLimit !== 0) out.push(`${j.name}: a failed execution is not retried into a second job`);
		const secrets = (c.secrets ?? []).map((s: { name: string }) => s.name);
		if (JSON.stringify(secrets) !== JSON.stringify([RUNNER_TOKEN, GITLAB_CA])) out.push(`${j.name}: the only secret is ${RUNNER_TOKEN}, beside GitLab's certificate ${GITLAB_CA}, not ${secrets.join(", ")}`);
		// The one identity pulls the image and reads the two secrets. With the lifecycle None, Azure gives it to no container
		// of the job (Microsoft Learn, "Managed identities in Azure Container Apps", read 22 December 2026), so the CI job
		// cannot sign in as it.
		const ids = Object.keys(j.identity?.userAssignedIdentities ?? {});
		// A value would stand in the change plan every board seat reads, so each secret stays in the Key Vault.
		if ((c.secrets ?? []).some((s: { value?: unknown; keyVaultUrl?: unknown; identity?: unknown }) => s.value !== undefined || typeof s.keyVaultUrl !== "string" || s.identity !== ids[0])) out.push(`${j.name}: a runner job reads its secrets from the Key Vault with its identity, and its template holds no value`);
		const pulls = ids.length === 1 && j.identity.type === "UserAssigned" && JSON.stringify(c.identitySettings) === JSON.stringify([{ identity: ids[0], lifecycle: "None" }]);
		if (!pulls) out.push(`${j.name}: a runner job has one identity, whose lifecycle is None, so no code in its container can use it`);
		if (c.registries?.length !== 1 || JSON.stringify(Object.keys(c.registries[0]).sort()) !== '["identity","server"]' || c.registries[0].identity !== ids[0]) out.push(`${j.name}: a runner job pulls its image with that identity, and holds no registry credential`);
		const volumes = j.properties.template?.volumes ?? [];
		if (volumes.length !== 1 || volumes[0].storageType !== "Secret" || JSON.stringify((volumes[0].secrets ?? []).map((s: { secretRef: string }) => s.secretRef)) !== JSON.stringify([GITLAB_CA])) out.push(`${j.name}: the only file a runner job mounts is GitLab's certificate`);
		if (j.properties.template?.initContainers?.length) out.push(`${j.name}: a runner job has no init container`);
		for (const k of j.properties.template?.containers ?? []) {
			if (k.command !== undefined) out.push(`${j.name}: the runner's image runs gitlab-runner with the job's args, and no command replaces it`);
			const args: string[] = k.args ?? [];
			const max = args.flatMap((a, i) => (a === "--max-builds" || a.startsWith("--max-builds=") ? [a === "--max-builds" ? args[i + 1] : a.slice("--max-builds=".length)] : []));
			if (args[0] !== "run-single" || max.length !== 1 || max[0] !== "1") out.push(`${j.name}: the runner takes one CI job and exits (run-single and one --max-builds 1)`);
			const ca = args.flatMap((a, i) => (a === "--tls-ca-file" ? [args[i + 1]] : []));
			const mounted = (k.volumeMounts ?? []).flatMap((v: { mountPath: string }) => (volumes[0]?.secrets ?? []).map((s: { path: string }) => `${v.mountPath}/${s.path}`));
			if (JSON.stringify(ca) !== JSON.stringify(mounted)) out.push(`${j.name}: the runner trusts GitLab by the mounted certificate (--tls-ca-file ${mounted.join(", ")}), since GitLab signs its own`);
			for (const e of k.env ?? []) {
				if (e.secretRef !== undefined && e.secretRef !== RUNNER_TOKEN) out.push(`${j.name}: ${e.name} reads the secret ${e.secretRef}`);
				if (e.secretRef === undefined && (!PLAIN_ENV.has(e.name) || CREDENTIAL.test(e.name))) out.push(`${j.name}: ${e.name} is set in plain text; only ${[...PLAIN_ENV].join(", ")} may be, and a credential never`);
			}
		}
	}
	for (const r of t.resources.filter((x) => /\/roleAssignments$/i.test(x.type))) {
		const scope = scopeOf(r);
		if (scope === null || scope === "parent" || scope === JOB) out.push(`${r.name}: the template grants a role on a runner job or a scope above one; only the executor's identity may start or change one`);
	}
	return out;
}

// The problems of an infra template that defines a runner job: one that holds a venture's runner token or takes a CI job.
// A template with no such job has none.
export function runnerJobProblems(template: Readonly<Record<string, unknown>> | undefined): string[] {
	const resources = (Array.isArray(template?.resources) ? template.resources : []) as Partial<Resource>[];
	const runs = resources.some((r) => String(r?.type).toLowerCase() === JOB && /runner-token|run-single/.test(JSON.stringify(r.properties ?? {})));
	return runs ? checkRunnerJob(template as unknown as Template) : [];
}
