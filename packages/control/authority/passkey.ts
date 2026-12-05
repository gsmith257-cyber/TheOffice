// The operator's step for the owner's first passkey (docs/spec/07-security.md#the-owners-signature): sign the record
// the console's Passkey page shows with the owner key, and print the signed record for the owner to paste back. The
// same step signs a removal, { credential_id, removed_at }, when the owner has no passkey left to sign one.
//   node packages/control/authority/passkey.ts <record.json> <owner private key PEM>
// It reads no database and sends nothing. control checks the signature when the console sends the record.
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { ENROLLMENT_KEYS, parsePasskey, REMOVAL_KEYS } from "../../core/authority/owner-key.ts";
import { signDocument } from "../../core/authority/signed.ts";

const [recordPath, keyPath] = process.argv.slice(2);
if (!recordPath || !keyPath) throw new Error("usage: node passkey.ts <record.json> <owner private key PEM>");
const record = JSON.parse(readFileSync(recordPath, "utf8"));
const keys = Object.keys(record).sort().join();
if (keys === ENROLLMENT_KEYS.join()) {
	const p = parsePasskey(record);
	if (!p.ok) throw new Error(p.errors.join("; "));
} else if (keys !== REMOVAL_KEYS.join()) throw new Error(`the record must hold exactly ${ENROLLMENT_KEYS.join(", ")}, or ${REMOVAL_KEYS.join(", ")}`);
console.log(signDocument(record, createPrivateKey(readFileSync(keyPath, "utf8"))));
