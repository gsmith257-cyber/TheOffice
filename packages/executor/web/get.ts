// One GET of a public page (docs/spec/08-connectors.md#web-fetch): it carries no credential, cookie or name of ours, it
// connects only to a public address, and it stops at a size.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import type { Agent } from "node:http";
import { BlockList, isIPv6, type LookupFunction } from "node:net";

// The name robots.txt knows this reader by.
export const READER = "OfficeResearch";
export const BODY_LIMIT = 3_000_000;

export type Got = { status: number; type: string; charset: string; location: string | null; body: Buffer; cut: boolean };
export type Get = (url: URL, signal: AbortSignal) => Promise<Got>;
export class NotPublic extends Error {}
export class Encoded extends Error {}

// Every IPv4 range that is not the public internet's (the IANA special-purpose registry), and Azure's own platform
// address, which looks public and answers only from inside. Of IPv6 only 2000::/3 is public, less these ranges.
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3], ["168.63.129.16", 32]] as const) NOT_PUBLIC.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) NOT_PUBLIC.addSubnet(net, bits, "ipv6");
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet("2000::", 3, "ipv6");
export const isPublic = (address: string): boolean => (isIPv6(address) ? PUBLIC_V6.check(address, "ipv6") && !NOT_PUBLIC.check(address, "ipv6") : !NOT_PUBLIC.check(address, "ipv4"));

// The connection's own name lookup, so the address that was checked is the one connected to.
export const publicLookup =
	(resolve: (host: string, done: (e: Error | null, all: LookupAddress[]) => void) => void = (host, done) => dnsLookup(host, { all: true }, done)): LookupFunction =>
	(host, options, done) =>
		resolve(host, (e, all) => {
			const bad = e ? undefined : all.find((a) => !isPublic(a.address));
			const first = all?.[0];
			if (e || bad || !first) done(e ?? new NotPublic(`${host} resolves to ${bad ? "an address that is not public" : "no address"}`), "", 0);
			else if (options.all) done(null, all);
			else done(null, first.address, first.family);
		});

export function publicGet(o: { agent?: Agent; lookup?: LookupFunction } = {}): Get {
	return (url, signal) =>
		new Promise((resolve, reject) => {
			const headers = { "user-agent": `${READER}/1.0`, accept: "text/html, text/plain;q=0.9, application/json;q=0.9", "accept-language": "en", "accept-encoding": "identity" };
			const req = request(url, { method: "GET", headers, signal, lookup: o.lookup ?? publicLookup(), agent: o.agent ?? false }, (res) => {
				const [type = "", ...params] = (res.headers["content-type"] ?? "").split(";").map((s) => s.trim().toLowerCase());
				const encoding = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
				const chunks: Buffer[] = [];
				let size = 0;
				const done = (cut: boolean) =>
					resolve({ status: res.statusCode ?? 0, type, charset: params.find((p) => p.startsWith("charset="))?.slice(8).replaceAll('"', "") ?? "utf-8", location: res.headers.location ?? null, body: Buffer.concat(chunks).subarray(0, BODY_LIMIT), cut });
				if (encoding !== "identity") {
					res.destroy();
					reject(new Encoded(`the site answered in ${encoding}, which it was asked not to`));
					return;
				}
				res.on("data", (c: Buffer) => {
					chunks.push(c);
					size += c.length;
					if (size > BODY_LIMIT) {
						done(true);
						res.destroy();
					}
				});
				res.on("end", () => done(false));
				res.on("error", reject);
			});
			req.on("error", reject);
			req.end();
		});
}
