// The standard stack's infra templates (docs/spec/18-venture-infrastructure.md#the-standard-stack, lead decision L156).
// They ship with the product, one ARM template per file under stack/. control files each version the library lacks as a
// company infra item in the Platform lead's name, and an infra reviewer approves it as any other (L48). A change plan
// that names one gives no variables: control works each value out from the resource's id, the venture and the owner's
// settings before the plan is digested, so the board and treasury see every value that Azure gets.
import { readFileSync } from "node:fs";
import type pg from "pg";
import type { BusinessId, LegalEntityId, RoleId } from "../../core/ids.ts";
import { parseResourceId, type ResourceId, templateSha } from "../../core/infra/plan.ts";
import { runnerJob } from "../../core/infra/runner-job.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Library } from "../library/library.ts";

// control's settings of the same names as the executor's: the ventures' apps as `<subscription id>/<resource group>`, the
// company GitLab's VM by its resource id with its region, and the Key Vault's URL. VENTURE_LOCATION is the region of the
// ventures' environment. CI_IMAGE is the image the ventures' CI jobs run, by digest, which each deploy sets.
// CI_IDENTITY_ID is the identity that pulls it. DOMAIN_REGISTRANT is a Registrant as JSON.
export type StackSettings = { VENTURE_APPS?: string; VENTURE_LOCATION?: string; GITLAB_VM?: string; GITLAB_LOCATION?: string; KEY_VAULT_URL?: string; CI_IMAGE?: string; CI_IDENTITY_ID?: string; DOMAIN_REGISTRANT?: string };

// Whom a venture's domain is registered to, and what the owner agreed to: for each top-level domain the keys of the
// registrar's agreements the owner accepted, when, and from which IP address (Microsoft.DomainRegistration/domains'
// DomainPurchaseConsent, Microsoft Learn, read 22 December 2026).
const CONTACT = ["nameFirst", "nameLast", "organization", "email", "phone", "address1", "city", "state", "postalCode", "country"] as const;
export type Registrant = Record<(typeof CONTACT)[number], string> & { agreements: Readonly<Record<string, readonly string[]>>; agreedAt: string; agreedBy: string };
// The top-level domains App Service domains support ("Buy and manage an Azure App Service domain", the same day).
// `example`, which no registrar sells (RFC 2606), is the nightly rehearsal's.
const TOP_LEVEL = ["com", "net", "org", "biz", "co.uk", "org.uk", "nl", "in", "co.in", "example"];

export function registrant(raw: string | undefined): Registrant | null {
	let x: any;
	try {
		x = JSON.parse(raw ?? "null");
	} catch {
		return null;
	}
	const said = (v: unknown) => typeof v === "string" && /\S/.test(v) && v.length <= 200;
	if (typeof x !== "object" || x === null || !CONTACT.every((k) => said(x[k]))) return null;
	if (!/^\+\d{1,3}\.\d{4,14}$/.test(x.phone) || !/^[A-Z]{2}$/.test(x.country) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x.email)) return null;
	const agreed = typeof x.agreements === "object" && x.agreements !== null ? Object.entries(x.agreements as Record<string, unknown>) : [];
	if (!agreed.length || !agreed.every(([d, keys]) => TOP_LEVEL.includes(d) && Array.isArray(keys) && keys.length > 0 && keys.every((k) => typeof k === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(k)))) return null;
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(x.agreedAt) || Number.isNaN(Date.parse(x.agreedAt)) || !/^[0-9a-f.:]{3,45}$/i.test(x.agreedBy)) return null;
	return x as Registrant;
}

const VM = /^(\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[^/]+)\/providers\/Microsoft\.Compute\/virtualMachines\/[^/]+$/i;
const IDENTITY = /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[^/]+\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[^/]+$/i;
const IMAGE = /^[a-z0-9]{5,50}\.azurecr\.io\/[a-z0-9._/-]{1,200}@sha256:[0-9a-f]{64}$/;
const VAULT = /^https:\/\/[a-z0-9-]{3,24}\.vault\.azure\.net\/?$/i;

// A setting that is there but wrong is refused at start: a change plan would carry it to the board. A missing one is not,
// since a company connects GitLab and domains after its first deploy.
export function stackRefusals(s: StackSettings): string[] {
	const wrong = (v: string | undefined, ok: boolean, name: string) => (v === undefined || ok ? [] : [name]);
	return [
		...wrong(s.CI_IMAGE, IMAGE.test(s.CI_IMAGE ?? ""), "ci_image_invalid"),
		...wrong(s.CI_IDENTITY_ID, IDENTITY.test(s.CI_IDENTITY_ID ?? ""), "ci_identity_invalid"),
		...wrong(s.KEY_VAULT_URL, VAULT.test(s.KEY_VAULT_URL ?? ""), "key_vault_url_invalid"),
		...wrong(s.DOMAIN_REGISTRANT, registrant(s.DOMAIN_REGISTRANT) !== null, "domain_registrant_invalid"),
	];
}

// What makes a template's variables: the venture, the resource's own name, the last part of its id, and the settings.
// `region` names the setting that holds the resource's region, for one that has a region.
type For = { business: BusinessId; name: string; set: StackSettings };
type Made = { item: string; type: string; name: string; place: "ventures" | "gitlab"; region?: "VENTURE_LOCATION" | "GITLAB_LOCATION"; needs: readonly (keyof StackSettings)[]; bad(x: For): string | null; variables(x: For): Record<string, string> };
const domainOf = (x: Pick<For, "name">) => x.name.slice(x.name.indexOf(".") + 1);
const badDomain = ({ name, set }: For): string | null => {
	const accepted = Object.keys(registrant(set.DOMAIN_REGISTRANT)?.agreements ?? {});
	if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name.slice(0, name.indexOf(".")))) return `${name} is not a domain name`;
	return accepted.includes(domainOf({ name })) ? null : `the owner accepted the registrar's agreements for ${accepted.join(", ")} only, not for ${name}`;
};

const MADE: Readonly<Record<string, Made>> = {
	"venture-app": {
		item: "a venture's app",
		type: "Microsoft.App/containerApps",
		name: "<the app's name>",
		place: "ventures",
		region: "VENTURE_LOCATION",
		needs: ["VENTURE_APPS", "VENTURE_LOCATION"],
		// Azure's own rule for the name of an app.
		bad: ({ name }) => (/^[a-z]([a-z0-9-]{0,29}[a-z0-9])?$/.test(name) && !name.includes("--") ? null : `${name} is not an app's name: at most 31 lower-case letters, digits and single hyphens, from a letter to a letter or digit`),
		variables: ({ business, name, set }) => ({ appName: name, business, location: set.VENTURE_LOCATION! }),
	},
	"venture-dns-zone": {
		item: "a venture's DNS zone, before its domain",
		type: "Microsoft.Network/dnsZones",
		name: "<the domain>",
		place: "ventures",
		needs: ["VENTURE_APPS", "DOMAIN_REGISTRANT"],
		bad: badDomain,
		variables: ({ business, name }) => ({ domainName: name, business }),
	},
	"venture-domain": {
		item: "a venture's domain, after its DNS zone",
		type: "Microsoft.DomainRegistration/domains",
		name: "<the domain>",
		place: "ventures",
		needs: ["VENTURE_APPS", "DOMAIN_REGISTRANT"],
		bad: badDomain,
		variables: ({ business, name, set }) => {
			const r = registrant(set.DOMAIN_REGISTRANT)!;
			return { domainName: name, business, ...Object.fromEntries(CONTACT.map((k) => [k, r[k]])), agreementKeys: r.agreements[domainOf({ name })]!.join(","), agreedAt: r.agreedAt, agreedBy: r.agreedBy };
		},
	},
	"runner-job": {
		item: "a venture's CI runner job",
		type: "Microsoft.App/jobs",
		name: "<its runner job's name>",
		place: "gitlab",
		region: "GITLAB_LOCATION",
		needs: ["GITLAB_VM", "GITLAB_LOCATION", "CI_IMAGE", "CI_IDENTITY_ID", "KEY_VAULT_URL"],
		bad: ({ business, name }) => (name === runnerJob(business) ? null : `the venture's runner job is ${runnerJob(business)}, not ${name}`),
		variables: ({ business, set }) => ({ business, location: set.GITLAB_LOCATION!, image: set.CI_IMAGE!, identity: set.CI_IDENTITY_ID!, vault: set.KEY_VAULT_URL!.replace(/\/+$/, "") }),
	},
};

const missingOf = (slug: string, s: StackSettings) => MADE[slug]!.needs.filter((n) => s[n] === undefined);

// What control's startup log says of each template no change plan can use yet, because an owner's setting is missing.
export const stackFindings = (s: StackSettings): string[] => STACK.flatMap((t) => (missingOf(t.slug, s).length ? [`template ${t.slug}: ${missingOf(t.slug, s).join(", ")} unset, so no change plan can make ${MADE[t.slug]!.item}`] : []));

// Each shipped template with its version and the SHA-256 of its canonical JSON. A change to a file needs a new version
// here, or the library keeps the old one (stack.unit.test.ts).
export type StackTemplate = { slug: string; version: string; sha256: string; title: string; template: Readonly<Record<string, unknown>> };
const VERSIONS: Readonly<Record<string, { version: string; sha256: string; title: string }>> = {
	"venture-app": { version: "1.0.0", sha256: "309fef0ba05bf4b7580bbfdffc2c1569056bb43ac669127caf6467e76155338e", title: "A venture's app on Container Apps, scaled to zero" },
	"venture-dns-zone": { version: "1.0.0", sha256: "22522e1fab42a298edfa9698a0bf0ec033782989e128078f98bc58a99bfda5a5", title: "The Azure DNS zone of a venture's domain" },
	"venture-domain": { version: "1.0.0", sha256: "49d7bce0ad2db7b15651bc33fbb21f2da3ceee2e7cbc9a3ff10c0f1d08a53114", title: "A venture's domain, an App Service domain" },
	"runner-job": { version: "1.0.0", sha256: "4b5e2c8c18bde20d7228a8731b2b95d706f9cde53682e3a95b9e13110892e5da", title: "A venture's CI runner, a Container Apps job" },
};
export const STACK: readonly StackTemplate[] = Object.entries(VERSIONS).map(([slug, v]) => ({ slug, ...v, template: JSON.parse(readFileSync(new URL(`./stack/${slug}.json`, import.meta.url), "utf8")) }));

// The resource group where a template's resources go, or null while its setting is missing.
export function groupOf(place: "ventures" | "gitlab", s: StackSettings): string | null {
	if (place === "gitlab") return VM.exec(s.GITLAB_VM ?? "")?.[1] ?? null;
	const [subscription, group] = (s.VENTURE_APPS ?? "").split("/");
	return subscription && group ? `/subscriptions/${subscription}/resourceGroups/${group}` : null;
}

// What the `hosting` view says of each shipped template: what it makes, the shape of that resource's id, its library
// item, and the owner's settings it still lacks.
export async function stackView(db: pg.PoolClient | pg.Pool, s: StackSettings, r: { entity: LegalEntityId; business: BusinessId | null }): Promise<unknown[]> {
	const items = (
		await db.query("select i.name as slug, i.id as item, v.version, v.status from library_item i join library_version v on v.item = i.id where i.entity = $1 and i.kind = 'infra' and i.business is null and i.name = any ($2)", [r.entity, STACK.map((t) => t.slug)])
	).rows;
	return STACK.map((t) => {
		const m = MADE[t.slug]!;
		const group = groupOf(m.place, s);
		const held = items.find((i) => i.slug === t.slug && i.version === t.version);
		const name = t.slug === "runner-job" && r.business ? runnerJob(r.business) : m.name;
		return { makes: m.item, id: group && `${group}/providers/${m.type}/${name}`, template: { item: held?.item ?? null, version: t.version, sha256: t.sha256 }, status: held?.status ?? "not filed", missing: missingOf(t.slug, s) };
	});
}

// The body with the variables of each resource that names a shipped template, or why control cannot fill them. Values the
// session gave are replaced, so no session chooses a job's identity or an app's owner. Anything else the body holds is
// left for the plan's own checks.
export type Filled = { ok: true; body: unknown } | { ok: false; reason: "stack_setting_missing" | "stack_resource_wrong" | "template_missing"; message: string };
export function filled(body: unknown, s: StackSettings): Filled {
	const x = body as { business?: unknown; region?: unknown; resources?: unknown } | null;
	if (typeof x !== "object" || x === null || !Array.isArray(x.resources)) return { ok: true, body };
	const resources: unknown[] = [];
	for (const r of x.resources as ({ id?: unknown; change?: unknown; template?: { sha256?: unknown } } | null)[]) {
		// The executor makes no call for a change without a template, so its step would only end failed.
		if (typeof r === "object" && r !== null && r.template === undefined && ["create", "resize", "remove"].includes(String(r.change)))
			return { ok: false, reason: "template_missing", message: `${String(r.id)} names no template, so nothing would change it: the hosting view lists the stack's templates, and anything else needs an approved infra item in the library` };
		const t = STACK.find((k) => k.sha256 === r?.template?.sha256);
		const id = parseResourceId(r?.id, "id");
		if (!t || !id.ok) {
			resources.push(r);
			continue;
		}
		const m = MADE[t.slug]!;
		const wrong = (message: string): Filled => ({ ok: false, reason: "stack_resource_wrong", message });
		const missing = missingOf(t.slug, s);
		if (missing.length) return { ok: false, reason: "stack_setting_missing", message: `control cannot make ${m.item} yet: the owner has not set ${missing.join(", ")} (docs/runbooks/first-pilot.md)` };
		if (typeof x.business !== "string") return wrong(`${m.item} belongs to a venture, and the plan names none`);
		const under = `${groupOf(m.place, s)}/providers/${m.type}/`.toLowerCase();
		const name = (id.value as ResourceId).slice(under.length);
		if (!id.value.startsWith(under) || !name || name.includes("/")) return wrong(`the ${t.slug} template makes ${under}${m.name}, not ${id.value}`);
		if (m.region && x.region !== s[m.region]) return wrong(`${m.item} goes in ${s[m.region]}, not ${String(x.region)}`);
		const of: For = { business: x.business as BusinessId, name, set: s };
		const bad = m.bad(of);
		if (bad) return wrong(bad);
		resources.push({ ...r, template: { ...r!.template, variables: m.variables(of) } });
	}
	return { ok: true, body: { ...x, resources } };
}

// Files each shipped version the library lacks, in the Platform lead's name. A version the library holds in any state is
// left alone, so one a reviewer turned down stays down until the product ships the next.
export async function fileStack(o: { pool: pg.Pool; entity: LegalEntityId; library: Pick<Library, "submit">; role: RoleId; at: Instant }): Promise<{ filed: string[]; refused: string[] }> {
	const filed: string[] = [];
	const refused: string[] = [];
	for (const t of STACK) {
		const held = await o.pool.query("select from library_item i join library_version v on v.item = i.id where i.entity = $1 and i.kind = 'infra' and i.business is null and i.name = $2 and v.version = $3", [o.entity, t.slug, t.version]);
		if (held.rowCount) continue;
		const r = await o.library.submit({
			role: o.role,
			kind: "infra",
			slug: t.slug,
			business: null,
			version: t.version,
			title: t.title,
			description: (t.template.metadata as { description: string }).description,
			owner_role: o.role,
			license: "company-owned",
			files: [{ path: `${t.slug}.json`, sha256: t.sha256 }],
			variables: Object.keys(t.template.parameters as object),
			provenance: { task: null, from: [] },
			template: t.template,
			at: o.at,
		});
		if (r.ok) filed.push(`${t.slug}@${t.version}`);
		else refused.push(`${t.slug}@${t.version}: ${r.reason}`);
	}
	return { filed, refused };
}
