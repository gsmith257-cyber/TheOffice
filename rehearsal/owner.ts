// The owner at the console (L82 D7, L88): the night's owner signs in as a browser does, through the console's Entra
// sign-in, and accepts a result with the Results page's own form, POST /results/judge with the session's CSRF token.
// The console's own process serves both (rehearsal/mains/console.ts), and control's acceptByPerson records the
// acceptance with that session on task.judged. `url` is where the console listens now, read at each sign-in, since the
// restore drill restarts the console on a new port. Entra sends the browser back to https://<host>/auth/callback, its
// CONSOLE_HOST, which the night takes to `url`, as the console's ingress does in production.
export type Owner = { accept(task: string, run?: string): Promise<{ task: string; run: string; notice: string }> };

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
	return {
		async accept(task, run) {
			const call = await signIn();
			const page = await (await call("/results")).text();
			const csrf = CSRF.exec(page)?.[1];
			const row = [...page.matchAll(ROW)].find((m) => m[1] === task && (run === undefined || m[2] === run));
			if (!csrf || !row) throw new Error(`the console's Results page lists no result of ${task}${run ? ` on run ${run}` : ""} to accept`);
			const posted = await call("/results/judge", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, task, run: row[2]!, outcome: "accepted" }).toString() });
			if (posted.status !== 303) throw new Error(`the console's POST /results/judge answered ${posted.status}: ${(await posted.text()).slice(0, 200)}`);
			const notice = NOTICE.exec(await (await call(posted.headers.get("location") ?? "/results")).text());
			if (notice?.[1] !== "done") throw new Error(`the console refused the acceptance of ${task}: ${notice?.[2] ?? "it showed no notice"}`);
			return { task, run: row[2]!, notice: notice[2]! };
		},
	};
}
