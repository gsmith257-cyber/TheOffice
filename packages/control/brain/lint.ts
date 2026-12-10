// G-26 for the brain (docs/spec/15-gates.md): across every infra/*/main.json, only control mounts the brain share
// read-write and only the worker mounts it read-only, no job mounts it, no template outside infra/brain defines a storage
// on it, the worker's ingress is internal and it answers only control, and the storage account admits only identities
// from the environment's subnet. The environment's identity holds the share, so a template is where a mount is decided
// (infra/brain/README.md). A name the lint cannot read, an ARM expression, fails closed.
import { existsSync, readdirSync, readFileSync } from "node:fs";

// An ARM template's properties are untyped JSON; the lint reads them defensively.
type Props = Record<string, any>;
export type Resource = { type: string; name: string; properties?: Props; resources?: Resource[] };
export type Template = { resources?: Resource[]; variables?: Record<string, unknown> };

const BRAIN_FILE = "infra/brain/main.json";
const STORAGE = "Microsoft.App/managedEnvironments/storages";
// The two storage definitions on the share, and the one container app that may mount each.
const MOUNTS: Record<string, string> = { "brain-rw": "control", "brain-ro": "brain" };
const isMount = (name: string) => Object.hasOwn(MOUNTS, name);
const isExpression = (s: unknown) => typeof s === "string" && s.startsWith("[");
const isBrainShare = (share: unknown) => share === "brain" || (typeof share === "string" && share.endsWith("/brain"));

// The storage's own name, after its environment's: `<environment>/<name>` written plain or as
// format('{0}/<name>', parameters('...')). Null for any other expression.
function storageName(r: Resource): string | null {
	const m = isExpression(r.name) ? /^\[format\('\{0\}\/([\w-]+)', parameters\('\w+'\)\)\]$/.exec(r.name) : /\/([^/]+)$/.exec(r.name);
	return m?.[1] ?? null;
}
const shareNameOf = (r: Resource): unknown => r.properties?.azureFile?.shareName ?? r.properties?.nfsAzureFile?.shareName;
// A storage definition's share, with a template variable resolved.
function shareOf(t: Template, r: Resource): unknown {
	const share = shareNameOf(r);
	const v = typeof share === "string" ? /^\[variables\('(\w+)'\)\]$/.exec(share) : null;
	return v ? t.variables?.[v[1] ?? ""] : share;
}

// The worker checks every request for an Entra token from control's managed identity (packages/brain/auth.py).
const AUTH_ARGS: Record<string, [value: string, what: string]> = {
	"--auth-tenant": ["[subscription().tenantId]", "the subscription's tenant"],
	"--auth-audience": ["[parameters('workerAudience')]", "the worker audience parameter"],
	"--auth-caller": ["[parameters('controlPrincipalId')]", "control's principal id parameter"],
};
const ENVIRONMENT_SUBNET = "[parameters('environmentSubnetId')]";

// Every resource, with a nested child given its full type and name, and a nested deployment's resources in place.
export function flatten(rs: readonly Resource[], parent?: Resource): Resource[] {
	return rs.flatMap((r) => {
		const self = parent && !r.type.includes("/") ? { ...r, type: `${parent.type}/${r.type}`, name: `${parent.name}/${r.name}` } : r;
		const inner = self.type === "Microsoft.Resources/deployments" ? flatten(self.properties?.template?.resources ?? []) : [];
		return [self, ...inner, ...flatten(self.resources ?? [], self)];
	});
}

function workerProblems(app: Resource): string[] {
	const ingress = app.properties?.configuration?.ingress;
	const internal = ingress?.external === false && (ingress.additionalPortMappings ?? []).every((m: Props) => m.external === false);
	const out = internal ? [] : ["the brain worker's ingress is not internal"];
	const args: string[] = (app.properties?.template?.containers ?? []).flatMap((c: Props) => c.args ?? []);
	if (args.includes("--no-auth")) return [...out, "the brain worker runs with --no-auth"];
	for (const [flag, [value, what]] of Object.entries(AUTH_ARGS)) {
		const at = args.indexOf(flag);
		if (at < 0) out.push(`the brain worker does not check its caller: ${flag} is missing`);
		else if (args[at + 1] !== value) out.push(`the brain worker's ${flag} is not ${what}`);
	}
	return out;
}

// No shared keys, so only identities reach the share; SMB OAuth on, which the environment's managed-identity mount
// needs; and the public endpoint admits only the environment's subnet, or is off.
function accountProblems(p: Props): string[] {
	const acls = p.networkAcls;
	const open = p.publicNetworkAccess !== "Disabled";
	return [
		...(p.allowSharedKeyAccess === false ? [] : ["the brain's storage account allows shared keys"]),
		...(p.azureFilesIdentityBasedAuthentication?.smbOAuthSettings?.isSmbOAuthEnabled === true ? [] : ["the brain's storage account does not have SMB OAuth on"]),
		...(open && acls?.defaultAction !== "Deny" ? ["the brain's storage account is open to every network"] : []),
		...(open && (acls?.ipRules?.length || acls?.ipv6Rules?.length) ? ["the brain's storage account admits IP ranges"] : []),
		...(open && acls?.resourceAccessRules?.length ? ["the brain's storage account admits resource instances"] : []),
		...(open && (acls?.virtualNetworkRules ?? []).some((r: Props) => r.id !== ENVIRONMENT_SUBNET) ? ["the brain's storage account admits a subnet other than the environment's"] : []),
	];
}

// infra/brain defines exactly brain-rw and brain-ro, named so the lint can read them; no other file defines either or
// any storage on the brain share.
function storageProblems(file: string, r: Resource): string[] {
	const name = storageName(r);
	const p = r.properties ?? {};
	if (file === BRAIN_FILE) {
		if (name === null) return ["a storage definition's name is an expression the lint cannot read"];
		if (!isMount(name)) return [`defines ${name}, and only brain-rw and brain-ro may be defined here`];
		return name === "brain-ro" && p.azureFile?.accessMode !== "ReadOnly" ? ["brain-ro is not ReadOnly"] : [];
	}
	if (name !== null && isMount(name)) return [`defines ${name} outside infra/brain`];
	const share = shareNameOf(r);
	if (isExpression(share)) return ["a storage definition outside infra/brain names its share by an expression"];
	return isBrainShare(share) ? ["a storage definition outside infra/brain names the brain share"] : [];
}

// `onShare` holds every storage name on the brain share, across the templates: only control mounts brain-rw, only the
// worker brain-ro, no job either, and no app any other.
function mountProblems(r: Resource, onShare: ReadonlySet<string>): string[] {
	const job = r.type === "Microsoft.App/jobs";
	return (r.properties?.template?.volumes ?? []).flatMap((v: Props) => {
		const s = v.storageName;
		if (isExpression(s)) return [`${r.name} names a volume's storage by an expression`];
		if (typeof s !== "string" || !onShare.has(s)) return [];
		if (job) return [`job ${r.name} mounts ${s}`];
		if (!isMount(s)) return [`${r.name} mounts ${s}, a storage on the brain share`];
		return r.name === MOUNTS[s] ? [] : [`${r.name} mounts ${s}`];
	});
}

export function brainLint(templates: Readonly<Record<string, Template>>): string[] {
	const all = Object.entries(templates).map(([file, t]) => ({ file, t, resources: flatten(t.resources ?? []) }));
	const onShare = new Set([
		...Object.keys(MOUNTS),
		...all.flatMap(({ t, resources }) => resources.filter((r) => r.type === STORAGE && isBrainShare(shareOf(t, r))).flatMap((r) => storageName(r) ?? [])),
	]);
	return all.flatMap(({ file, resources }) =>
		resources.flatMap((r) => {
			const found: string[] = [];
			if (r.type === "Microsoft.App/containerApps" || r.type === "Microsoft.App/jobs") found.push(...mountProblems(r, onShare));
			if (r.type === "Microsoft.App/containerApps" && r.name === "brain") found.push(...workerProblems(r));
			if (r.type === STORAGE) found.push(...storageProblems(file, r));
			if (r.type === "Microsoft.Storage/storageAccounts" && file === BRAIN_FILE) found.push(...accountProblems(r.properties ?? {}));
			return found.map((p) => `${file}: ${p}`);
		}),
	);
}

// Every infra/<dir>/main.json. A plain file under infra/, or a directory with no main.json, is not a template.
export function templates(root: URL = new URL("../../../infra/", import.meta.url)): Record<string, Template> {
	return Object.fromEntries(
		readdirSync(root, { withFileTypes: true })
			.filter((d) => d.isDirectory() && existsSync(new URL(`${d.name}/main.json`, root)))
			.map((d) => [`infra/${d.name}/main.json`, JSON.parse(readFileSync(new URL(`${d.name}/main.json`, root), "utf8")) as Template]),
	);
}
