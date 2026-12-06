// The record the Passkey page's browser code builds once the owner creates a passkey, as parsePasskey in
// packages/core/authority/owner-key.ts reads it: canonical JSON, its keys in order and each value a string. `form` is
// the dataset of the page's enroll form, which names the relying party and the console's entity.
export const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

export function enrollmentRecord(form, origin, rawId, publicKey) {
	return JSON.stringify({ credential_id: b64url(rawId), entity: form.entity, origin, public_key: btoa(String.fromCharCode(...new Uint8Array(publicKey))), rp_id: form.rpId });
}
