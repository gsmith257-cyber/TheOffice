// A pool that an agent's tool call can lend its own connection to. An operation of control opens its own transaction on
// the pool. Inside `within`, that pool hands it the call's connection instead, and the operation's begin, commit and
// rollback become a savepoint, its release and a rollback to it. So what the operation writes commits with the call's
// agent.tool_called row or not at all (G-70, docs/spec/17-audit-and-transcripts.md#what-the-trail-records), and an
// operation that takes the chain heads never waits on the heads its own call holds. Outside `within` it is the pool.
import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";

type Call = { db: pg.PoolClient; saved: number; open: boolean };
export type Joinable = { pool: pg.Pool; within: <T>(db: pg.PoolClient, body: () => Promise<T>) => Promise<T> };
type Query = (q: string | { text: string }, ...rest: unknown[]) => Promise<unknown>;

export function joinable(pool: pg.Pool): Joinable {
	const calls = new AsyncLocalStorage<Call>();
	// A read or a write an operation left running past its call would land in whatever the connection does next.
	const query = (call: Call): Query => (q, ...rest) => {
		if (!call.open) return Promise.reject(new Error("the tool call this work belongs to has ended"));
		return (call.db.query as unknown as Query).call(call.db, q, ...rest);
	};
	const client = (call: Call): pg.PoolClient => {
		const send = query(call);
		const mine: string[] = [];
		const run: Query = async (q, ...rest) => {
			const verb = /^\s*(begin|commit|rollback)\b(?!\s+to\b)/i.exec(typeof q === "string" ? q : q.text)?.[1]?.toLowerCase();
			if (verb === "begin") {
				const name = `joined_${++call.saved}`;
				const r = await send(`savepoint ${name}`);
				mine.push(name);
				return r;
			}
			const name = mine.at(-1);
			if (verb === "commit" && name) {
				const r = await send(`release savepoint ${name}`);
				mine.pop();
				return r;
			}
			// An operation rolls back in its catch, where its begin may have failed: then nothing is open.
			if (verb === "rollback") {
				if (!mine.pop()) return undefined;
				await send(`rollback to savepoint ${name}`);
				return send(`release savepoint ${name}`);
			}
			if (verb === "commit") throw new Error("an operation committed a transaction it did not begin");
			return send(q, ...rest);
		};
		return with_(call.db, { query: run, release: () => undefined });
	};
	const joined = with_(pool, {
		query: (...a: Parameters<Query>) => {
			const call = calls.getStore();
			return call ? query(call)(...a) : (pool.query as unknown as Query).call(pool, ...a);
		},
		connect: () => {
			const call = calls.getStore();
			return call ? Promise.resolve(client(call)) : pool.connect();
		},
	});
	return {
		pool: joined,
		within: async (db, body) => {
			const call: Call = { db, saved: 0, open: true };
			try {
				return await calls.run(call, body);
			} finally {
				call.open = false;
			}
		},
	};
}

// The object with some of its members replaced, and every other member the object's own.
function with_<T extends object>(of: T, over: Record<string, unknown>): T {
	return new Proxy(of, {
		get(t, k) {
			if (typeof k === "string" && Object.hasOwn(over, k)) return over[k];
			const v = Reflect.get(t, k, t);
			return typeof v === "function" ? v.bind(t) : v;
		},
	});
}
