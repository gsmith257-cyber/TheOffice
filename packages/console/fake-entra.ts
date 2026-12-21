// A fake Microsoft Entra tenant for tests and the live script: OIDC discovery, an authorize endpoint that signs the
// configured user in at once, a token endpoint that checks the client secret and the PKCE verifier, and a JWKS. It
// mints RS256 ID tokens with the claims the console checks. No real tenant or credential is involved.
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeUser = { oid: string; name: string };
export type FakeEntra = {
	authority: string;
	tenantId: string;
	clientId: string;
	clientSecret: string;
	// Who the next sign-in returns, and claims a test may override on the next token.
	user: FakeUser;
	tamper: Record<string, unknown> | null;
	close(): Promise<void>;
};

// `nowMs` dates its tokens: a console on another clock than the wall's needs a tenant on the same one.
export async function fakeEntra(owner: FakeUser, nowMs: () => number = Date.now): Promise<FakeEntra> {
	const tenantId = randomUUID();
	const clientId = randomUUID();
	const clientSecret = randomBytes(16).toString("hex");
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const kid = randomBytes(8).toString("hex");
	const codes = new Map<string, { nonce: string; challenge: string; redirect: string; user: FakeUser }>();
	const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", f.authority);
		const send = (status: number, body: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const path = url.pathname.slice(new URL(f.authority).pathname.length);
		if (path === "/.well-known/openid-configuration")
			return send(200, { issuer: f.authority, authorization_endpoint: `${f.authority}/authorize`, token_endpoint: `${f.authority}/token`, jwks_uri: `${f.authority}/keys` });
		if (path === "/keys") return send(200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" }] });
		if (path === "/authorize") {
			const q = url.searchParams;
			if (q.get("client_id") !== clientId || q.get("code_challenge_method") !== "S256") return send(400, { error: "invalid_request" });
			const code = randomBytes(16).toString("hex");
			codes.set(code, { nonce: q.get("nonce") ?? "", challenge: q.get("code_challenge") ?? "", redirect: q.get("redirect_uri") ?? "", user: f.user });
			const back = new URL(q.get("redirect_uri") ?? "");
			back.searchParams.set("code", code);
			back.searchParams.set("state", q.get("state") ?? "");
			return res.writeHead(302, { location: back.toString() }).end();
		}
		if (path === "/token" && req.method === "POST") {
			let raw = "";
			for await (const chunk of req) raw += chunk;
			const q = new URLSearchParams(raw);
			const c = codes.get(q.get("code") ?? "");
			codes.delete(q.get("code") ?? "");
			const verifier = createHash("sha256").update(q.get("code_verifier") ?? "").digest("base64url");
			if (!c || q.get("client_secret") !== clientSecret || q.get("client_id") !== clientId || verifier !== c.challenge || q.get("redirect_uri") !== c.redirect) return send(400, { error: "invalid_grant" });
			const now = Math.floor(nowMs() / 1000);
			const claims = { iss: f.authority, aud: clientId, tid: tenantId, oid: c.user.oid, name: c.user.name, nonce: c.nonce, iat: now, nbf: now, exp: now + 3600, ...f.tamper };
			const head = b64({ alg: "RS256", typ: "JWT", kid });
			const body = b64(claims);
			const sig = sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
			return send(200, { token_type: "Bearer", id_token: `${head}.${body}.${sig}` });
		}
		send(404, { error: "not_found" });
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const port = (server.address() as AddressInfo).port;
	const f: FakeEntra = {
		authority: `http://127.0.0.1:${port}/${tenantId}/v2.0`,
		tenantId,
		clientId,
		clientSecret,
		user: owner,
		tamper: null,
		close: () => new Promise<void>((ok) => server.close(() => ok())),
	};
	return f;
}
