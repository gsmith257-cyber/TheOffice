// Test doubles for venture delivery (build plan PR-12e): the runner image, which runs the CI template's jobs on a
// commit's files, and a fake Container Apps app, which keeps revisions, labels and traffic as Resource Manager reports
// them and serves the site of the revision that takes the traffic.
import type { FakeGitLab } from "../../connectors/gitlab/fake.ts";
import type { Request, Transport } from "../connector.ts";
import { ArmError } from "../infra/fake.ts";
import { checkLicenses, licenseInputs } from "./license.ts";

// A fixture repository's tests: tests/<name>.json, each naming a file and the texts it must hold. A fix adds one that
// fails before it and passes after it.
const fixtureTests = (files: Readonly<Record<string, string>>) =>
	Object.entries(files)
		.filter(([f]) => /^tests\/[^/]+\.json$/.test(f))
		.every(([, t]) => {
			const c = JSON.parse(t) as { file: string; contains: string[] };
			return c.contains.every((x) => (files[c.file] ?? "").includes(x));
		});

// What the runner image does for each template job: the license check as license.ts runs it, the repository's tests,
// and the detector, whose findings are an artifact and never fail the job here.
export function runJob(name: string | null, files: Readonly<Record<string, string>>, variables: Readonly<Record<string, string>>): boolean {
	if (name === "office:license") {
		const { allowed, exceptions } = licenseInputs(variables);
		return checkLicenses(JSON.parse(files["licenses.json"] ?? "{}"), allowed, exceptions).length === 0;
	}
	if (name === "office:test") return fixtureTests(files);
	return true;
}

export type Ran = { job: string; project: number; ci_job: number; name: string | null; passed: boolean };

// The runner job's image: `gitlab-runner run-single` takes one CI job with the venture's runner token, runs it and exits.
export function ciImage(gl: FakeGitLab, tokens: ReadonlyMap<string, string>, ran: Ran[] = []) {
	return async (job: string): Promise<"Succeeded" | "Failed"> => {
		const token = tokens.get(job);
		if (!token) return "Failed";
		const taken = (await gl.api("", "POST", "/api/v4/jobs/request", {}, { token })) as { id: number; project_id: number; name: string | null; files: Record<string, string>; variables: Record<string, string> } | null;
		if (!taken) return "Succeeded";
		const passed = runJob(taken.name, taken.files, taken.variables);
		ran.push({ job, project: taken.project_id, ci_job: taken.id, name: taken.name, passed });
		await gl.api("", "PUT", `/api/v4/jobs/${taken.id}`, {}, { token, state: passed ? "success" : "failed" });
		return "Succeeded";
	};
}

type Revision = { name: string; image: string; at: number };
type App = { revisions: Revision[]; traffic: { revisionName: string; weight: number }[]; labels: Map<string, string>; tags: Readonly<Record<string, string>> };

// A Container Apps app in multiple revision mode (learn.microsoft.com/azure/container-apps/revisions and
// traffic-splitting, read 11 December 2026): a PATCH whose template names a revisionSuffix makes the revision
// `<app>--<suffix>` from its image; ingress.traffic sends weights to revisions by name and labels name one revision each.
// `sites` maps an image to the site it serves, and `serve` answers from the revision with traffic, or a label's.
export class FakeContainerApps implements Transport {
	readonly received: Request[] = [];
	readonly apps = new Map<string, App>();
	readonly sites = new Map<string, Record<string, string>>();
	private readonly token: string;
	private readonly now: () => number;
	constructor(token: string, now: () => number) {
		this.token = token;
		this.now = now;
	}

	// An app and its Azure tags, which a GET answers, such as the venture's office-business tag.
	addApp(name: string, image: string, suffix: string, tags: Readonly<Record<string, string>> = {}): void {
		const r = { name: `${name}--${suffix}`, image, at: this.now() };
		this.apps.set(name, { revisions: [r], traffic: [{ revisionName: r.name, weight: 100 }], labels: new Map(), tags });
	}
	// The container apps a succeeded template deployment made (Resource Manager's Microsoft.App/containerApps resources in
	// its template), each with its first revision from its image and its tags. Incremental mode leaves an app that exists
	// as it is. A string that is exactly `[parameters('name')]` takes that parameter's value; the fake resolves no other
	// template expression. Returns the apps it made.
	deploy(body: unknown): string[] {
		type Resource = { type?: unknown; name?: unknown; tags?: Record<string, unknown>; properties?: { template?: { revisionSuffix?: unknown; containers?: { image?: unknown }[] } } };
		const p = (body as { properties?: { template?: { resources?: Resource[] }; parameters?: Record<string, { value?: unknown }> } } | null)?.properties ?? {};
		const value = (x: unknown): string => {
			const m = typeof x === "string" ? /^\[parameters\('([^']+)'\)\]$/.exec(x) : null;
			return String(m ? p.parameters?.[m[1]!]?.value : x);
		};
		const made: string[] = [];
		for (const r of p.template?.resources ?? []) {
			const name = value(r.name);
			if (r.type !== "Microsoft.App/containerApps" || this.apps.has(name)) continue;
			const tags = Object.fromEntries(Object.entries(r.tags ?? {}).map(([k, v]) => [k, value(v)]));
			this.addApp(name, value(r.properties?.template?.containers?.[0]?.image), value(r.properties?.template?.revisionSuffix), tags);
			made.push(name);
		}
		return made;
	}
	live(name: string): string {
		return this.apps.get(name)!.traffic.find((t) => t.weight === 100)?.revisionName ?? "";
	}
	// The site a request to the app's URL, or to a label's URL, reaches.
	serve(name: string, label?: string): Record<string, string> {
		const app = this.apps.get(name)!;
		const rev = label ? app.labels.get(label) : this.live(name);
		return this.sites.get(app.revisions.find((r) => r.name === rev)?.image ?? "") ?? {};
	}

	async send(r: Request): Promise<unknown> {
		this.received.push(r);
		if (r.credential !== this.token) throw new ArmError(401, "InvalidAuthenticationToken");
		const m = /\/providers\/Microsoft\.App\/containerApps\/([^/]+)(\/revisions)?$/.exec(r.path);
		const app = m ? this.apps.get(decodeURIComponent(m[1]!)) : undefined;
		if (!m || !app) throw new ArmError(404, "ResourceNotFound");
		const name = decodeURIComponent(m[1]!);
		if (r.method === "GET" && m[2]) return { value: app.revisions.map((x) => ({ name: x.name, properties: { template: { containers: [{ image: x.image }] }, createdTime: new Date(x.at).toISOString(), trafficWeight: app.traffic.find((t) => t.revisionName === x.name)?.weight ?? 0 } })) };
		// ingress.traffic lists each weighted revision and each label on its revision's entry, at weight 0 when it takes none.
		const labelled = [...app.labels].map(([label, revisionName]) => ({ revisionName, weight: app.traffic.find((t) => t.revisionName === revisionName)?.weight ?? 0, label }));
		if (r.method === "GET") return { name, tags: { ...app.tags }, properties: { configuration: { activeRevisionsMode: "Multiple", ingress: { traffic: [...app.traffic.filter((t) => !labelled.some((l) => l.revisionName === t.revisionName)), ...labelled] } } } };
		if (r.method !== "PATCH") throw new ArmError(405, "MethodNotAllowed");
		const p = (r.body as { properties?: { template?: { revisionSuffix?: string; containers?: { image: string }[] }; configuration?: { ingress?: { traffic?: { revisionName?: string; weight: number; label?: string }[] } } } }).properties ?? {};
		if (p.template) {
			const rev = `${name}--${p.template.revisionSuffix}`;
			const image = p.template.containers?.[0]?.image ?? "";
			const had = app.revisions.find((x) => x.name === rev);
			if (had && had.image !== image) throw new ArmError(400, "ContainerAppRevisionSuffixConflict");
			if (!had) app.revisions.push({ name: rev, image, at: this.now() });
		}
		const traffic = p.configuration?.ingress?.traffic;
		if (traffic) {
			if (traffic.reduce((s, t) => s + t.weight, 0) !== 100) throw new ArmError(400, "ContainerAppInvalidTrafficWeights");
			for (const t of traffic) if (t.revisionName && !app.revisions.some((x) => x.name === t.revisionName)) throw new ArmError(400, "ContainerAppRevisionNotFound");
			app.traffic = traffic.filter((t) => t.weight > 0).map((t) => ({ revisionName: t.revisionName!, weight: t.weight }));
			for (const t of traffic) if (t.label) app.labels.set(t.label, t.revisionName!);
		}
		return { name, properties: { provisioningState: "Succeeded", latestRevisionName: app.revisions.at(-1)!.name } };
	}
}
