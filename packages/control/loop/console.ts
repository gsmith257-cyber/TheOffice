// Control's /console routes (D11 b, L88; docs/spec/02-architecture.md#processes-and-data-flow): the console's own process calls
// control here for every owner command and for the reads only control makes, the waiting results with their withheld
// values null, a withheld field, a transcript and the owner-capital limits. A route is `POST /console/<method>` with
// `Authorization: Bearer <console key>` and the JSON body `{ session, args }`. It answers JSON with MAC_HEADER set to
// macOf(console key, path, text), as control's internal routes sign with theirs. The console key opens only these routes
// and the internal key none of them, and without a console key every one answers 404. The session is the console's claim
// that the owner signed in through Entra, as it was in-process; control verifies every passkey-signed document itself.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { IsoDay } from "../../core/authority/owner-decisions.ts";
import { MAC_HEADER, macOf, same } from "../../core/mac.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { ImprovementPort } from "../improvement/improvement.ts";
import type { AccountDirectory } from "../authority/accounts.ts";
import type { Authority, OwnerSession } from "../authority/authority.ts";
import type { ObjectivePort } from "../delivery/delivery.ts";
import type { DepositPort } from "../ledger/deposit.ts";
import type { ConnectorPort } from "../provisioning/connectors.ts";
import { STATEMENT_MAX_BYTES, type StatementPort } from "../ledger/upload.ts";
import type { taskControl } from "../tasks/tasks.ts";
import type { Viewed, Waiting } from "../tasks/waiting.ts";
import type { OwnerCapitalLimits } from "../ventures/limits.ts";

// What control serves the console with: its authority, the owner's transcript read, the owner-capital limits, the
// waiting results and acceptByPerson, Show's recorded read, the owner's bank statement upload (L99), the account
// directory (L127), the owner's record of a deposit (L135), the owner's decision on a company objective (L144) and the owner's revocation of
// a connector (L146).
export type ConsoleTargets = {
	accounts: Pick<AccountDirectory, "list" | "confirm">;
	statement: StatementPort;
	financing: DepositPort;
	improvements: ImprovementPort;
	objectives: ObjectivePort;
	connectors: ConnectorPort;
	authority: Pick<Authority, "decide" | "stop" | "releaseHold" | "publishPolicy" | "signStanding" | "clearException" | "signOwnerDecisions" | "enrollPasskey" | "removePasskey" | "releaseReservation" | "startCheck" | "passkeys" | "delegate" | "vendors" | "registerVendor" | "recordQuote">;
	transcripts: { read(by: OwnerSession, run: string, reason: string): Promise<{ ok: true; text: string } | { ok: false; reason: string }> };
	capital: Pick<OwnerCapitalLimits, "setByOwner" | "changes">;
	results: { waiting(by: OwnerSession): Promise<Waiting[]>; accept: ReturnType<typeof taskControl>["acceptByPerson"] };
	withheld: { read(by: OwnerSession, task: string, run: string): Promise<Viewed> };
};

// What a route's args hold: a record of named fields, a signed document as text, or nothing. A `read` route records
// nothing and takes a null session; every other route needs the owner's.
type Route = { args: "record" | "text" | "none" | "read"; call(t: ConsoleTargets, session: OwnerSession, args: any): Promise<unknown> };

// The allowlist (L88, L99's statement.import, L127's accounts, L132's delegate, L135's financing.record, L138's vendors and improvements.close,
// L144's objectives.decide and L146's connectors.revoke): every method the console may call,
// and no other. A name outside it answers 404.
export const CONSOLE_ROUTES = {
	decide: { args: "record", call: (t, session, x) => t.authority.decide({ ...x, session }) },
	stop: { args: "record", call: (t, session, x) => t.authority.stop({ ...x, session }) },
	releaseHold: { args: "record", call: (t, session, x) => t.authority.releaseHold({ ...x, session }) },
	publishPolicy: { args: "text", call: (t, session, doc) => t.authority.publishPolicy(doc, session) },
	signStanding: { args: "text", call: (t, session, doc) => t.authority.signStanding(doc, session) },
	clearException: { args: "record", call: (t, session, x) => t.authority.clearException({ ...x, session }) },
	signOwnerDecisions: { args: "text", call: (t, session, doc) => t.authority.signOwnerDecisions(doc, session) },
	enrollPasskey: { args: "text", call: (t, session, doc) => t.authority.enrollPasskey(doc, session) },
	removePasskey: { args: "text", call: (t, session, doc) => t.authority.removePasskey(doc, session) },
	releaseReservation: { args: "record", call: (t, session, x) => t.authority.releaseReservation({ ...x, session }) },
	delegate: { args: "text", call: (t, session, doc) => t.authority.delegate(doc, session) },
	startCheck: { args: "read", call: (t, _session, day) => t.authority.startCheck(String(day) as IsoDay) },
	passkeys: { args: "read", call: (t) => t.authority.passkeys() },
	"transcripts.read": { args: "record", call: (t, session, x) => t.transcripts.read(session, String(x.run), String(x.reason)) },
	"capital.setByOwner": { args: "text", call: (t, session, doc) => t.capital.setByOwner(doc, session) },
	"capital.changes": { args: "read", call: (t) => t.capital.changes() },
	"results.waiting": { args: "none", call: (t, session) => t.results.waiting(session) },
	"results.accept": { args: "record", call: (t, session, x) => t.results.accept({ ...x, session }) },
	"withheld.read": { args: "record", call: (t, session, x) => t.withheld.read(session, String(x.task), String(x.run)) },
	"statement.import": { args: "record", call: (t, session, x) => t.statement.import(session, { bank: String(x.bank), csv: String(x.csv) }) },
	"financing.record": { args: "record", call: (t, session, x) => t.financing.record({ ...x, session }) },
	"accounts.list": { args: "read", call: (t) => t.accounts.list() },
	"accounts.confirm": { args: "record", call: (t, session, x) => t.accounts.confirm({ ...x, session }) },
	"vendors.list": { args: "read", call: (t, _session, at) => t.authority.vendors(String(at) as Instant) },
	"vendors.record": { args: "record", call: (t, session, x) => t.authority.registerVendor({ ...x, session }) },
	"vendors.price": { args: "record", call: (t, session, x) => t.authority.recordQuote({ ...x, session }) },
	"improvements.close": { args: "record", call: (t, session, x) => t.improvements.close({ ...x, session }) },
	"objectives.decide": { args: "record", call: (t, session, x) => t.objectives.decide({ ...x, session }) },
	"connectors.revoke": { args: "record", call: (t, session, x) => t.connectors.revoke({ ...x, session }) },
} satisfies Record<string, Route>;
export type ConsoleMethod = keyof typeof CONSOLE_ROUTES;
export const CONSOLE_PREFIX = "/console/";

// A signed document, a policy among them, fits well inside the console's own form limit. A statement CSV up to that limit
// fits too once JSON escapes it, at most six characters for one.
const BODY_LIMIT = 6 * STATEMENT_MAX_BYTES + 64 * 1024;
const isSession = (s: unknown): s is OwnerSession => typeof s === "object" && s !== null && ["id", "oid", "signed_in_at"].every((k) => typeof (s as Record<string, unknown>)[k] === "string");
const isRecord = (x: unknown) => typeof x === "object" && x !== null && !Array.isArray(x);

// Control's handler for a path under CONSOLE_PREFIX, keyed by the console key, or by none.
export function consoleListener(key: string | undefined, targets: ConsoleTargets): (path: string, req: IncomingMessage, res: ServerResponse) => Promise<void> {
	return async (path, req, res) => {
		const method = path.slice(CONSOLE_PREFIX.length);
		const route: Route | null = Object.hasOwn(CONSOLE_ROUTES, method) ? CONSOLE_ROUTES[method as ConsoleMethod] : null;
		if (!key || !route || req.method !== "POST") return void res.writeHead(404).end();
		if (!same(req.headers.authorization ?? "", `Bearer ${key}`)) return void res.writeHead(401).end();
		let raw = "";
		for await (const chunk of req) {
			raw += chunk;
			if (raw.length > BODY_LIMIT) return void res.writeHead(413).end();
		}
		let body: { session?: unknown; args?: unknown };
		try {
			body = JSON.parse(raw);
		} catch {
			return void res.writeHead(400).end();
		}
		const session = isSession(body?.session) ? body.session : null;
		const args = body?.args ?? null;
		const shaped = route.args === "record" ? isRecord(args) : route.args === "text" ? typeof args === "string" : true;
		if (!shaped || (body?.session !== null && !session) || (!session && route.args !== "read")) return void res.writeHead(400).end();
		const text = JSON.stringify((await route.call(targets, session as OwnerSession, args)) ?? null);
		res.writeHead(200, { "content-type": "application/json", [MAC_HEADER]: macOf(key, path, text) }).end(text);
	};
}
