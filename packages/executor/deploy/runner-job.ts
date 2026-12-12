// The runner job's definition (build plan PR-12e's part of gate G-77; the job itself is PR-12h's, in
// infra/gitlab/main.json). A runner job runs one CI job and exits, holds no secret but its runner token, has no identity,
// and only the executor's identity can start or change it: the template grants no role on a runner job or on any scope
// above one, so the only start right is the one the operator gives the executor (packages/executor/infra/compute.json's
// bootstrap step). checkRunnerJob holds these rules on the template the operator deploys.

type Resource = { type: string; name: string; identity?: unknown; scope?: unknown; properties: Record<string, any> };
export type Template = { resources: Resource[] };

const JOB = "microsoft.app/jobs";
const RUNNER_TOKEN = "runner-token";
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
		if (secrets.length !== 1 || secrets[0] !== RUNNER_TOKEN) out.push(`${j.name}: the only secret is ${RUNNER_TOKEN}, not ${secrets.join(", ")}`);
		if (c.registries?.length || j.identity) out.push(`${j.name}: a runner job has no identity and no registry credential`);
		if (j.properties.template?.initContainers?.length) out.push(`${j.name}: a runner job has no init container`);
		for (const k of j.properties.template?.containers ?? []) {
			if (k.command !== undefined) out.push(`${j.name}: the runner's image runs gitlab-runner with the job's args, and no command replaces it`);
			const args: string[] = k.args ?? [];
			const max = args.flatMap((a, i) => (a === "--max-builds" || a.startsWith("--max-builds=") ? [a === "--max-builds" ? args[i + 1] : a.slice("--max-builds=".length)] : []));
			if (args[0] !== "run-single" || max.length !== 1 || max[0] !== "1") out.push(`${j.name}: the runner takes one CI job and exits (run-single and one --max-builds 1)`);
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
