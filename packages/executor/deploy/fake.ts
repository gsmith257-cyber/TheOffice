// Test doubles for venture delivery (build plan PR-12e): the runner image, which runs the CI template's jobs on a
// commit's files, a fake Azure Container Registry, which builds a commit's image from the tar the executor uploads
// (L141), and a fake Container Apps app, which keeps revisions, labels and traffic as Resource Manager reports them and
// serves the site of the revision that takes the traffic.
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { FakeGitLab } from "../../connectors/gitlab/fake.ts";
import { read } from "../../core/tar.ts";
import type { Blobs } from "../blob.ts";
import type { Request, Transport } from "../connector.ts";
import { ArmError } from "../infra/fake.ts";
import { DOCKERFILE } from "./image.ts";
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

// The ventures' registry (Microsoft.ContainerRegistry's quick builds, in the shapes of Azure's own client, read 22
// December 2026): it answers a signed place for a source, takes a run of it, and builds with the Dockerfile at the
// source's root for `buildMs`. A repository builds when its package.json names a server file it holds, or makes one with
// a build script. A built image is named by its content's digest, its files are the site it serves, and a failed run
// leaves a log. `blobs` is Azure's storage for the source and the log.
type BuildRun = { id: string; repository: string; tag: string; at: number; status: string | null; log: string; image: { digest: string; files: Record<string, string> } | null };
export class FakeRegistry implements Transport {
	readonly received: Request[] = [];
	readonly runs = new Map<string, BuildRun>();
	readonly sources = new Map<string, Buffer>();
	// The blob requests, each by its method and its URL.
	readonly files: string[] = [];
	buildMs = 60_000;
	// What the next schedule answers instead of a run: a status, such as Azure's 403 before the operator grants the role.
	refuse: number | null = null;
	private readonly token: string;
	private readonly now: () => number;
	private readonly sites: Map<string, Record<string, string>>;
	private readonly name: string;
	constructor(o: { token: string; now: () => number; sites: Map<string, Record<string, string>>; name: string }) {
		this.token = o.token;
		this.now = o.now;
		this.sites = o.sites;
		this.name = o.name;
	}

	readonly blobs: Blobs = {
		put: async (url, body) => {
			this.files.push(`PUT ${url}`);
			this.sources.set(new URL(url).pathname.slice(1), body);
		},
		tail: async (url, keep) => {
			this.files.push(`GET ${url}`);
			return this.runs.get(new URL(url).pathname.split("/").pop()!)!.log.slice(-keep);
		},
	};

	async send(r: Request): Promise<unknown> {
		this.received.push(r);
		if (r.credential !== this.token) throw new ArmError(401, "InvalidAuthenticationToken");
		const m = /\/providers\/Microsoft\.ContainerRegistry\/registries\/([^/]+)\/(.+)$/.exec(r.path);
		if (m?.[1] !== this.name) throw new ArmError(404, "ResourceNotFound");
		const at = `https://acrstorage.blob.core.windows.net`;
		if (r.method === "POST" && m[2] === "listBuildSourceUploadUrl") {
			const place = `source/${this.sources.size + 1}.tar.gz`;
			return { uploadUrl: `${at}/${place}?sig=source-secret`, relativePath: place };
		}
		if (r.method === "POST" && m[2] === "scheduleRun") {
			if (this.refuse !== null) throw new ArmError(this.refuse, "AuthorizationFailed");
			return this.answer(this.schedule((r.body ?? {}) as Record<string, unknown>));
		}
		const run = this.runs.get(/^runs\/([^/]+)/.exec(m[2]!)?.[1] ?? "");
		if (!run) throw new ArmError(404, "RunNotFound");
		if (r.method === "POST" && m[2]!.endsWith("/listLogSasUrl")) return { logLink: `${at}/logs/${run.id}?sig=log-secret` };
		return this.answer(run);
	}

	private answer(run: BuildRun): unknown {
		const status = run.status ?? (this.now() - run.at < this.buildMs ? "Running" : run.image ? "Succeeded" : "Failed");
		return { name: run.id, properties: { runId: run.id, status, outputImages: status === "Succeeded" ? [{ registry: `${this.name}.azurecr.io`, repository: run.repository, tag: run.tag, digest: run.image!.digest }] : [], ...(status === "Failed" ? { runErrorMessage: "failed to run step ID: build: exit status 1" } : {}) } };
	}

	private schedule(b: Record<string, unknown>): BuildRun {
		const source = this.sources.get(String(b.sourceLocation));
		const [repository, tag] = String((b.imageNames as string[])[0]).split(":") as [string, string];
		// The registry's quick build has no access to it unless it runs as its caller.
		const caller = (b.credentials as { sourceRegistry?: { identity?: string } } | undefined)?.sourceRegistry?.identity === "[caller]";
		if (b.type !== "DockerBuildRequest" || !source || !tag || b.isPushEnabled !== true || !caller) throw new ArmError(400, "InvalidRequest");
		const tar = gunzipSync(source);
		const { entries } = read(tar);
		const root = (b.arguments as { name: string; value: string }[]).find((a) => a.name === "SOURCE")!.value;
		const files = Object.fromEntries(entries.filter((e) => e.path.startsWith(`${root}/`)).map((e) => [e.path.slice(root.length + 1), e.body.toString("utf8")]));
		const file = b.dockerFilePath === DOCKERFILE && entries.some((e) => e.path === DOCKERFILE);
		const pkg = JSON.parse(files["package.json"] ?? "null") as { main?: string; scripts?: { build?: string } } | null;
		const built = file && pkg?.main !== undefined && (files[pkg.main.replace(/^\.\//, "")] !== undefined || pkg.scripts?.build !== undefined);
		const run: BuildRun = {
			id: `ca${this.runs.size + 1}`, repository, tag, at: this.now(), status: null,
			log: built ? "" : `Step 1/20 : FROM base\n\u001b[31merror\u001b[0m ${pkg ? `package.json's main names no file: ${pkg.main ?? "none"}` : "no package.json"}\n`,
			image: built ? { digest: `sha256:${createHash("sha256").update(JSON.stringify(files)).digest("hex")}`, files } : null,
		};
		this.runs.set(run.id, run);
		if (run.image) this.sites.set(`${this.name}.azurecr.io/${repository}@${run.image.digest}`, files);
		return run;
	}
}

type Container = { name?: string; image?: string } & Record<string, unknown>;
type Revision = { name: string; image: string; at: number; containers: Container[] };
type Registry = { server?: string; identity?: string };
type App = {
	revisions: Revision[];
	traffic: { revisionName: string; weight: number }[];
	labels: Map<string, string>;
	tags: Readonly<Record<string, string>>;
	identity: { type: string; userAssignedIdentities: Record<string, unknown> };
	registries: Registry[];
	identitySettings: { identity?: string; lifecycle?: string }[];
};
const same = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

// A Container Apps app in multiple revision mode (learn.microsoft.com/azure/container-apps/revisions and
// traffic-splitting, read 11 December 2026): a PATCH whose template names a revisionSuffix makes the revision
// `<app>--<suffix>` from its containers, sent whole, as every list is (JSON Merge Patch); ingress.traffic sends weights to
// revisions by name and labels name one revision each. A revision whose image is in an Azure registry is refused unless
// the app pulls from that registry with an identity it holds.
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
	addApp(name: string, image: string, suffix: string, tags: Readonly<Record<string, string>> = {}, containers: Container[] = [{ name: "web", image }]): void {
		const r = { name: `${name}--${suffix}`, image, at: this.now(), containers };
		this.apps.set(name, { revisions: [r], traffic: [{ revisionName: r.name, weight: 100 }], labels: new Map(), tags, identity: { type: "None", userAssignedIdentities: {} }, registries: [], identitySettings: [] });
	}
	// The container apps a succeeded template deployment made (Resource Manager's Microsoft.App/containerApps resources in
	// its template), each with its first revision from its image and its tags. Incremental mode leaves an app that exists
	// as it is. A string that is exactly `[parameters('name')]` takes that parameter's value; the fake resolves no other
	// template expression. Returns the apps it made.
	deploy(body: unknown): string[] {
		type Resource = { type?: unknown; name?: unknown; tags?: Record<string, unknown>; properties?: { template?: { revisionSuffix?: unknown; containers?: Container[] } } };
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
			const containers = (r.properties?.template?.containers ?? []).map((c) => ({ ...c, image: value(c.image) }));
			this.addApp(name, containers[0]?.image ?? "", value(r.properties?.template?.revisionSuffix), tags, containers);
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
		const { registries, identitySettings } = app;
		if (r.method === "GET") return { name, tags: { ...app.tags }, identity: app.identity, properties: { template: { containers: app.revisions.at(-1)!.containers }, configuration: { activeRevisionsMode: "Multiple", registries, identitySettings, ingress: { traffic: [...app.traffic.filter((t) => !labelled.some((l) => l.revisionName === t.revisionName)), ...labelled] } } } };
		if (r.method !== "PATCH") throw new ArmError(405, "MethodNotAllowed");
		type Patch = { identity?: { type: string; userAssignedIdentities?: Record<string, unknown> }; properties?: { template?: { revisionSuffix?: string; containers?: Container[] }; configuration?: { registries?: Registry[]; identitySettings?: App["identitySettings"]; ingress?: { traffic?: { revisionName?: string; weight: number; label?: string }[] } } } };
		const { identity, properties: p = {} } = r.body as Patch;
		if (p.template) {
			const rev = `${name}--${p.template.revisionSuffix}`;
			const image = p.template.containers?.[0]?.image ?? "";
			const pull = { registries: p.configuration?.registries ?? registries, held: Object.keys({ ...app.identity.userAssignedIdentities, ...identity?.userAssignedIdentities }) };
			const server = image.split("/")[0]!;
			if (server.endsWith(".azurecr.io") && !pull.registries.some((x) => x.server === server && pull.held.some((h) => same(h, x.identity)))) throw new ArmError(400, "InvalidParameterValueInContainerTemplate");
			const had = app.revisions.find((x) => x.name === rev);
			if (had && had.image !== image) throw new ArmError(400, "ContainerAppRevisionSuffixConflict");
			if (!had) app.revisions.push({ name: rev, image, at: this.now(), containers: p.template.containers ?? [] });
		}
		if (identity) app.identity = { type: identity.type, userAssignedIdentities: { ...app.identity.userAssignedIdentities, ...identity.userAssignedIdentities } };
		app.registries = p.configuration?.registries ?? registries;
		app.identitySettings = p.configuration?.identitySettings ?? identitySettings;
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
