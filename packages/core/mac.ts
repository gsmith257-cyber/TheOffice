// The internal ports' key (control's and the executor's): a caller sends it as a bearer token, and every answer carries
// in MAC_HEADER the HMAC of the route and the body under it, so a caller takes only an answer the key's holder signed.
import { createHmac, timingSafeEqual } from "node:crypto";

export const MAC_HEADER = "x-office-mac";
export const macOf = (key: string, path: string, body: string): string => createHmac("sha256", key).update(`${path}\n${body}`, "utf8").digest("base64url");

// Two header values compared in constant time.
export const same = (a: string, b: string): boolean => {
	const [x, y] = [Buffer.from(a), Buffer.from(b)];
	return x.length === y.length && timingSafeEqual(x, y);
};
