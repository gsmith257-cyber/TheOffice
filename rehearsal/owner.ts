// The owner at the console (L82 D7, L88): the night's owner signs in as a browser does, through the console's Entra
// sign-in, and posts the pages' own forms with the session's CSRF token: a result accepted on the Results page, an owner
// exception cleared on the Weekly batch, a login confirmed and a vendor and its price recorded on the Accounts page, a
// request decided on the Approvals page, the entity stopped and resumed on the Cash page and an audit hold released on the
// Audit page. The console's own process serves them (rehearsal/mains/console.ts), and control records each act with that
// session. `url` is where the console listens now, read at each sign-in, since the restore drill restarts the console on
// a new port. Entra sends the browser back to https://<host>/auth/callback, its CONSOLE_HOST, which the night takes to
// `url`, as the console's ingress does in production.
export type Owner = {
	accept(task: string, run?: string): Promise<{ task: string; run: string; notice: string }>;
	// Each answers the notice the page then shows.
	clear(exception: string, fields?: Record<string, string>): Promise<string>;
	confirm(provider: string, business?: string): Promise<string>;
	// A vendor account the owner made, with the price it charges once.
	vendor(v: { vendor: string; merchant: string; checkout_domain: string; payment_ref: string }, once: { amount: string; source: string }): Promise<string>;
	decide(request: string, outcome: "approved" | "rejected"): Promise<string>;
	stop(): Promise<string>;
	resume(hold: string): Promise<string>;
	release(hold: string): Promise<string>;
};

const CSRF = /name="csrf" value="([^"]+)"/;
const ROW = /name="task" value="([^"]+)"><input type="hidden" name="run" value="([^"]+)"/g;
const NOTICE = /<p class="banner (done|refused)" role="status">([^<]*)<\/p>/;

export function consoleOwner(o: { url: () => string; host: string; get?: typeof fetch }): Owner {
	const get = o.get ?? fetch;
	// One browser's cookie jar for the console's origin. Entra's own origin gets none of them.
	async function signIn() {
		const jar = new Map<string, string>();
		const call = async (path: string, init: RequestInit = {}) => {
			const res = await get(new URL(path, o.url()), { ...init, redirect: "manual", headers: { ...(init.headers as Record<string, string> | undefined), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
			for (const c of res.headers.getSetCookie()) {
				const [pair = ""] = c.split(";");
				const i = pair.indexOf("=");
				if (/max-age=0\b/i.test(c)) jar.delete(pair.slice(0, i));
				else jar.set(pair.slice(0, i), pair.slice(i + 1));
			}
			return res;
		};
		const to = (res: Response, what: string) => {
			const l = res.headers.get("location");
			if (res.status < 300 || res.status > 399 || !l) throw new Error(`${what} answered ${res.status}, not a redirect`);
			return l;
		};
		const authorize = to(await call("/signin"), "the console's /signin");
		const back = new URL(to(await get(authorize, { redirect: "manual" }), "Entra's authorize"));
		if (back.protocol !== "https:" || back.host !== o.host || back.pathname !== "/auth/callback") throw new Error(`Entra sent the browser to ${back.origin}${back.pathname}, not https://${o.host}/auth/callback`);
		const home = await call(`${back.pathname}${back.search}`);
		if (home.status !== 303 || !jar.has("office_session")) throw new Error(`the console's sign-in callback answered ${home.status} with no session: ${(await home.text()).slice(0, 200)}`);
		return call;
	}
	// One form of a page, posted as the page holds it: `fields` reads the form's fields off the page, or null when
	// the page does not offer it. A new sign-in each time, so a console restart loses nothing.
	async function press(at: string, action: string, what: string, fields: (page: string) => Record<string, string> | null): Promise<string> {
		const call = await signIn();
		const page = await (await call(at)).text();
		const csrf = CSRF.exec(page)?.[1];
		const body = fields(page);
		if (!csrf || !body) throw new Error(`the console's page ${at} lists no ${what}`);
		const posted = await call(action, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...body }).toString() });
		if (posted.status !== 303) throw new Error(`the console's POST ${action} answered ${posted.status}: ${(await posted.text()).slice(0, 200)}`);
		const notice = NOTICE.exec(await (await call(posted.headers.get("location") ?? at)).text());
		if (notice?.[1] !== "done") throw new Error(`the console refused the ${what}: ${notice?.[2] ?? "it showed no notice"}`);
		return notice[2]!;
	}
	const holds = (page: string, name: string, value: string) => page.includes(`name="${name}" value="${value}"`);
	return {
		async accept(task, run) {
			let judged = "";
			const notice = await press("/results", "/results/judge", `result of ${task}${run ? ` on run ${run}` : ""} to accept`, (page) => {
				const row = [...page.matchAll(ROW)].find((m) => m[1] === task && (run === undefined || m[2] === run));
				if (!row) return null;
				judged = row[2]!;
				return { task, run: judged, outcome: "accepted" };
			});
			return { task, run: judged, notice };
		},
		// The browser counts the seconds the owner spends on the item, and the console never records more than the session
		// has lasted, so a clear just after a sign-in records the least.
		clear: (exception, fields = {}) => press("/batch", "/batch/clear", `owner exception ${exception} to clear`, (page) => (holds(page, "exception", exception) ? { exception, active_seconds: "60", ...fields } : null)),
		confirm: (provider, business = "") => press("/accounts", "/accounts/confirm", `${provider} login to confirm`, (page) => (holds(page, "provider", provider) ? { provider, business, renews_on: "", outcome: "recoverable" } : null)),
		async vendor(v, once) {
			await press("/accounts", "/accounts/vendor", `form to add ${v.vendor}`, (page) => (page.includes('action="/accounts/vendor"') ? v : null));
			return press("/accounts", "/accounts/price", `price of ${v.vendor} to record`, (page) => (holds(page, "vendor", v.vendor) ? { vendor: v.vendor, period: "once", min_term_months: "0", ...once } : null));
		},
		decide: (request, outcome) => press("/approvals", "/approvals/decide", `request ${request} to decide`, (page) => (holds(page, "request", request) ? { request, outcome } : null)),
		stop: () => press("/", "/stop", "stop of the entity to press", (page) => (holds(page, "scope", "entity") ? { scope: "entity" } : null)),
		resume: (hold) => press("/", "/resume", `stop ${hold} to resume`, (page) => (holds(page, "hold", hold) ? { hold } : null)),
		release: (hold) => press("/audit", "/audit/release", `audit hold ${hold} to release`, (page) => (holds(page, "hold", hold) ? { hold } : null)),
	};
}
