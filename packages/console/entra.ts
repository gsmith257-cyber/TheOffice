// Owner sign-in with Microsoft Entra ID: the OpenID Connect authorization code flow with PKCE, as a confidential web
// app. The console validates the ID token itself, as Microsoft's identity platform documentation lists for web apps
// (read on 1 December 2026): the RS256 signature against the tenant's JWKS, then iss, aud, nonce, exp, nbf, iat and tid.
// Only the owner's object id signs in. Tests run against fake-entra.ts; no real tenant is used.
import { createHash, createPublicKey, type JsonWebKey, randomBytes, verify } from "node:crypto";
import type { Parsed } from "../core/parse.ts";

export type EntraConfig = {
	// The tenant's v2.0 authority, such as https://login.microsoftonline.com/{tenant}/v2.0. Its discovery document names
	// the endpoints and the issuer.
	authority: string;
	tenantId: string;
	clientId: string;
	clientSecret: string;
	redirectUri: string;
	ownerObjectId: string;
};

type Metadata = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };
export type Pending = { state: string; nonce: string; verifier: string };
export type Owner = { oid: string; name: string };

const b64url = (b: Buffer) => b.toString("base64url");
const SKEW_S = 300;

export type TokenCheck = { issuer: string; audience: string; nonce: string; tenantId: string; now: number };

// The ID token's claims once its signature and every claim the documentation lists check out.
export function verifyIdToken(token: string, keys: readonly JsonWebKey[], want: TokenCheck): Parsed<Record<string, unknown>> {
	const no = (why: string): Parsed<never> => ({ ok: false, errors: [why] });
	const parts = token.split(".");
	if (parts.length !== 3) return no("malformed");
	const [h, p, s] = parts as [string, string, string];
	let header: { alg?: string; kid?: string };
	let claims: Record<string, unknown>;
	try {
		header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
		claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
	} catch {
		return no("malformed");
	}
	if (header.alg !== "RS256") return no("alg");
	const jwk = keys.find((k) => (k as { kid?: string }).kid === header.kid && k.kty === "RSA");
	if (!jwk) return no("unknown_key");
	if (!verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url"))) return no("signature");
	const num = (k: string) => (typeof claims[k] === "number" ? (claims[k] as number) : NaN);
	if (claims.iss !== want.issuer) return no("iss");
	if (claims.aud !== want.audience) return no("aud");
	if (claims.tid !== want.tenantId) return no("tid");
	if (claims.nonce !== want.nonce) return no("nonce");
	const now = Math.floor(want.now / 1000);
	if (!(num("exp") > now - SKEW_S)) return no("exp");
	if (claims.nbf !== undefined && !(num("nbf") <= now + SKEW_S)) return no("nbf");
	if (!(num("iat") <= now + SKEW_S)) return no("iat");
	return { ok: true, value: claims };
}

export function entra(cfg: EntraConfig, get: typeof fetch = fetch) {
	let meta: Promise<Metadata> | null = null;
	const json = async (r: Response): Promise<unknown> => {
		if (!r.ok) throw new Error(`entra: ${r.url} answered ${r.status}`);
		return r.json();
	};
	// The discovery document, fetched once it succeeds. A failed fetch is dropped, so the next sign-in tries again.
	const metadata = () =>
		(meta ??= (get(`${cfg.authority}/.well-known/openid-configuration`).then(json) as Promise<Metadata>).catch((e) => {
			meta = null;
			throw e;
		}));

	// The redirect that starts a sign-in, and what the callback must match.
	async function begin(): Promise<{ url: string; pending: Pending }> {
		const m = await metadata();
		const pending = { state: b64url(randomBytes(24)), nonce: b64url(randomBytes(24)), verifier: b64url(randomBytes(32)) };
		const u = new URL(m.authorization_endpoint);
		const q = {
			client_id: cfg.clientId,
			response_type: "code",
			redirect_uri: cfg.redirectUri,
			response_mode: "query",
			scope: "openid profile",
			state: pending.state,
			nonce: pending.nonce,
			code_challenge: b64url(createHash("sha256").update(pending.verifier).digest()),
			code_challenge_method: "S256",
		};
		for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
		return { url: u.toString(), pending };
	}

	// The callback: the state must match, the code is redeemed with the PKCE verifier, and the ID token must name the owner.
	async function finish(pending: Pending | undefined, query: URLSearchParams, now: number): Promise<Parsed<Owner>> {
		const no = (why: string): Parsed<never> => ({ ok: false, errors: [why] });
		if (!pending || query.get("state") !== pending.state) return no("state");
		const code = query.get("code");
		if (!code) return no(query.get("error") ?? "no_code");
		const m = await metadata();
		const body = new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri, code_verifier: pending.verifier, scope: "openid profile" });
		const r = await get(m.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
		if (!r.ok) return no("token_endpoint");
		const tokens = (await r.json()) as { id_token?: string };
		if (typeof tokens.id_token !== "string") return no("no_id_token");
		const { keys } = (await get(m.jwks_uri).then(json)) as { keys: JsonWebKey[] };
		const checked = verifyIdToken(tokens.id_token, keys, { issuer: m.issuer, audience: cfg.clientId, nonce: pending.nonce, tenantId: cfg.tenantId, now });
		if (!checked.ok) return checked;
		if (checked.value.oid !== cfg.ownerObjectId) return no("not_owner");
		return { ok: true, value: { oid: String(checked.value.oid), name: String(checked.value.name ?? "Owner") } };
	}

	return { begin, finish };
}

export type Entra = ReturnType<typeof entra>;
