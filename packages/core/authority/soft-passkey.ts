// A software authenticator for tests: it makes the WebAuthn assertion a browser returns from
// navigator.credentials.get, for the console's database tests and owner-key.test.ts. The Live run uses Chromium's
// virtual authenticator instead. `over` changes one input, so a test can show each check refuses it.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { challengeOf, PASSKEY_SIGNATURE, type Passkey } from "./owner-key.ts";

export type Over = { type?: string; challenge?: string; origin?: string; crossOrigin?: boolean; rpId?: string; flags?: number };

export function softPasskey(rpId: string, origin: string, entity: string, alg: "ES256" | "Ed25519" = "ES256") {
	const pair = alg === "ES256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
	const credentialId = randomBytes(16).toString("base64url");
	const passkey: Passkey = { credentialId, publicKey: pair.publicKey, rpId, origin };
	let counter = 0;
	return {
		passkey,
		// What the console's passkey page shows for the operator to record, for `entity`.
		record: { credential_id: credentialId, entity, public_key: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"), rp_id: rpId, origin },
		// The signature field for `body`: the assertion, as the console's browser code encodes it.
		sign(body: string, over: Over = {}): string {
			const clientDataJSON = Buffer.from(JSON.stringify({ type: over.type ?? "webauthn.get", challenge: over.challenge ?? challengeOf(body), origin: over.origin ?? origin, crossOrigin: over.crossOrigin ?? false }));
			const count = Buffer.alloc(4);
			count.writeUInt32BE(++counter);
			const authData = Buffer.concat([createHash("sha256").update(over.rpId ?? rpId).digest(), Buffer.from([over.flags ?? 0x05]), count]);
			const data = Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]);
			const sig = alg === "ES256" ? sign("sha256", data, { key: pair.privateKey, dsaEncoding: "der" }) : sign(null, data, pair.privateKey);
			return PASSKEY_SIGNATURE + [authData, clientDataJSON, sig].map((b) => b.toString("base64url")).join(".");
		},
	};
}
export type SoftPasskey = ReturnType<typeof softPasskey>;
