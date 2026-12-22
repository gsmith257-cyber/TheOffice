// The console process (build plan PR-09): the owner's web interface. It reads as office_console and writes nothing
// itself. Each owner command goes to `control` through the Control port, which records the change and its event in
// one transaction (G-70), with the owner's session on the event. Business rules stay in core and control; this file
// parses the owner's form, calls one command and renders what it returns.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Authority, OwnerCapitalAnswer, OwnerSession, HandAnswer } from "../control/authority/authority.ts";
import type { TestAnswer } from "../control/research/market-test.ts";
import { canonical } from "../core/authority/digest.ts";
import type { StopScope } from "../core/authority/hold.ts";
import { ACTION_KINDS, type ActionKind } from "../core/authority/kinds.ts";
import { type IsoDay, parseOwnerDecisions } from "../core/authority/owner-decisions.ts";
import { COVERABLE, parseStanding } from "../core/authority/standing.ts";
import type { ActionRequestId, HoldId, LegalEntityId, OwnerExceptionId, ReservationId, RoleId } from "../core/ids.ts";
import type { Instant, VendorKey } from "../core/treasury/keys.ts";
import type { Entra, Owner, Pending } from "./entra.ts";
import { batchPage, cashPage, decisionsPage, h, type Html, inboxPage, layout, limitSentence, limitsPanel, loopPage, money, type Notice, passkeyPage, policyPage, previewPage, signinPage, signPanel, standingPage } from "./page.ts";
import { effectiveLimits, isLimitField, LIMIT_REASON_MAX, type LimitField, validLimit, validReason } from "../core/ventures/capital.ts";
import type { OwnerCapitalLimits } from "../control/ventures/limits.ts";
import { unapproved } from "../control/treasury/treasury.ts";
import { after, formatCursor, parseCursor } from "./office/project.ts";
import { delta, liveHandoff, officePage, REGIONS } from "./office/page.ts";
import { previewPolicy } from "./preview.ts";
import { assignedPage, ladderOf, taskTypesPage } from "./tasktypes.ts";
import { staffingPage } from "./staffing.ts";
import { parsePolicy } from "../core/staffing/staffing.ts";
import { type BoardPolicy, boardPage, portfolioPage } from "./board/board.ts";
import { auditPage, type TranscriptPort, transcriptPage } from "./audit/audit.ts";
import { type WithheldPort, withShown } from "./results.ts";
import type { Reads } from "./read.ts";
import { REASON_MAX, REFUSED, type ResultsPort, resultsPage } from "./results.ts";
import type { DepositPort } from "../control/ledger/deposit.ts";
import { STATEMENT_MAX_BYTES, type StatementPort } from "../control/ledger/upload.ts";
import type { AccountDirectory } from "../control/authority/accounts.ts";
import type { Outcome } from "../control/compliance/cases.ts";
import { nextOf } from "../control/authority/delegations.ts";
import { zoned } from "../control/loop/cycles.ts";
import type { ImprovementPort } from "../control/improvement/improvement.ts";
import type { ObjectivePort } from "../control/delivery/delivery.ts";
import type { ConnectorPort } from "../control/provisioning/connectors.ts";
import { accountsPage, recorded, waitingAccounts } from "./accounts.ts";
import { connectorsPanel } from "./connectors.ts";
import { companyPanel } from "./objectives.ts";
import { price, VENDOR_REFUSED, type VendorPort, vendorsPage } from "./vendors.ts";
import { permissionsPage, says, waitingRoles } from "./permissions.ts";
import { DEPOSIT_REFUSED, statementPage } from "./statement.ts";
import { minutesOf } from "./static/timer.js";

// The owner commands the console sends to control.
export type Control = Pick<Authority, "decide" | "stop" | "releaseHold" | "publishPolicy" | "signStanding" | "clearException" | "signOwnerDecisions" | "enrollPasskey" | "removePasskey" | "releaseReservation" | "startCheck" | "passkeys" | "delegate">;

export type ConsoleConfig = {
	entity: LegalEntityId;
	// The owner's role, which every command names.
	owner: RoleId;
	reads: Reads;
	control: Control;
	entra: Entra;
	// The passkeys' relying party: the console's host name. The owner enrolls passkeys for it on the passkey page.
	rpId: string;
	// Secure cookies need HTTPS. Only the local test harness turns them off.
	secureCookies: boolean;
	// The operating policy, spec/policy/operating.launch.json (G-30). Its sections reach code through config, never from a
	// policy_version document, which holds only treasury keys. The Staffing page states its Workers share and limits, and
	// the board reads its accountability section.
	operating: { accountability: BoardPolicy; ventures: { owner_capital: Record<LimitField, number> } };
	// The control plane's time zone, an IANA name: the month whose follow-up record the board shows, as G-63 counts it.
	tz: string;
	now?: () => Instant;
	// The owner's transcript reads, through control (PR-09c). Without it the console reads no transcript.
	transcripts?: TranscriptPort;
	// G-18's owner-capital limits, through control: every change, read with the owner's documents verified, and the
	// owner's signed change. Without it the weekly batch shows no limits. Their defaults come from `operating`'s ventures
	// section.
	capital?: Pick<OwnerCapitalLimits, "setByOwner" | "changes">;
	// The results the owner accepts (G-34): control's waiting results, each withheld value null, and its acceptByPerson.
	// Without it the page says nothing is wired.
	results?: ResultsPort;
	// The owner's read of a waiting result's customer personal and payment fields, through control's showResult, which
	// records result.viewed with the owner's session first (L70). Without it, Show answers 404.
	withheld?: WithheldPort;
	// The owner's daily bank statement upload, through control's statement.import, which imports it as the Controller
	// (L99), and the banks whose export it takes. Without either the Statement page has no upload form.
	statement?: StatementPort;
	// The owner's record of a deposit before its bank line arrives (L135).
	financing?: DepositPort;
	uploadBanks?: readonly string[];
	// The account directory, through control: the owner's confirmation that each provider account can be recovered (L127).
	accounts?: Pick<AccountDirectory, "list" | "confirm">;
	// The vendor registry, through control: the accounts the owner made at vendors and the prices they pay (G-13, L138).
	vendors?: VendorPort;
	// The owner's close of an improvement item, through control (L138).
	improvements?: ImprovementPort;
	// The owner's decision on the CEO's company objective, through control (L144).
	objectives?: ObjectivePort;
	// The owner's revocation of a connector, through control (L146).
	connectors?: ConnectorPort;
};

type Session = { public: OwnerSession; owner: Owner; csrf: string; expires: number; notice: Notice | null };
const SESSION_MS = 8 * 3_600_000;
const SIGNIN_MS = 10 * 60_000;
// Sign-ins started and not finished. Past this many the oldest is dropped, so unauthenticated requests cannot grow it.
const PENDING_MAX = 32;
const BODY_LIMIT = 256 * 1024;
const STATIC: Record<string, [string, string]> = {
	"/static/console.css": ["text/css; charset=utf-8", "console.css"],
	"/static/console.js": ["text/javascript; charset=utf-8", "console.js"],
	"/static/office.js": ["text/javascript; charset=utf-8", "office.js"],
	"/static/passkey.js": ["text/javascript; charset=utf-8", "passkey.js"],
	"/static/timer.js": ["text/javascript; charset=utf-8", "timer.js"],
	"/static/board.js": ["text/javascript; charset=utf-8", "board.js"],
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const STOPPABLE = Object.keys(ACTION_KINDS).filter((k) => !ACTION_KINDS[k as ActionKind].stopRunbook) as ActionKind[];

const cookies = (req: IncomingMessage) => new Map((req.headers.cookie ?? "").split(";").map((c) => c.trim().split("=") as [string, string]).filter(([k, v]) => k && v));
function same(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}
const dollars = (s: string | null) => (s && /^\d+(\.\d{1,2})?$/.test(s.trim()) ? Math.round(Number(s.trim()) * 100) : NaN);
// A draft document from a form, or NOT_JSON.
const NOT_JSON = Symbol("not JSON");
const json = (s: string): unknown => {
	try {
		return JSON.parse(s);
	} catch {
		return NOT_JSON;
	}
};
const refusedText = (reason: string) => `Control refused: ${reason.replaceAll("_", " ")}.`;

async function form(req: IncomingMessage): Promise<URLSearchParams> {
	let raw = "";
	for await (const chunk of req) {
		raw += chunk;
		if (raw.length > BODY_LIMIT) throw new Error("body too large");
	}
	return new URLSearchParams(raw);
}

// A larger upload is read to its end and dropped, up to this size, so the browser gets the page that says so.
const DRAIN_LIMIT = 64 * BODY_LIMIT;
// The Statement page's body: a file at control's limit, with room for the form's other fields and the multipart framing,
// so control's statement.import decides a file near the limit.
const UPLOAD_LIMIT = STATEMENT_MAX_BYTES + 16 * 1024;
// The Statement page's multipart/form-data body: each field's text by name, a file's included. "too_large" once the body
// passes UPLOAD_LIMIT, and null for a body of another type.
async function multipart(req: IncomingMessage): Promise<Map<string, string> | "too_large" | null> {
	const type = req.headers["content-type"] ?? "";
	const boundary = /^multipart\/form-data;.*\bboundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type);
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size <= UPLOAD_LIMIT) chunks.push(chunk);
		else if (size > DRAIN_LIMIT) return req.destroy(), "too_large";
	}
	if (size > UPLOAD_LIMIT) return "too_large";
	if (!boundary) return null;
	const fields = new Map<string, string>();
	for (const part of Buffer.concat(chunks).toString("utf8").split(`--${boundary[1] ?? boundary[2]}`)) {
		const head = part.indexOf("\r\n\r\n");
		const name = head < 0 ? undefined : /[;\s]name="([^"]*)"/.exec(part.slice(0, head))?.[1];
		if (name !== undefined) fields.set(name, part.slice(head + 4, part.endsWith("\r\n") ? -2 : undefined));
	}
	return fields;
}

export function consoleServer(cfg: ConsoleConfig): Server {
	const now = cfg.now ?? (() => new Date().toISOString() as Instant);
	const clock = () => Date.parse(now());
	const sessions = new Map<string, Session>();
	const signins = new Map<string, Pending & { expires: number }>();
	const assets = Object.fromEntries(Object.entries(STATIC).map(([path, [type, file]]) => [path, [type, readFileSync(new URL(`./static/${file}`, import.meta.url))] as const]));
	const cookie = (name: string, value: string, ms: number) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}${cfg.secureCookies ? "; Secure" : ""}`;
	const staffingPolicy = ((p) => (p.ok ? p.value : null))(parsePolicy(cfg.operating));
	const sweep = (m: Map<string, { expires: number }>) => {
		const t = clock();
		for (const [k, v] of m) if (v.expires <= t) m.delete(k);
	};

	async function handle(req: IncomingMessage, res: ServerResponse) {
		const url = new URL(req.url ?? "/", "http://console");
		const path = url.pathname;
		const send = (status: number, type: string, body: string | Buffer, headers: Record<string, string | string[]> = {}) =>
			res.writeHead(status, { "content-type": type, "content-security-policy": CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store", ...headers }).end(body);
		const redirect = (to: string, headers: Record<string, string | string[]> = {}) => send(303, "text/plain", "", { location: to, ...headers });

		const asset = assets[path];
		if (asset && req.method === "GET") return send(200, asset[0], asset[1], { "cache-control": "no-cache" });

		if (path === "/signin" && req.method === "GET") {
			const { url: to, pending } = await cfg.entra.begin();
			const id = randomBytes(24).toString("base64url");
			sweep(signins);
			while (signins.size >= PENDING_MAX) signins.delete(signins.keys().next().value as string);
			signins.set(id, { ...pending, expires: clock() + SIGNIN_MS });
			return redirect(to, { "set-cookie": cookie("office_signin", id, SIGNIN_MS) });
		}
		if (path === "/auth/callback" && req.method === "GET") {
			const id = cookies(req).get("office_signin") ?? "";
			const pending = signins.get(id);
			signins.delete(id);
			const fresh = pending && pending.expires > clock() ? pending : undefined;
			const r = await cfg.entra.finish(fresh, url.searchParams, clock());
			if (!r.ok) return send(401, "text/html; charset=utf-8", signinPage(r.errors.join(", ")), { "set-cookie": cookie("office_signin", "x", 0) });
			sweep(sessions);
			const sid = randomBytes(32).toString("base64url");
			const signedIn = now();
			sessions.set(sid, { public: { id: randomBytes(16).toString("base64url"), oid: r.value.oid, signed_in_at: signedIn }, owner: r.value, csrf: randomBytes(24).toString("base64url"), expires: Date.parse(signedIn) + SESSION_MS, notice: null });
			return redirect("/", { "set-cookie": [cookie("office_session", sid, SESSION_MS), cookie("office_signin", "x", 0)] });
		}

		const sid = cookies(req).get("office_session") ?? "";
		const session = sessions.get(sid);
		if (!session || session.expires <= clock()) {
			sessions.delete(sid);
			if (req.method === "GET") return path === "/" ? send(200, "text/html; charset=utf-8", signinPage(null)) : redirect("/");
			return send(401, "text/plain", "sign in first");
		}

		// A command's outcome shows once, on the page it returns to. Nothing in the URL becomes a banner.
		const show = async (title: string, body: Html, status = 200) => {
			const notice = session.notice;
			session.notice = null;
			return send(status, "text/html; charset=utf-8", layout({ title, path, owner: session.owner.name, csrf: session.csrf, notice, stops: (await cfg.reads.stops()).length }, body));
		};
		const back = (to: string, r: { ok: true } | { ok: false; reason: string }, done: string) => {
			session.notice = r.ok ? { kind: "done", text: done } : { kind: "refused", text: refusedText(r.reason) };
			return redirect(to);
		};
		// The record in force and control's own start check of it, for the decisions page.
		const decisions = async (errors: string[] | null, draft: string | null) => {
			const [d, check] = await Promise.all([cfg.reads.decisions(), cfg.control.startCheck(now().slice(0, 10) as IsoDay)]);
			return decisionsPage(d, check, session.csrf, errors, draft);
		};
		// Read only by the pages that ask a passkey to sign.
		const signer = async () => ({ rpId: cfg.rpId, credentials: await cfg.control.passkeys() });

		if (req.method === "GET") {
			const at = now();
			switch (path) {
				case "/":
					return show("Cash", cashPage(await cfg.reads.cash(at), await cfg.reads.stops(), await cfg.reads.holds(), STOPPABLE, session.csrf));
				case "/approvals": {
					const t0 = performance.now();
					const [rows, accounts, deciders] = await Promise.all([cfg.reads.inbox(), cfg.accounts?.list() ?? [], cfg.reads.deciders()]);
					return show("Approvals", h`${waitingRoles(deciders)}${waitingAccounts(accounts)}${inboxPage(rows, session.csrf, Math.round(performance.now() - t0))}`);
				}
				case "/batch": {
					const changes = cfg.capital ? await cfg.capital.changes() : null;
					const limits = changes && limitsPanel(effectiveLimits(cfg.operating.ventures.owner_capital, changes), changes, session.csrf);
					const company = cfg.objectives && companyPanel(await cfg.reads.company(at, cfg.operating.accountability), session.csrf);
					return show("Weekly batch", h`${company ?? ""}${batchPage(await cfg.reads.batch(at), session.csrf, limits)}`);
				}
				case "/loop":
					return show("Operating loop", loopPage(await cfg.reads.loop()));
				case "/task-types":
					// The ladder thresholds of the operating policy, from config: the policy in force holds treasury keys only.
					return show("Task types", h`${taskTypesPage(await cfg.reads.taskTypes(), ladderOf(cfg.operating))}${assignedPage(await cfg.reads.assigned(), session.csrf, cfg.tz)}`);
				case "/standing":
					return show("Standing authorizations", standingPage(await cfg.reads.standing(at), await cfg.reads.businesses(), COVERABLE, session.csrf));
				case "/policy": {
					const [p, { state, policy }, kept, businesses] = await Promise.all([cfg.reads.policy(), cfg.reads.state(at), cfg.reads.kept(), cfg.reads.businesses()]);
					return show("Policy", policyPage(p.document, p.version, session.csrf, null, null, { rows: unapproved(state, policy, at), kept, businesses }));
				}
				case "/decisions":
					return show("Owner decisions", await decisions(null, null));
				case "/permissions":
					return show("Permissions", permissionsPage(await cfg.reads.deciders(), session.csrf));
				case "/passkey":
					return show("Passkey", passkeyPage(await signer(), session.owner.name, cfg.entity, session.csrf, at));
				case "/staffing":
					return show("Staffing", staffingPage(await cfg.reads.staffing(at), staffingPolicy));
				case "/ventures":
					return show("Ventures", portfolioPage(await cfg.reads.ventures(at, cfg.operating.accountability)));
				case "/audit":
					return show("Audit", auditPage(await cfg.reads.audit(), session.csrf));
				case "/results":
					return show("Results to accept", resultsPage(cfg.results ? await cfg.results.waiting(session.public) : null, session.csrf));
				case "/accounts":
					return show("Accounts", h`${accountsPage((await cfg.accounts?.list()) ?? null, session.csrf)}${cfg.connectors ? connectorsPanel(await cfg.reads.connectors(at), session.csrf) : null}${cfg.vendors ? vendorsPage(await cfg.vendors.list(at), session.csrf) : null}`);
				case "/statement":
					return show("Statement", statementPage(await cfg.reads.feed(at), cfg.uploadBanks ?? [], session.csrf, null));
				case "/office": {
					const desk = url.searchParams.get("desk");
					await cfg.reads.office.refresh();
					const { office, rendered } = cfg.reads.office.office(desk, at);
					return show("Office", officePage(office, rendered, desk, at));
				}
				case "/office/live": {
					// The regions whose markup differs from the hashes the page sent, each as little as the page lacks
					// (delta()), and the handoffs whose events committed after the page's cursor: the only ones it animates.
					// An idle poll gets the cursor alone.
					const since = parseCursor(url.searchParams.get("since"));
					if (!since) return send(400, "text/plain", "since must be a cursor such as g0.a0");
					await cfg.reads.office.refresh();
					const { office: o, rendered } = cfg.reads.office.office(url.searchParams.get("desk"), at);
					const regions = Object.fromEntries(REGIONS.filter((k) => url.searchParams.get(k) !== rendered[k].hash).map((k) => [k, delta(cfg.reads.office.known(url.searchParams.get(k)), rendered[k])]));
					return send(200, "application/json", JSON.stringify({ cursor: formatCursor(o.cursor), regions, handoffs: after(o.handoffs, since).map(liveHandoff) }));
				}
			}
			// The read-only API's metrics for a venture: the registry's read the board shows (G-44).
			const api = /^\/api\/ventures\/(biz_[0-9A-HJKMNP-TV-Z]{26})\/metrics$/.exec(path)?.[1];
			const metrics = api ? await cfg.reads.metrics(api, at) : null;
			if (metrics) return send(200, "application/json", JSON.stringify({ business: api, at, metrics }));
			// A venture's board, only for a business of the signed-in entity.
			const venture = /^\/ventures\/(biz_[0-9A-HJKMNP-TV-Z]{26})$/.exec(path)?.[1];
			const board = venture ? await cfg.reads.board(venture, at, cfg.operating.accountability, cfg.tz) : null;
			if (board) return show(board.name, boardPage(board, url.searchParams.get("view") === "table" ? "table" : "board"));
			return send(404, "text/plain", "not found");
		}

		if (req.method !== "POST") return send(405, "text/plain", "method not allowed");
		// The Statement page posts its one file as multipart/form-data. A file over the limit gets the page that says so.
		if (path === "/statement" && cfg.statement) {
			const m = await multipart(req);
			const page = async (r: Parameters<typeof statementPage>[3], status: number) => show("Statement", statementPage(await cfg.reads.feed(now()), cfg.uploadBanks ?? [], session.csrf, r), status);
			if (m === "too_large") return page({ ok: false, reason: "too_large", errors: [{ row: null, reason: `the upload is larger than ${STATEMENT_MAX_BYTES / 1024} KB. Export a shorter date range and upload each part` }] }, 413);
			if (!m || !same(m.get("csrf") ?? "", session.csrf)) return send(403, "text/plain", "stale form; reload the page");
			const r = await cfg.statement.import(session.public, { bank: m.get("bank") ?? "", csv: m.get("file") ?? "" });
			return page(r, r.ok ? 200 : r.reason === "too_large" ? 413 : 422);
		}
		const f = await form(req);
		if (!same(f.get("csrf") ?? "", session.csrf)) return send(403, "text/plain", "stale form; reload the page");
		const at = now();
		const by = session.public;
		switch (path) {
			case "/audit/transcript": {
				// The text goes only into this response, never a URL or a later page, and only after control recorded the read.
				if (!cfg.transcripts) return send(404, "text/plain", "not found");
				const run = f.get("run") ?? "";
				const r = await cfg.transcripts.read(by, run, f.get("reason") ?? "");
				return r.ok ? show("Transcript", transcriptPage(run, r.text)) : back("/audit", r, "");
			}
			case "/results/show": {
				// The values go only into this response, never a URL, a log or a later page, and only after control recorded
				// the read as result.viewed with the owner's session.
				if (!cfg.results || !cfg.withheld) return send(404, "text/plain", "not found");
				const task = f.get("task") ?? "";
				const run = f.get("run") ?? "";
				const r = await cfg.withheld.read(by, task, run);
				if (!r.ok) {
					session.notice = { kind: "refused", text: REFUSED[r.reason] ?? refusedText(r.reason) };
					return redirect("/results");
				}
				session.notice = { kind: "done", text: `Shown once, and recorded as result.viewed with your session: ${r.fields.map((x) => x.path.replaceAll("_", " ")).join("; ")}. The Results page withholds them again.` };
				return show("Results to accept", resultsPage(withShown(await cfg.results.waiting(by), task, run, r.fields), session.csrf));
			}
			case "/results/judge": {
				// The owner decides exactly the result the page showed: the row must still wait, on the run it names, in this
				// entity. control's acceptByPerson then records it with the owner's session.
				if (!cfg.results) return send(404, "text/plain", "not found");
				const refused = (reason: string) => {
					session.notice = { kind: "refused", text: REFUSED[reason] ?? refusedText(reason) };
					return redirect("/results");
				};
				const accepted = f.get("outcome") === "accepted";
				const reason = accepted ? null : (f.get("reason") ?? "").trim();
				if (reason !== null && (reason.length < 1 || reason.length > REASON_MAX)) return refused("reason_required");
				const row = (await cfg.results.waiting(by)).find((x) => x.task === f.get("task") && x.run === f.get("run"));
				if (!row) return refused("not_waiting");
				const r = await cfg.results.accept({ task: row.task, run: row.run, by: cfg.owner, accepted, reason, session: by });
				if (!r.ok) return refused(r.reason);
				return back("/results", r, `${accepted ? "Accepted" : "Rejected"} the ${row.taskType} result for ${row.businessName ?? "the entity"}.${accepted ? "" : " Its task stays open for a redo."}`);
			}
			case "/signout":
				sessions.delete(sid);
				return redirect("/", { "set-cookie": cookie("office_session", "x", 0) });
			case "/approvals/decide": {
				const request = f.get("request") as ActionRequestId;
				const outcome = f.get("outcome");
				// An approval lasts as long as the request itself.
				const row = (await cfg.reads.inbox()).find((x) => x.request === request);
				if (!row) return back("/approvals", { ok: false, reason: "wrong_state" }, "");
				const r = await cfg.control.decide({ request, approver: cfg.owner, at, session: by, outcome: outcome === "approved" ? { outcome: "approved", expires_at: row.expiresAt } : { outcome: "rejected", reason: "rejected by the owner" } });
				return back("/approvals", r, `${outcome === "approved" ? "Approved" : "Rejected"} ${row.kind} for ${row.businessName ?? "the entity"}.`);
			}
			case "/batch/clear": {
				// The browser's count of the owner's active seconds on the item, never more than the session has lasted.
				const seconds = Number(f.get("active_seconds") ?? 0);
				const counted = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0;
				const minutes = Math.min(minutesOf(counted), minutesOf(Math.floor((Date.parse(at) - Date.parse(by.signed_in_at)) / 1000)));
				// The postal address the owner typed when clearing the virtual mailbox's exception; a blank field records none.
				const postal = (f.get("postal_address") ?? "").trim();
				// The owner's answer to a question no role could answer. A blank one is refused as control refuses it.
				const answer = f.get("answer")?.trim();
				// The card's monthly limit, on the exception that asks for it (G-17). An amount that is no dollar figure is refused.
				const limit = f.has("card_limit") ? dollars(f.get("card_limit")) : undefined;
				// The human decision on a referred compliance case. An unticked box is a no, and control says what is missing.
				const on = (name: string) => f.get(name) === "on";
				const listed = (name: string, by: string) => (f.get(name) ?? "").split(by).map((s) => s.trim()).filter(Boolean);
				const case_decision = f.has("case_outcome")
					? {
							outcome: f.get("case_outcome") as Outcome,
							conditions: listed("conditions", "\n"),
							review_on: f.get("review_on") ?? "",
							name: (f.get("decided_by") ?? "").trim(),
							decided_on: f.get("decided_on") ?? "",
							...(f.has("data_classes") ? { terms: { data_classes: listed("data_classes", ","), automated_access: on("automated_access"), agent_use: on("agent_use"), commercial_use: on("commercial_use") } } : {}),
						}
					: undefined;
				// The answer to the CEO's proposal of more owner cash (L149). control refuses a decline with no reason.
				const owner_capital = f.has("capital_outcome") ? { outcome: f.get("capital_outcome") as OwnerCapitalAnswer["outcome"], reason: (f.get("capital_reason") ?? "").trim() } : undefined;
				// Whether the owner carried out an approved request (L163). control refuses one not done with no reason.
				const by_hand = f.has("hand_outcome") ? { outcome: f.get("hand_outcome") as HandAnswer["outcome"], reason: (f.get("hand_reason") ?? "").trim() } : undefined;
				// The answer on a market test (L164). control refuses a decline with no reason.
				const market_test = f.has("test_outcome") ? { outcome: f.get("test_outcome") as TestAnswer["outcome"], reason: (f.get("test_reason") ?? "").trim() } : undefined;
				const r = await cfg.control.clearException({ exception: f.get("exception") as OwnerExceptionId, owner: cfg.owner, minutes, at, session: by, ...(by_hand ? { by_hand } : {}), ...(market_test ? { market_test } : {}), ...(postal ? { postal_address: postal } : {}), ...(answer === undefined ? {} : { answer }), ...(limit === undefined ? {} : { card_limit_cents: limit }), ...(case_decision ? { case_decision } : {}), ...(owner_capital ? { owner_capital } : {}) });
				if (!r.ok && r.reason === "vault_missing") {
					session.notice = { kind: "refused", text: `Not done: Key Vault holds no secret tagged for this environment under ${(r.missing ?? []).join(" or ")}.` };
					return redirect("/batch");
				}
				return back("/batch", r, `Done. ${minutes} owner ${minutes === 1 ? "minute" : "minutes"} recorded${postal ? ", with the postal address" : answer ? ", with your answer" : case_decision ? ", with the decision on the case" : owner_capital ? (owner_capital.outcome === "approved" ? ", and the venture's tranche is raised" : ", and the CEO reads why you declined") : market_test ? (market_test.outcome === "approved" ? ", and the Research lead may pitch the idea" : ", and the Research lead reads why you declined") : by_hand ? (by_hand.outcome === "done" ? ", and the request is recorded as done" : ", and the role that asked reads why") : limit === undefined ? "" : `, with the card's ${money(limit)} limit`}.`);
			}
			case "/batch/objective": {
				if (!cfg.objectives) break;
				const outcome = f.get("outcome") ?? "";
				const r = await cfg.objectives.decide({ objective: f.get("objective") ?? "", outcome, reason: (f.get("reason") ?? "").trim(), at, session: by });
				session.notice = r.ok ? { kind: "done", text: outcome === "approved" ? "Approved. The CEO now gives each department its staff, and each department sets its own objective under this one." : "Dropped. The CEO reads your reason and proposes another." } : { kind: "refused", text: `Not recorded: ${r.message}.` };
				return redirect("/batch");
			}
			case "/statement/deposit": {
				if (!cfg.financing) break;
				const amount = dollars(f.get("amount"));
				const r = await cfg.financing.record({ form: f.get("form") as "equity" | "loan", amount_cents: amount, reference: f.get("reference") ?? "", on: f.get("on") ?? "", owner: cfg.owner, at, session: by });
				session.notice = r.ok ? { kind: "done", text: `Recorded: your ${money(amount)} deposit. The feed posts it to owner financing when its line arrives.` } : { kind: "refused", text: DEPOSIT_REFUSED[r.reason] };
				return redirect("/statement");
			}
			case "/accounts/confirm": {
				if (!cfg.accounts) break;
				const outcome = f.get("outcome");
				if (outcome !== "recoverable" && outcome !== "lost") return send(400, "text/plain", "outcome must be recoverable or lost");
				const [provider, business] = [String(f.get("provider") ?? ""), f.get("business") || null];
				const r = await cfg.accounts.confirm({ provider, business, recoverable: outcome === "recoverable", renews_on: f.get("renews_on") || null, owner: cfg.owner, at, session: by });
				return back("/accounts", r, recorded(provider, business !== null, outcome === "recoverable"));
			}
			case "/accounts/revoke": {
				if (!cfg.connectors) break;
				const reason = (f.get("reason") ?? "").trim();
				if (!reason) return send(400, "text/plain", "a reason is required");
				const r = await cfg.connectors.revoke({ connector: f.get("connector") ?? "", reason, at, session: by });
				session.notice = r.ok ? { kind: "done", text: "Revoked. Nothing goes through it from now on. If you put its key in the vault, the weekly batch now asks you to take the key away at the provider." } : { kind: "refused", text: refusedText(r.reason) };
				return redirect("/accounts#connectors");
			}
			case "/task-types/close": {
				if (!cfg.improvements) break;
				const merged = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(f.get("merged_at") ?? "");
				const merged_at = merged ? new Date(zoned(merged[1] as string, merged[2] as string, cfg.tz)).toISOString() : "";
				const r = await cfg.improvements.close({ item: f.get("item") ?? "", pull_request: (f.get("pull_request") ?? "").trim(), merged_at, at, session: by });
				session.notice = r.ok ? { kind: "done", text: `Closed. Its metric read ${r.value.before.value} before the assignment and ${r.value.after.value} since the merge.` } : { kind: "refused", text: `Not closed: ${r.message}.` };
				return redirect("/task-types#improvements");
			}
			case "/accounts/vendor": {
				if (!cfg.vendors) break;
				const text = (k: string) => (f.get(k) ?? "").trim();
				const r = await cfg.vendors.record({ vendor: text("vendor").toLowerCase() as VendorKey, merchant: text("merchant"), checkout_domain: text("checkout_domain").toLowerCase(), payment_ref: text("payment_ref"), at, session: by });
				session.notice = r.ok ? { kind: "done", text: `Recorded: your ${text("merchant")} account. Enter a price below before anyone can buy from it.` } : { kind: "refused", text: VENDOR_REFUSED[r.reason] ?? refusedText(r.reason) };
				return redirect("/accounts#vendors");
			}
			case "/accounts/price": {
				if (!cfg.vendors) break;
				const [vendor, once, cents] = [f.get("vendor") ?? "", f.get("period") === "once", dollars(f.get("amount"))];
				const months = Number(f.get("min_term_months") || 0);
				const r = await cfg.vendors.price({ vendor: vendor as VendorKey, quoted_at: at, period: once ? "once" : "month", unit_cents: cents, min_term_months: once ? 0 : months, source: (f.get("source") ?? "").trim(), session: by });
				session.notice = r.ok ? { kind: "done", text: `Recorded: ${vendor} charges ${price({ unit_cents: cents, period: once ? "once" : "month", min_term_months: once ? 0 : months })}. A purchase at any other price is refused.` } : { kind: "refused", text: VENDOR_REFUSED[r.reason] ?? refusedText(r.reason) };
				return redirect("/accounts#vendors");
			}
			case "/stop": {
				const business = (f.get("business") ?? "") as never;
				const scope = f.get("scope");
				const s: StopScope | null =
					scope === "portfolio"
						? { scope: "portfolio" }
						: scope === "entity"
							? { scope: "entity", entity: cfg.entity }
							: scope === "business"
								? { scope: "business", business, except: [] }
								: scope === "action_class"
									? { scope: "action_class", business, kind: (f.get("kind") ?? "") as ActionKind }
									: null;
				if (!s) return send(400, "text/plain", "unknown scope");
				const r = await cfg.control.stop({ scope: s, owner: cfg.owner, at, session: by });
				const yours = s.scope === "entity" || s.scope === "portfolio" ? " The steps only you can do are on the Weekly batch." : "";
				return back("/", r, `Stopped. No new capability in that scope will be issued.${yours}`);
			}
			case "/resume": {
				const r = await cfg.control.releaseHold({ hold: f.get("hold") as HoldId, by: cfg.owner, at, session: by });
				return back("/", r, "Resumed.");
			}
			case "/holds/release": {
				const r = await cfg.control.releaseHold({ hold: f.get("hold") as HoldId, by: cfg.owner, at, session: by });
				return back("/", r, "Released. What it held is decided again.");
			}
			// The hold a broken chain placed, which only the owner releases (G-69).
			case "/audit/release": {
				const r = await cfg.control.releaseHold({ hold: f.get("hold") as HoldId, by: cfg.owner, at, session: by });
				return back("/audit", r, "Released. New commitments are decided again.");
			}
			case "/policy/preview": {
				const p = await cfg.reads.policy();
				const draft = f.get("document") ?? "";
				const doc = json(draft);
				if (doc === NOT_JSON) return show("Policy", policyPage(p.document, p.version, session.csrf, ["the document is not JSON"], draft), 422);
				const { state, policy } = await cfg.reads.state(at);
				const preview = previewPolicy(state, policy, doc, at);
				if (!preview.ok) return show("Policy", policyPage(p.document, p.version, session.csrf, preview.errors, draft), 422);
				const body = canonical({ editor: "owner", effective_at: at, policy: doc });
				return show("Policy preview", previewPage(preview.value, await cfg.reads.businesses(), await cfg.reads.kept(), session.csrf, body, await signer()));
			}
			case "/reservations/release": {
				const r = await cfg.control.releaseReservation({ reservation: f.get("reservation") as ReservationId, owner: cfg.owner, at, session: by });
				return back("/policy", r, "Released. Its money is free again.");
			}
			case "/policy/publish": {
				const r = await cfg.control.publishPolicy(signed(f), by);
				return back("/policy", r, "Published. The new policy version is in force.");
			}
			case "/decisions/preview": {
				const draft = f.get("document") ?? "";
				const doc = json(draft);
				if (doc === NOT_JSON) return show("Owner decisions", await decisions(["the document is not JSON"], draft), 422);
				const d = parseOwnerDecisions(doc);
				if (!d.ok) return show("Owner decisions", await decisions(d.errors, draft), 422);
				const body = canonical({ decisions: d.value, editor: "owner", effective_at: at });
				return show("Sign the owner decisions", signPanel("/decisions/sign", body, session.csrf, "the owner decision record", await signer()));
			}
			case "/decisions/sign": {
				const r = await cfg.control.signOwnerDecisions(signed(f), by);
				return back("/decisions", r, r.ok ? `Signed. The owner decision record is version ${r.value}.` : "");
			}
			case "/permissions/preview": {
				// One role's permissions, or every role's that never had the owner's signature. One document carries them all.
				const [what, role] = [f.get("act"), f.get("role") ?? ""];
				if (what !== "grant" && !(what === "withdraw" && role)) return send(400, "text/plain", "act must be grant, or withdraw with a role");
				const revoked = what === "withdraw";
				const acts = (await cfg.reads.deciders())
					.filter((d) => !role || d.role === role)
					.map((of) => ({ of, kinds: revoked ? of.held : role ? [...of.waiting, ...of.withdrawn] : of.waiting }))
					.filter((a) => a.kinds.length);
				if (!acts.length) return back("/permissions", { ok: false, reason: "nothing_waits_on_your_signature_there" }, "");
				const body = canonical({ delegations: acts.flatMap((a) => nextOf(cfg.entity, a.of, a.kinds, revoked)), entity: cfg.entity });
				return show(revoked ? "Take permissions back" : "Sign permissions", signPanel("/permissions/sign", body, session.csrf, "the permissions", await signer(), says(acts, revoked)));
			}
			case "/permissions/sign": {
				const r = await cfg.control.delegate(signed(f), by);
				return back("/permissions", r, "Signed. The table below shows what each role may decide now.");
			}
			case "/passkey/enroll": {
				// The operator's signed record for the first passkey, or the body an enrolled passkey signed.
				const r = await cfg.control.enrollPasskey(f.get("document")?.trim() || signed(f), by);
				return back("/passkey", r, "Enrolled. The passkey signs from now on.");
			}
			case "/passkey/remove": {
				// The removal the operator signed with the owner key, or the body an enrolled passkey signed.
				const r = await cfg.control.removePasskey(f.get("document")?.trim() || signed(f), by);
				return back("/passkey", r, "Removed. That passkey verifies nothing from now on.");
			}
			case "/standing/draft": {
				const days = Number(f.get("days"));
				if (!Number.isInteger(days) || days < 1 || days > 36_500) return back("/standing", { ok: false, reason: "lasts_must_be_a_whole_number_of_days" }, "");
				const unit = dollars(f.get("plan_unit"));
				const term = f.get("plan_term");
				const body = {
					entity: cfg.entity,
					owner: cfg.owner,
					kind: f.get("kind"),
					business: f.get("business"),
					counterparty: f.get("counterparty")?.trim(),
					caps: { per_action_cents: dollars(f.get("per_action")), period_cents: dollars(f.get("period")), period_days: Number(f.get("period_days")) },
					conditions: Number.isNaN(unit) ? [] : [{ condition: "plan", period: "month", unit_cents: unit, min_term_months: Number(term || 0) }],
					signed_at: at,
					expires_at: new Date(Date.parse(at) + days * 86_400_000).toISOString(),
				};
				const p = parseStanding(JSON.parse(JSON.stringify(body)));
				if (!p.ok) return back("/standing", { ok: false, reason: `${p.reason}: ${p.errors.join("; ")}` }, "");
				return show("Sign a standing authorization", signPanel("/standing/sign", canonical(p.value as never), session.csrf, "the standing authorization", await signer()));
			}
			case "/batch/limits/draft": {
				// The owner's change of a G-18 limit: dollars for the downside, a percent for the concentration, and an empty
				// value to clear the owner's override. Both carry two decimals, so `dollars` reads cents and basis points
				// alike. The passkey signs exactly the document shown.
				const field = f.get("field");
				const raw = (f.get("value") ?? "").trim();
				const reason = (f.get("reason") ?? "").trim();
				const refused = (input: string) => back("/batch", { ok: false, reason: `invalid_limit: ${input}` }, "");
				if (!cfg.capital || !isLimitField(field)) return refused("choose the downside or the concentration limit");
				const value = raw === "" ? null : dollars(raw);
				if (value !== null && !validLimit(field, value))
					return refused(field === "downside_limit_cents" ? "the new value is dollars and cents, 0 or more, or empty to clear yours" : "the new value is a percent from 0 to 100, to two decimals, or empty to clear yours");
				if (!validReason(reason)) return refused(`the reason is required, in at most ${LIMIT_REASON_MAX} characters`);
				const body = canonical({ entity: cfg.entity, field, owner: cfg.owner, reason, signed_at: at, value });
				return show("Sign a limit change", signPanel("/batch/limits/sign", body, session.csrf, "the limit change", await signer(), limitSentence(field, value)));
			}
			case "/batch/limits/sign": {
				if (!cfg.capital) return send(404, "text/plain", "not found");
				const r = await cfg.capital.setByOwner(signed(f), by);
				return back("/batch", r, "Signed. The limit in force below includes your change.");
			}
			case "/standing/sign": {
				const r = await cfg.control.signStanding(signed(f), by);
				return back("/standing", r, "Signed. Covered requests are approved under it until it lapses.");
			}
		}
		return send(404, "text/plain", "not found");
	}

	// The document control verifies: the body the page showed plus the passkey's assertion over its digest.
	function signed(f: URLSearchParams): string {
		try {
			return canonical({ ...JSON.parse(f.get("body") ?? ""), signature: f.get("signature") ?? "" });
		} catch {
			return "";
		}
	}

	return createServer((req, res) => {
		handle(req, res).catch((e) => {
			console.error("console:", e);
			if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
			res.end("the console hit an error; nothing was changed by this page");
		});
	});
}
