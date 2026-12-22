// The console's client for control's /console routes (D11 b, L88; packages/control/loop/console.ts). It implements the
// console's ports over HTTP: each call posts `{ session, args }` to `/console/<method>` with the console key as its
// bearer token, and takes an answer only when its MAC_HEADER verifies under that key, as executorPorts does with the
// internal key. The console holds no other key, so it cannot call the executor's or the runner's routes.
import { MAC_HEADER, macOf, same } from "../core/mac.ts";
import type { OwnerSession } from "../control/authority/authority.ts";
import type { ConsoleMethod } from "../control/loop/console.ts";
import type { ConsoleConfig } from "./server.ts";

export type ControlPorts = Required<Pick<ConsoleConfig, "control" | "transcripts" | "capital" | "results" | "withheld" | "statement" | "financing" | "accounts" | "vendors" | "improvements" | "objectives" | "connectors">>;

export function controlClient(base: string, key: string, get: typeof fetch = fetch): ControlPorts {
	async function call(method: ConsoleMethod, session: OwnerSession | null, args: unknown = null): Promise<any> {
		const path = `/console/${method}`;
		const r = await get(new URL(path, base), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ session, args }) });
		const text = await r.text();
		if (r.status !== 200) throw new Error(`control answered ${path} with ${r.status}`);
		if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) throw new Error(`control's answer to ${path} does not carry the console key`);
		return JSON.parse(text);
	}
	// A command whose one argument carries the owner's session among its fields.
	const fields = (method: ConsoleMethod, x: object) => {
		const { session = null, ...args } = x as { session?: OwnerSession | null };
		return call(method, session, args);
	};
	return {
		control: {
			decide: (x) => fields("decide", x),
			stop: (x) => fields("stop", x),
			releaseHold: (x) => fields("releaseHold", x),
			publishPolicy: (doc, session) => call("publishPolicy", session ?? null, doc),
			signStanding: (doc, session) => call("signStanding", session ?? null, doc),
			clearException: (x) => fields("clearException", x),
			signOwnerDecisions: (doc, session) => call("signOwnerDecisions", session ?? null, doc),
			enrollPasskey: (doc, session) => call("enrollPasskey", session ?? null, doc),
			removePasskey: (doc, session) => call("removePasskey", session ?? null, doc),
			releaseReservation: (x) => fields("releaseReservation", x),
			delegate: (doc, session) => call("delegate", session ?? null, doc),
			startCheck: (day) => call("startCheck", null, day),
			passkeys: () => call("passkeys", null),
		},
		transcripts: { read: (by, run, reason) => call("transcripts.read", by as OwnerSession, { run, reason }) },
		capital: { setByOwner: (doc, session) => call("capital.setByOwner", session ?? null, doc), changes: () => call("capital.changes", null) },
		results: { waiting: (by) => call("results.waiting", by), accept: (x) => fields("results.accept", x) },
		withheld: { read: (by, task, run) => call("withheld.read", by, { task, run }) },
		statement: { import: (by, x) => call("statement.import", by, x) },
		financing: { record: (x) => fields("financing.record", x) },
		accounts: { list: () => call("accounts.list", null), confirm: (x) => fields("accounts.confirm", x) },
		vendors: { list: (at) => call("vendors.list", null, at), record: (x) => fields("vendors.record", x), price: (x) => fields("vendors.price", x) },
		improvements: { close: (x) => fields("improvements.close", x) },
		objectives: { decide: (x) => fields("objectives.decide", x) },
		connectors: { revoke: (x) => fields("connectors.revoke", x) },
	};
}
