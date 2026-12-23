// A trial: a session of a changed task type on a live task, whose work control discards (G-36's shadow stage,
// docs/spec/06-agents-and-models.md#evaluation-stages, L157). Each of its calls gets the answer the same call of a real
// run would get, from the same checks on the live records, and leaves nothing: control does the call inside a savepoint
// and rolls it back. What a call depends on may be what an earlier one wrote, such as the request a report names, so each
// call first does the trial's earlier writes again, at their own times and with their own ids.
//
// What stays of a trial is agent.tool_called and agent.tool_answered for each call, a record of each transcript it read,
// the public pages the executor read for it, what each result it attached came to (trial_result), and its own transcript.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type pg from "pg";
import { idsFrom, newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { OnRollback } from "./server.ts";

// A call of a trial, with when it was made and the seed of the ids it draws.
type Made = { tool: string; input: unknown; at: Instant; seed: string };
// How many trials' writes control remembers. The runner has one session going at a time, so an older one has ended.
const KEPT = 8;

const drawing = new AsyncLocalStorage<{ seed: string; at: number; n: number }>();
idsFrom(() => {
	const d = drawing.getStore();
	return d ? { now: d.at, random: createHash("sha256").update(`${d.seed}/${d.n++}`).digest().subarray(0, 10) } : null;
});

// Whether a call writes what a later one may need. A read does not, but a library search, whose record a new item's
// submission needs (G-81).
const writes = (m: Made) => m.tool !== "query" || ((m.input as Record<string, unknown> | null)?.view === "library" && "search" in (m.input as object));

// The writes live in this process, never in the database, since they hold what the session wrote. A control that
// restarts meanwhile forgets them, so a later call that needs one is refused, and that trial may fail.
export function trials() {
	const made = new Map<string, Made[]>();
	return {
		// Does the call, on what the run's earlier writes would have left, and rolls it all back. `again` does an earlier
		// write once more, `does` the call itself, and `keep` reads what outlives the trial just before the rollback. A write
		// that was refused is not done again.
		async discard<T extends { ok: boolean }, K>(x: {
			db: pg.PoolClient;
			run: string;
			call: Omit<Made, "seed">;
			again(m: Omit<Made, "seed">, onRollback: OnRollback): Promise<T>;
			does(onRollback: OnRollback): Promise<T>;
			keep(answer: T, wrote: boolean): Promise<K>;
		}): Promise<{ answer: T; kept: K }> {
			const { db, run } = x;
			const undo: Parameters<OnRollback>[0][] = [];
			const onRollback: OnRollback = (f) => undo.push(f);
			const now: Made = { ...x.call, seed: newId("event") };
			const drawn = <V>(m: Made, body: () => Promise<V>) => drawing.run({ seed: m.seed, at: Date.parse(m.at), n: 0 }, body);
			const earlier = made.get(run) ?? [];
			await db.query("savepoint trial");
			try {
				for (const m of earlier) {
					await db.query("savepoint again");
					// The records may have moved on since, and then a write that held is refused, or fails: it leaves nothing.
					await drawn(m, () => x.again(m, onRollback)).then(
						() => db.query("release savepoint again"),
						() => db.query("rollback to savepoint again"),
					);
				}
				const answer = await drawn(now, () => x.does(onRollback));
				// What a real call's commit would check.
				await db.query("set constraints all immediate");
				const wrote = answer.ok && writes(now);
				if (wrote) {
					made.delete(run);
					made.set(run, [...earlier, now]);
					for (const old of [...made.keys()].slice(0, -KEPT)) made.delete(old);
				}
				return { answer, kept: await x.keep(answer, wrote) };
			} finally {
				await db.query("rollback to savepoint trial");
				// Newest first: each puts back what was there before it, such as the brain's branch.
				for (const f of undo.reverse()) await f(false).catch(() => {});
			}
		},
	};
}
