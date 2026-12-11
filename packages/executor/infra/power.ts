// On-demand start and idle deallocation of a self-hosted tool's VM (build plan PR-12h,
// docs/spec/18-venture-infrastructure.md#self-hosted-internal-tools). The tool's change plan approves starting and
// stopping in advance; the compute manifest has no resize, so none can be sent.
//
//   deallocated --acquire--> starting --VM running, GitLab answers--> running
//   running --idle, VM ran since the last good backup--> backing_up --backup ends, no lease--> deallocating
//   running --idle, backup current--> deallocating --VM deallocated--> deallocated
//   backing_up --a lease arrives--> running (the stop is dropped)
//
// Work that needs the tool asks for a lease. A lease while the tool runs is granted at once. Otherwise the waiter
// queues, one start runs for every waiter, and each waiter resumes with its lease once GitLab answers. A waiter that
// arrives while the VM deallocates waits for the stop to finish, then starts it again. Idle means no lease, no waiter,
// no CI work (`busy`), and `idleMinutes` since the last lease ended. Data changes only while the VM runs, so the backup
// runs before each stop that follows a run, and a nightly backup is never missed for a VM that was off.
import { calls } from "../../connectors/gitlab/gitlab.ts";
import type { Clock } from "../connector.ts";
import { armParams, type Send } from "./send.ts";

export type PowerState = "deallocated" | "starting" | "running" | "backing_up" | "deallocating";
export type Lease = { readonly id: number; readonly holder: string };
export type Backup = { at: number; ok: boolean; command: string };

export type PowerConfig = {
	// The VM's Azure resource id.
	vm: string;
	location: string;
	arm: Send;
	gitlab: Send;
	clock: Clock;
	// provisioning.self_hosted_idle_minutes_before_stop
	idleMinutes: number;
	// The backup the VM runs before a stop: infra/gitlab's office-gitlab-backup.
	backup: { script: string; timeoutMs: number };
	busy?: () => boolean | Promise<boolean>;
	pollMs?: number;
	startTimeoutMs?: number;
};

export class StartFailed extends Error {}

export function power(cfg: PowerConfig) {
	const vm = armParams(cfg.vm, "microsoft.compute/virtualmachines");
	const params = { subscription: vm.subscription, group: vm.group, vm: vm.name };
	const pollMs = cfg.pollMs ?? 10_000;
	const startTimeoutMs = cfg.startTimeoutMs ?? 15 * 60_000;
	const clock = cfg.clock;
	let state: PowerState = "deallocated";
	let observed = false;
	const leases = new Map<number, Lease>();
	let waiters: { holder: string; resolve: (l: Lease) => void; reject: (e: Error) => void }[] = [];
	let lastActive = clock.now();
	let ranSinceBackup = false;
	let version: string | null = null;
	let leaseId = 0;
	const backups: Backup[] = [];
	// One transition at a time: a start and a stop never overlap.
	let chain: Promise<void> = Promise.resolve();
	const serial = (fn: () => Promise<void>): Promise<void> => (chain = chain.then(fn, fn));

	const call = (operation: string, extra: Record<string, string> = {}, body: Record<string, unknown> | null = null) => cfg.arm({ operation, params: { ...params, ...extra }, query: {}, body, key: null });

	async function powerState(): Promise<string> {
		const view = (await call("vm.instance_view")) as { statuses?: { code?: string }[] };
		return view.statuses?.map((s) => s.code ?? "").find((c) => c.startsWith("PowerState/"))?.slice("PowerState/".length) ?? "unknown";
	}

	async function until<T>(what: string, probe: () => Promise<T | null>, timeoutMs: number): Promise<T> {
		const deadline = clock.now() + timeoutMs;
		for (;;) {
			const got = await probe().catch(() => null);
			if (got !== null) return got;
			if (clock.now() >= deadline) throw new StartFailed(`${what} did not happen within ${timeoutMs / 60_000} minutes`);
			await clock.sleep(pollMs);
		}
	}

	// Wait until the VM reports one of `states`, and return the one it reached.
	const reach = (what: string, ...states: string[]) =>
		until(
			what,
			async () => {
				const p = await powerState();
				return states.includes(p) ? p : null;
			},
			startTimeoutMs,
		);

	function grant(holder: string): Lease {
		const l = { id: ++leaseId, holder };
		leases.set(l.id, l);
		lastActive = clock.now();
		return l;
	}

	// Every waiter resumes with its lease.
	function resume(): void {
		const ready = waiters;
		waiters = [];
		for (const w of ready) w.resolve(grant(w.holder));
	}

	async function start(): Promise<void> {
		if (!waiters.length) return;
		if (state === "running" || state === "backing_up") return resume();
		try {
			let ps = await powerState();
			if (ps === "deallocating" || ps === "stopping") ps = await reach("the VM's stop", "deallocated", "stopped");
			if (ps !== "running") {
				state = "starting";
				await call("vm.start");
				await reach("the VM's start", "running");
			}
			const answer = await until("GitLab's answer", async () => (await cfg.gitlab(calls.version())) as { version?: unknown }, startTimeoutMs);
			version = typeof answer.version === "string" ? answer.version : version;
			state = "running";
			observed = true;
			ranSinceBackup = true;
			resume();
		} catch (e) {
			state = "deallocated";
			observed = false;
			const failed = waiters;
			waiters = [];
			for (const w of failed) w.reject(e instanceof Error ? e : new StartFailed(String(e)));
		}
	}

	async function backup(): Promise<boolean> {
		const name = `office-backup-${new Date(clock.now()).toISOString().replace(/[-:.]/g, "").slice(0, 15)}`;
		const done = { Succeeded: true, Failed: false, TimedOut: false, Canceled: false } as Record<string, boolean>;
		let ok = false;
		try {
			await call("vm.run_command", { command: name }, { location: cfg.location, properties: { source: { script: cfg.backup.script }, asyncExecution: true, timeoutInSeconds: Math.ceil(cfg.backup.timeoutMs / 1000) } });
			ok = await until(
				"the backup",
				async () => {
					const view = (await call("vm.run_command_view", { command: name })) as { properties?: { instanceView?: { executionState?: string; exitCode?: number | null } } };
					const s = view.properties?.instanceView?.executionState ?? "";
					return s in done ? done[s]! && view.properties?.instanceView?.exitCode === 0 : null;
				},
				cfg.backup.timeoutMs,
			);
		} catch {
			ok = false;
		}
		backups.push({ at: clock.now(), ok, command: name });
		if (ok) ranSinceBackup = false;
		return ok;
	}

	const idle = async () => state === "running" && !leases.size && !waiters.length && clock.now() - lastActive >= cfg.idleMinutes * 60_000 && !(await cfg.busy?.());

	async function stop(): Promise<void> {
		if (!(await idle())) return;
		if (ranSinceBackup) {
			state = "backing_up";
			await backup();
			// Work that arrived during the backup holds the tool up, and what it changes needs the next stop's backup.
			if (leases.size || waiters.length) {
				state = "running";
				ranSinceBackup = true;
				return resume();
			}
		}
		state = "deallocating";
		await call("vm.deallocate");
		await reach("the VM's deallocation", "deallocated").catch(() => undefined);
		state = "deallocated";
	}

	return {
		// The tool for `holder`, started first when it is not running. Resolves once GitLab answers.
		acquire(holder: string): Promise<Lease> {
			if (observed && (state === "running" || state === "backing_up")) return Promise.resolve(grant(holder));
			const p = new Promise<Lease>((resolve, reject) => waiters.push({ holder, resolve, reject }));
			void serial(start);
			return p;
		},
		release(l: Lease): void {
			if (leases.delete(l.id)) lastActive = clock.now();
		},
		async use<T>(holder: string, body: () => Promise<T>): Promise<T> {
			const l = await this.acquire(holder);
			try {
				return await body();
			} finally {
				this.release(l);
			}
		},
		// The idle check, which the executor runs every minute.
		tick: (): Promise<void> => serial(stop),
		state: (): PowerState => state,
		// The GitLab version the last start read, for the daily version check.
		version: (): string | null => version,
		backups: (): readonly Backup[] => backups,
	};
}

export type Power = ReturnType<typeof power>;
