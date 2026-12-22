// The executor's vault binding (build plan PR-17, gate G-26). A vault answers one secret of one scope: a connector's,
// or the executor's own (PROCESS_SCOPE), such as the internal port's key. It returns the secret with the environment
// its scope is tagged for, and refuses a credential tagged for another environment, or a live-mode key in development,
// before anything holds it, so a development executor with a live key never starts. Every refusal names the reference,
// never the secret.
//   fileVault  a JSON file of FileEntry, for development and the nightly rehearsal
//   keyVault   Azure Key Vault's Get Secret: GET {vault}/secrets/{name}?api-version=2025-07-01 with a bearer token for
//              https://vault.azure.net, answered with a SecretBundle whose `value` is the secret and whose `tags` hold
//              `environment`, or a KeyVaultError {error: {code, message}} ("Get Secret", Key Vault REST API, read on
//              Microsoft Learn 17 December 2026)
import { readFile } from "node:fs/promises";
import type { Environment } from "../core/connector/manifest.ts";
import type { BusinessId, ConnectorId } from "../core/ids.ts";
import { type Credential, credentialProblem } from "./credential.ts";

export type Vault = (connector: ConnectorId, ref: string) => Promise<Credential>;

// The scope of the executor's own secrets, which belong to no connector.
export const PROCESS_SCOPE = "executor" as ConnectorId;

export class VaultRefused extends Error {
	readonly ref: string;
	constructor(ref: string, why: string) {
		super(why);
		this.ref = ref;
	}
}

// The vault holds no secret under that reference in that scope: a connector whose secrets the operator has not written
// yet. The executor refuses that connector alone (L61 D). Every other refusal, such as a secret tagged for another
// environment, still stops the start (G-26).
export class VaultMissing extends VaultRefused {}

const checked = (c: Credential, environment: Environment): Credential => {
	const problem = credentialProblem(c, environment);
	if (problem) throw new VaultRefused(c.ref, problem);
	return c;
};

export type FileEntry = { connector: string; ref: string; environment: Environment; secret: string };

// The file is read at each call, so a connector made live after the start finds the entry the rehearsal added.
export function fileVault(path: string, environment: Environment): Vault {
	return async (connector, ref) => {
		const entries: unknown = JSON.parse(await readFile(path, "utf8"));
		if (!Array.isArray(entries)) throw new VaultRefused(ref, `${path} does not hold a list of secrets`);
		const e = (entries as Partial<FileEntry>[]).find((x) => x?.connector === connector && x.ref === ref);
		if (typeof e?.secret !== "string") throw new VaultMissing(ref, `${ref} is not in ${connector}'s scope`);
		return checked({ ref, environment: e.environment as Environment, secret: e.secret }, environment);
	};
}

export const KEY_VAULT_API = "2025-07-01";
// The resource a managed identity's token for Key Vault names.
export const KEY_VAULT_RESOURCE = "https://vault.azure.net";

// A secret's name in Key Vault, which allows only letters, digits and dashes, 127 at most: the scope, two dashes, then
// the reference, with each other character a dash, as spec 07 tells the operator who writes the secret. The scope is a
// connector's, the executor's own, or a business's, where the keeper writes its runner token.
export const secretName = (scope: string, ref: string): string => `${scope}--${ref}`.replace(/[^0-9A-Za-z-]/g, "-");

export function keyVault(o: { url: string; token: () => Promise<string>; environment: Environment; fetchFn?: typeof fetch }): Vault {
	const get = o.fetchFn ?? fetch;
	const base = o.url.replace(/\/+$/, "");
	return async (connector, ref) => {
		const name = secretName(connector, ref);
		if (name.length > 127) throw new VaultRefused(ref, `${ref}'s Key Vault name is longer than 127 characters`);
		const r = await get(`${base}/secrets/${name}?api-version=${KEY_VAULT_API}`, { headers: { authorization: `Bearer ${await o.token()}` }, signal: AbortSignal.timeout(30_000) });
		const body = (await r.json().catch(() => null)) as { value?: unknown; tags?: { environment?: unknown }; error?: { code?: unknown } } | null;
		// Key Vault answers 404 for a secret it does not hold (Microsoft Learn, the Key Vault secret client's
		// troubleshooting, read 19 December 2026).
		if (!r.ok) throw new (r.status === 404 ? VaultMissing : VaultRefused)(ref, `Key Vault answered ${r.status} ${String(body?.error?.code ?? "")} for ${ref}`);
		if (typeof body?.value !== "string") throw new VaultRefused(ref, `Key Vault answered ${ref} without its value`);
		const environment = body.tags?.environment;
		if (typeof environment !== "string") throw new VaultRefused(ref, `${ref} has no environment tag`);
		return checked({ ref, environment: environment as Environment, secret: body.value }, o.environment);
	};
}

// The names among `refs` that the vault does not hold as a secret the executor may use in the connector's scope, which
// the owner's clear of the connector's vault exception asks first (L67, L82): missing, or refused, such as one tagged
// for another environment. Each secret is read and only whether it came back is kept, so the answer names references,
// never a value. A failure that is not the vault's refusal, such as a lost answer, throws.
export async function absentOf(vault: Vault, connector: ConnectorId, refs: readonly string[]): Promise<string[]> {
	const absent: string[] = [];
	for (const ref of refs) if (!(await vault(connector, ref).then(() => true, (e: unknown) => (e instanceof VaultRefused ? false : Promise.reject(e))))) absent.push(ref);
	return absent;
}

// The runner token's reference in its business's scope (L17, docs/spec/18-venture-infrastructure.md).
export const RUNNER_TOKEN = "gitlab-runner-token";

// A keeper's write or read that Key Vault refused. It names the business, the status and Key Vault's error code, never
// the token or Key Vault's message.
export class KeeperRefused extends Error {}

// The keeper of each venture runner's registration token, in Key Vault under the business's scope (L17, A14):
//   keep  Key Vault's Set Secret: PUT {vault}/secrets/{name}?api-version=2025-07-01 with a bearer token for
//         https://vault.azure.net and the body {value, tags}, which needs the secrets/set permission. A secret that
//         exists gets a new version. The answer is a SecretBundle that echoes the value, or a KeyVaultError
//         {error: {code, message}} ("Set Secret", Key Vault REST API, read on Microsoft Learn 20 December 2026).
//   held  Get Secret on the same name: 200 holds it, 404 holds none.
// The token is tagged with the executor's environment, as every secret the executor reads must be (spec 07). No answer's
// body is kept, so no value reaches a log, an event or an error.
export function keyVaultKeeper(o: { url: string; token: () => Promise<string>; environment: Environment; fetchFn?: typeof fetch }) {
	const send = o.fetchFn ?? fetch;
	const at = (business: BusinessId) => `${o.url.replace(/\/+$/, "")}/secrets/${secretName(business, RUNNER_TOKEN)}?api-version=${KEY_VAULT_API}`;
	const refused = async (r: Response, business: BusinessId, what: string): Promise<KeeperRefused> => {
		const code = ((await r.json().catch(() => null)) as { error?: { code?: unknown } } | null)?.error?.code;
		return new KeeperRefused(`Key Vault answered ${r.status} ${typeof code === "string" && /^[A-Za-z]{1,64}$/.test(code) ? code : ""} to ${what} of ${business}'s runner token`);
	};
	const keep = async (business: BusinessId, token: string): Promise<void> => {
		const r = await send(at(business), {
			method: "PUT",
			headers: { authorization: `Bearer ${await o.token()}`, "content-type": "application/json" },
			body: JSON.stringify({ value: token, tags: { environment: o.environment } }),
			signal: AbortSignal.timeout(30_000),
		});
		if (!r.ok) throw await refused(r, business, "the set");
		await r.body?.cancel();
	};
	const held = async (business: BusinessId): Promise<boolean> => {
		const r = await send(at(business), { headers: { authorization: `Bearer ${await o.token()}` }, signal: AbortSignal.timeout(30_000) });
		if (r.status === 404) return false;
		if (!r.ok) throw await refused(r, business, "the read");
		await r.body?.cancel();
		return true;
	};
	return { keep, held };
}
