// The executor's one transport (build plan PR-17): each request goes to the transport of its host, and a host with
// none is refused before anything leaves. requestFor already holds every request to its manifest's endpoints, so a
// refusal here means a live manifest names a host the process was not built for. The main's table routes each
// launch provider's host to its transport (main.ts), and the rehearsal's fakes replace any of them.
import { Disallowed, NoResponse, type Request, type Transport, urlOf } from "./connector.ts";

export function routeByHost(routes: Readonly<Record<string, Transport>>): Transport {
	return {
		send(r: Request): Promise<unknown> {
			const t = Object.hasOwn(routes, r.host) ? routes[r.host] : undefined;
			if (!t) return Promise.reject(new Disallowed(`no transport for ${r.host}`));
			return t.send(r);
		},
	};
}

// A read of a public API that takes no credential, such as GitLab's releases on gitlab.com. An error answer throws
// with its status, and a lost one is NoResponse.
export function publicRead(fetchFn: typeof fetch = fetch, timeoutMs = 30_000): Transport {
	return {
		async send(r: Request): Promise<unknown> {
			if (r.method !== "GET" || r.body) throw new Disallowed(`${r.host} takes only reads`);
			let res: Response;
			let text: string;
			try {
				res = await fetchFn(urlOf(r), { signal: AbortSignal.timeout(timeoutMs) });
				text = await res.text();
			} catch (e) {
				throw new NoResponse(`${r.host}: no answer to GET ${r.path}: ${(e as Error).name}`);
			}
			if (res.status < 200 || res.status > 299) throw Object.assign(new Error(`${r.host}: ${res.status} to GET ${r.path}`), { status: res.status });
			return JSON.parse(text);
		},
	};
}
