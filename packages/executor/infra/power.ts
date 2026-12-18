// On-demand start and idle deallocation of a self-hosted tool's VM (build plan PR-12h,
// docs/spec/18-venture-infrastructure.md#self-hosted-internal-tools). The tool's change plan approves starting and
// stopping in advance; the compute manifest has no resize, so none can be sent.
//
//   deallocated --acquire--> starting --VM running, GitLab answers--> running
//   running --idle, work since the last good backup--> backing_up --backup ends, no lease--> deallocating
//   running --idle, backup current--> deallocating --VM deallocated--> deallocated
//   backing_up --a lease arrives--> running (the stop is dropped)
//   running --last backup 24 hours old, quiet or the idle minutes past that--> backing_up --backup ends--> running
//
// Work that needs the tool asks for a lease. A lease while the tool runs is granted at once. Otherwise the waiter
// queues, one start runs for every waiter, and each waiter resumes with its lease once GitLab answers. A waiter that
// arrives while the VM deallocates waits for the stop to finish, then starts it again. Quiet means no lease, no waiter
// and no CI work (`busy`); idle means quiet for `idleMinutes` since the last lease ended. Data changes only under
// work, so a backup runs before each stop that follows work, and none is due for a VM that was off. A VM that never
// sits idle is backed up once its last backup, or its start, is `backupEveryMs` old: at the first quiet moment, or
// under the work once `idleMinutes` more pass. Every backup goes to `record`, failed ones included, so a failure
// reaches the watchdog; a backup whose record fails is kept and recorded at the next tick. A restarted executor counts
// the day from the last recorded backup (`lastBackup`), never from its own start. It treats a VM it finds running as
// changed since that backup, since the process before it may have worked on it, and a VM it finds off as unchanged
// since a good backup and changed since a failed one.
import { calls } from "../../connectors/gitlab/gitlab.ts";
import type { Clock } from "../connector.ts";
import { armParams, type Send } from "./send.ts";

export type PowerState = "deallocated" | "starting" | "running" | "backing_up" | "deallocating";
export type Lease = { readonly id: number; readonly holder: string };
// trigger: before a stop, at a quiet moment once the last backup is a day old, or forced under the work after that.
export type Backup = { at: number; ok: boolean; command: string; trigger: "stop" | "idle" | "forced" };
// The latest backup on record when the executor starts (record.ts latestBackup), or null when none is.
export type LastBackup = Pick<Backup, "at" | "ok"> | null;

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
	// Records each backup durably, as backup.finished (record.ts), where the watchdog reads it.
	record: (b: Backup) => Promise<void>;
	// The longest a running VM goes without a backup before one runs while it works: 24 hours.
	backupEveryMs?: number;
	lastBackup?: LastBackup;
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
	const idleMs = cfg.idleMinutes * 60_000;
	const backupEveryMs = cfg.backupEveryMs ?? 24 * 3_600_000;
	let state: PowerState = "deallocated";
	let observed = false;
	const leases = new Map<number, Lease>();
	let waiters: { holder: string; resolve: (l: Lease) => void; reject: (e: Error) => void }[] = [];
	let lastActive = clock.now();
	// Work has run since the last good backup began.
	let ranSinceBackup = cfg.lastBackup?.ok === false;
	// When the last backup began, or the VM started with nothing left to back up: the day counts from here.
	let backedUpAt = cfg.lastBackup?.at ?? clock.now();
	// How long after backedUpAt the next backup is due: a day, or an hour after a failed one.
	const retryMs = Math.min(3_600_000, backupEveryMs);
	let every = cfg.lastBackup?.ok === false ? retryMs : backupEveryMs;
	let version: string | null = null;
	let leaseId = 0;
	const backups: Backup[] = [];
	const unrecorded: Backup[] = [];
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
		ranSinceBackup = true;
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
			} else ranSinceBackup = true;
			const answer = await until("GitLab's answer", async () => (await cfg.gitlab(calls.version())) as { version?: unknown }, startTimeoutMs);
			version = typeof answer.version === "string" ? answer.version : version;
			state = "running";
			observed = true;
			if (!ranSinceBackup) backedUpAt = clock.now();
			resume();
		} catch (e) {
			state = "deallocated";
			observed = false;
			const failed = waiters;
			waiters = [];
			for (const w of failed) w.reject(e instanceof Error ? e : new StartFailed(String(e)));
		}
	}

	const DONE: Record<string, boolean> = { Succeeded: true, Failed: false, TimedOut: false, Canceled: false };
	// A backup command's end: whether it succeeded, or null while it runs.
	async function ended(name: string): Promise<boolean | null> {
		const view = (await call("vm.run_command_view", { command: name })) as { properties?: { instanceView?: { executionState?: string; exitCode?: number | null } } };
		const s = view.properties?.instanceView?.executionState ?? "";
		return s in DONE ? DONE[s]! && view.properties?.instanceView?.exitCode === 0 : null;
	}

	// Azure keeps at most 25 managed run commands on a VM and refuses another, so each backup command is deleted once it
	// ends. Before a backup, every ended backup command still on the VM goes too: one whose delete failed, or one a process
	// before this one left. One still running is left alone, since a delete would stop it. A failed sweep leaves the backup
	// to run: if the VM is full, its own call fails and is recorded.
	async function sweep(): Promise<void> {
		const list = (await call("vm.run_command_list").catch(() => null)) as { value?: { name?: unknown }[] } | null;
		for (const c of list?.value ?? []) {
			const name = typeof c.name === "string" ? c.name : "";
			if (name.startsWith("office-backup-") && (await ended(name).catch(() => null)) !== null) await call("vm.run_command_delete", { command: name }).catch(() => undefined);
		}
	}

	async function backup(trigger: Backup["trigger"]): Promise<void> {
		const at = clock.now();
		const name = `office-backup-${new Date(at).toISOString().replace(/[-:.]/g, "").slice(0, 15)}`;
		backedUpAt = at;
		// A lease held through the backup works on after it; one granted during it marks the same (grant).
		ranSinceBackup = leases.size > 0;
		let ok = false;
		await sweep();
		try {
			await call("vm.run_command", { command: name }, { location: cfg.location, properties: { source: { script: cfg.backup.script }, asyncExecution: true, timeoutInSeconds: Math.ceil(cfg.backup.timeoutMs / 1000) } });
			ok = await until("the backup", () => ended(name), cfg.backup.timeoutMs);
			await call("vm.run_command_delete", { command: name }).catch(() => undefined);
		} catch {
			ok = false;
		}
		if (!ok) ranSinceBackup = true;
		every = ok ? backupEveryMs : retryMs;
		const b = { at, ok, command: name, trigger };
		backups.push(b);
		unrecorded.push(b);
	}

	// A restarted executor, or one whose start failed, has not seen the VM: the minute's check reads its power state. A VM
	// found running may have been worked on by the process before, so it counts as changed since the last backup, and its
	// idle minutes count from now. A VM still moving between states is read again at the next check.
	async function observe(): Promise<void> {
		const ps = await powerState();
		if (ps === "running") {
			state = "running";
			ranSinceBackup = true;
			lastActive = clock.now();
		}
		observed = ps === "running" || ps === "deallocated";
	}

	// The minute's check: stop an idle VM, or back up a busy one whose last backup is a day old.
	async function step(): Promise<void> {
		if (!observed && state === "deallocated") await observe();
		if (state !== "running") return;
		const busy = Boolean(await cfg.busy?.());
		if (busy) ranSinceBackup = true;
		const quiet = !leases.size && !waiters.length && !busy;
		if (quiet && clock.now() - lastActive >= idleMs) return stop();
		const age = clock.now() - backedUpAt;
		if (!ranSinceBackup || age < every || (!quiet && age < every + idleMs)) return;
		state = "backing_up";
		await backup(quiet ? "idle" : "forced");
		state = "running";
	}

	async function stop(): Promise<void> {
		if (ranSinceBackup) {
			state = "backing_up";
			await backup("stop");
			// Work that arrived during the backup holds the tool up, and the next stop backs up what it changes.
			if (leases.size || waiters.length || (await cfg.busy?.())) {
				state = "running";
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
		// The idle and backup check, which the executor runs every minute. It records every backup not yet recorded, and
		// rejects when a record fails, after the rest of the step.
		tick: (): Promise<void> =>
			serial(async () => {
				try {
					await step();
				} finally {
					while (unrecorded.length) {
						await cfg.record(unrecorded[0]!);
						unrecorded.shift();
					}
				}
			}),
		state: (): PowerState => state,
		// The GitLab version the last start read, for the daily version check.
		version: (): string | null => version,
		backups: (): readonly Backup[] => backups,
	};
}

export type Power = ReturnType<typeof power>;
