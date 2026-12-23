// The scheduler's round (docs/spec/14-operating-loop.md#scheduling-and-usage): one queue in priority classes,
// earliest deadline first within a class, each item placed by the runner's own rule in usage.ts. Pure: the caller
// loads the queue and the accounts (ledger.ts) and starts each run it decides (run.ts), and runAgent places the run
// again under the ledger's lock with the same rule.
import { type Account, type AccountId, place, type Placement, type PlanUsagePolicy, type Priority, takes, type Tool } from "../usage.ts";

// A task waiting to run: its class, its deadline, the run's estimate, its ceiling on each tool where an API key would pay
// for it, and the tools that can run it, in preference order.
export type Item = { task: string; priority: Priority; deadline: number; estimate_bps: number; ceilings?: Readonly<Partial<Record<Tool, number>>>; tools: readonly Tool[] };
export type Decision = { task: string; priority: Priority } & ({ kind: "run"; account: AccountId; tool: Tool } | { kind: "hold"; reason: Extract<Placement, { kind: "queue" }>["reason"] });

const CLASS: Readonly<Record<Priority, number>> = { P0: 0, P1: 1, P2: 2, P3: 3 };

export const byClass = (a: Item, b: Item): number => CLASS[a.priority] - CLASS[b.priority] || a.deadline - b.deadline || (a.task < b.task ? -1 : a.task > b.task ? 1 : 0);

// One decision per item, in the order the items are placed. A run counts on its account before the next item is placed,
// as the ledger counts two runs placed at once.
export function schedule(queue: readonly Item[], accounts: readonly Account[], policy: PlanUsagePolicy, now: number): Decision[] {
	let room = accounts.map((a) => ({ ...a }));
	return [...queue].sort(byClass).map((it): Decision => {
		let held: Decision | null = null;
		for (const tool of it.tools) {
			const ceiling = it.ceilings?.[tool];
			const w = { priority: it.priority, estimate_bps: it.estimate_bps, tool, ...(ceiling === undefined ? {} : { ceiling }) };
			const p = place(room, w, policy, now);
			if (p.kind === "run") {
				room = room.map((a) => ({
					...a,
					...(a.id === p.account ? { agent_bps: a.agent_bps + takes(a, w), since_report_bps: a.since_report_bps + takes(a, w) } : {}),
					// Every key draws on the one cap for the month.
					...(a.cash && room.find((x) => x.id === p.account)!.cash ? { cash: { ...a.cash, left: a.cash.left - ceiling! } } : {}),
				}));
				return { task: it.task, priority: it.priority, kind: "run", account: p.account, tool };
			}
			held ??= { task: it.task, priority: it.priority, kind: "hold", reason: p.reason };
		}
		return held ?? { task: it.task, priority: it.priority, kind: "hold", reason: "no_account" };
	});
}
