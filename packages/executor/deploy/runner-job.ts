// The runner job's definition (build plan PR-12e's part of gate G-77; the job itself is PR-12h's, in
// infra/gitlab/main.json). A runner job runs one CI job and exits, holds no secret but its runner token, has no identity,
// and only the executor's identity can start or change it: the template grants no role on a runner job, so the only
// start right is the one the operator gives the executor (packages/executor/infra/compute.json's bootstrap step).
// checkRunnerJob holds these rules on the template the operator deploys.

type Resource = { type: string; name: string; identity?: unknown; properties: Record<string, any> };
export type Template = { resources: Resource[] };

const JOB = "Microsoft.App/jobs";
const RUNNER_TOKEN = "runner-token";

export function checkRunnerJob(t: Template): string[] {
	const out: string[] = [];
	const jobs = t.resources.filter((r) => r.type === JOB);
	if (!jobs.length) out.push("the template has no runner job");
	for (const j of jobs) {
		const c = j.properties.configuration ?? {};
		if (c.triggerType !== "Manual") out.push(`${j.name}: a runner job starts only when the executor starts it (Manual trigger), not ${c.triggerType}`);
		if (c.manualTriggerConfig?.parallelism !== 1 || c.manualTriggerConfig?.replicaCompletionCount !== 1) out.push(`${j.name}: one execution runs one replica`);
		if (c.replicaRetryLimit !== 0) out.push(`${j.name}: a failed execution is not retried into a second job`);
		const secrets = (c.secrets ?? []).map((s: { name: string }) => s.name);
		if (secrets.length !== 1 || secrets[0] !== RUNNER_TOKEN) out.push(`${j.name}: the only secret is ${RUNNER_TOKEN}, not ${secrets.join(", ")}`);
		if (c.registries?.length || j.identity) out.push(`${j.name}: a runner job has no identity and no registry credential`);
		for (const k of j.properties.template?.containers ?? []) {
			const args: string[] = k.args ?? [];
			const max = args.indexOf("--max-builds");
			if (args[0] !== "run-single" || max < 0 || args[max + 1] !== "1") out.push(`${j.name}: the runner takes one CI job and exits (run-single --max-builds 1)`);
			for (const e of k.env ?? []) if (e.secretRef !== undefined && e.secretRef !== RUNNER_TOKEN) out.push(`${j.name}: ${e.name} reads the secret ${e.secretRef}`);
			for (const e of k.env ?? []) if (e.secretRef === undefined && /TOKEN|SECRET|KEY|PASSWORD|CONNECTION/i.test(e.name)) out.push(`${j.name}: ${e.name} looks like a credential in plain text`);
		}
	}
	for (const r of t.resources.filter((x) => x.type === "Microsoft.Authorization/roleAssignments")) {
		if (JSON.stringify(r).includes(JOB)) out.push(`${r.name}: the template grants a role on a runner job; only the executor's identity may start or change one`);
	}
	return out;
}
