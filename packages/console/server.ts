// The console process (build plan PR-09): the owner's web interface. It reads as office_console and writes nothing
// itself. Each owner command goes to `control` through the Control port, which records the change and its event in
// one transaction (G-70). Business rules stay in core and control; this file parses the owner's form, calls one
// command and renders what it returns.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Authority } from "../control/authority/authority.ts";
import { ACTION_KINDS, type ActionKind } from "../core/authority/kinds.ts";
import { canonical } from "../core/authority/digest.ts";
import { isCoverable, parseStanding } from "../core/authority/standing.ts";
import type { ActionRequestId, HoldId, LegalEntityId, OwnerExceptionId, RoleId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import type { Entra, Owner, Pending } from "./entra.ts";
import { batchPage, cashPage, type Html, inboxPage, keyPage, layout, policyPage, previewPage, signinPage, signPanel, standingPage } from "./page.ts";
import { previewPolicy } from "./preview.ts";
import type { Reads } from "./read.ts";

// The owner commands the console sends to control.
export type Control = Pick<Authority, "decide" | "stop" | "releaseHold" | "publishPolicy" | "signStanding" | "clearException">;

export type ConsoleConfig = {
	entity: LegalEntityId;
	// The owner's role, which every command names.
	owner: RoleId;
	reads: Reads;
	control: Control;
	entra: Entra;
	// Secure cookies need HTTPS. Only the local test harness turns them off.
	secureCookies: boolean;
	now?: () => Instant;
};

type Session = { owner: Owner; csrf: string; expires: number; timer: string | null };
const SESSION_MS = 8 * 3_600_000;
const SIGNIN_MS = 10 * 60_000;
const BODY_LIMIT = 256 * 1024;
const STATIC: Record<string, [string, string]> = {
	"/static/console.css": ["text/css; charset=utf-8", "console.css"],
	"/static/console.js": ["text/javascript; charset=utf-8", "console.js"],
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const cookies = (req: IncomingMessage) => new Map((req.headers.cookie ?? "").split(";").map((c) => c.trim().split("=") as [string, string]).filter(([k, v]) => k && v));
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const dollars = (s: string | null) => (s && /^\d+(\.\d{1,2})?$/.test(s.trim()) ? Math.round(Number(s.trim()) * 100) : NaN);

async function form(req: IncomingMessage): Promise<URLSearchParams> {
	let raw = "";
	for await (const chunk of req) {
		raw += chunk;
		if (raw.length > BODY_LIMIT) throw new Error("body too large");
	}
	return new URLSearchParams(raw);
}

export function consoleServer(cfg: ConsoleConfig): Server {
	const now = cfg.now ?? (() => new Date().toISOString() as Instant);
	const sessions = new Map<string, Session>();
	const signins = new Map<string, Pending & { expires: number }>();
	const assets = Object.fromEntries(Object.entries(STATIC).map(([path, [type, file]]) => [path, [type, readFileSync(new URL(`./static/${file}`, import.meta.url))] as const]));
	const cookie = (name: string, value: string, ms: number) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}${cfg.secureCookies ? "; Secure" : ""}`;
	const coverable = Object.keys(ACTION_KINDS).filter((k) => isCoverable(k as ActionKind));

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
			signins.set(id, { ...pending, expires: Date.now() + SIGNIN_MS });
			return redirect(to, { "set-cookie": cookie("office_signin", id, SIGNIN_MS) });
		}
		if (path === "/auth/callback" && req.method === "GET") {
			const id = cookies(req).get("office_signin") ?? "";
			const pending = signins.get(id);
			signins.delete(id);
			const fresh = pending && pending.expires > Date.now() ? pending : undefined;
			const r = await cfg.entra.finish(fresh, url.searchParams, Date.now());
			if (!r.ok) return send(401, "text/html; charset=utf-8", signinPage(r.errors.join(", ")), { "set-cookie": cookie("office_signin", "x", 0) });
			const sid = randomBytes(32).toString("base64url");
			sessions.set(sid, { owner: r.value, csrf: randomBytes(24).toString("base64url"), expires: Date.now() + SESSION_MS, timer: null });
			return redirect("/", { "set-cookie": [cookie("office_session", sid, SESSION_MS), cookie("office_signin", "x", 0)] });
		}

		const sid = cookies(req).get("office_session") ?? "";
		const session = sessions.get(sid);
		if (!session || session.expires < Date.now()) {
			sessions.delete(sid);
			if (req.method === "GET") return path === "/" ? send(200, "text/html; charset=utf-8", signinPage(null)) : redirect("/");
			return send(401, "text/plain", "sign in first");
		}

		const notice = (): { kind: "done" | "refused"; text: string } | null => {
			const done = url.searchParams.get("done");
			const refused = url.searchParams.get("refused");
			return done ? { kind: "done", text: done } : refused ? { kind: "refused", text: `Control refused: ${refused.replaceAll("_", " ")}.` } : null;
		};
		const show = async (title: string, body: Html, status = 200) =>
			send(status, "text/html; charset=utf-8", layout({ title, path, owner: session.owner.name, csrf: session.csrf, notice: notice(), stops: (await cfg.reads.stops()).length }, body));
		const back = (to: string, r: { ok: true } | { ok: false; reason: string }, done: string) => redirect(`${to}?${new URLSearchParams(r.ok ? { done } : { refused: r.reason })}`);

		if (req.method === "GET") {
			const at = now();
			switch (path) {
				case "/":
					return show("Cash", cashPage(await cfg.reads.cash(at), await cfg.reads.stops(), session.csrf));
				case "/approvals": {
					const t0 = performance.now();
					const rows = await cfg.reads.inbox();
					return show("Approvals", inboxPage(rows, session.csrf, Math.round(performance.now() - t0)));
				}
				case "/batch":
					session.timer ??= at;
					return show("Weekly batch", batchPage(await cfg.reads.batch(at), session.csrf, session.timer));
				case "/standing":
					return show("Standing authorizations", standingPage(await cfg.reads.standing(at), await cfg.reads.businesses(), coverable, session.csrf));
				case "/policy": {
					const p = await cfg.reads.policy();
					return show("Policy", policyPage(p.document, p.version, session.csrf, null, null));
				}
				case "/key":
					return show("Signing key", keyPage());
			}
			return send(404, "text/plain", "not found");
		}

		if (req.method !== "POST") return send(405, "text/plain", "method not allowed");
		const f = await form(req);
		if (!same(f.get("csrf") ?? "", session.csrf)) return send(403, "text/plain", "stale form; reload the page");
		const at = now();
		switch (path) {
			case "/signout":
				sessions.delete(sid);
				return redirect("/", { "set-cookie": cookie("office_session", "x", 0) });
			case "/approvals/decide": {
				const request = f.get("request") as ActionRequestId;
				const outcome = f.get("outcome");
				// An approval lasts as long as the request itself.
				const row = (await cfg.reads.inbox()).find((x) => x.request === request);
				if (!row) return back("/approvals", { ok: false, reason: "wrong_state" }, "");
				const r = await cfg.control.decide({ request, approver: cfg.owner, at, outcome: outcome === "approved" ? { outcome: "approved", expires_at: row.expiresAt } : { outcome: "rejected", reason: "rejected by the owner" } });
				return back("/approvals", r, `${outcome === "approved" ? "Approved" : "Rejected"} ${row.kind} for ${row.businessName ?? "the entity"}.`);
			}
			case "/batch/clear": {
				const started = Date.parse(session.timer ?? at);
				const minutes = Math.max(1, Math.ceil((Date.parse(at) - started) / 60_000));
				const r = await cfg.control.clearException({ exception: f.get("exception") as OwnerExceptionId, owner: cfg.owner, minutes, at });
				if (r.ok) session.timer = at;
				return back("/batch", r, `Done. ${minutes} owner ${minutes === 1 ? "minute" : "minutes"} recorded.`);
			}
			case "/stop": {
				const scope = f.get("scope");
				const s =
					scope === "portfolio" ? ({ scope: "portfolio" } as const) : scope === "entity" ? ({ scope: "entity", entity: cfg.entity } as const) : scope === "business" ? ({ scope: "business", business: f.get("business") as never, except: [] } as const) : null;
				if (!s) return send(400, "text/plain", "unknown scope");
				const r = await cfg.control.stop({ scope: s, owner: cfg.owner, at });
				return back("/", r, "Stopped. No new capability in that scope will be issued.");
			}
			case "/resume": {
				const r = await cfg.control.releaseHold({ hold: f.get("hold") as HoldId, by: cfg.owner, at });
				return back("/", r, "Resumed.");
			}
			case "/policy/preview": {
				const p = await cfg.reads.policy();
				const draft = f.get("document") ?? "";
				let doc: unknown;
				try {
					doc = JSON.parse(draft);
				} catch {
					return show("Policy", policyPage(p.document, p.version, session.csrf, ["the document is not JSON"], draft), 422);
				}
				const { state, policy } = await cfg.reads.state(at);
				const preview = previewPolicy(state, policy, doc, at);
				if (!preview.ok) return show("Policy", policyPage(p.document, p.version, session.csrf, preview.errors, draft), 422);
				const body = canonical({ editor: "owner", effective_at: at, policy: doc });
				return show("Policy preview", previewPage(preview.value, session.csrf, body));
			}
			case "/policy/publish": {
				const r = await cfg.control.publishPolicy(signed(f));
				return back("/policy", r, "Published. The new policy version is in force.");
			}
			case "/standing/draft": {
				const days = Number(f.get("days"));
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
				if (!p.ok) return redirect(`/standing?${new URLSearchParams({ refused: `${p.reason}: ${p.errors.join("; ")}` })}`);
				return show("Sign a standing authorization", signPanel("/standing/sign", canonical(p.value as never), session.csrf, "the standing authorization"));
			}
			case "/standing/sign": {
				const r = await cfg.control.signStanding(signed(f));
				return back("/standing", r.ok ? { ok: true } : r, "Signed. Covered requests are approved under it until it lapses.");
			}
		}
		return send(404, "text/plain", "not found");
	}

	// The document control verifies: the body the page showed plus the signature the owner's key made over it.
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
