// A fake Azure Resource Manager for the executor's infrastructure work, on the executor's clock. It keeps what the
// rules depend on: a VM's power state as the instance view reports it (PowerState/deallocated, starting, running,
// deallocating), which a start or a deallocate moves only after its boot or stop time; run commands on a running VM,
// which finish after their run time, at most 25 of them kept; and Container Apps job executions, each handed to `onExecution`, the job's image.
// Every request needs the identity's token, and each is kept in `received`.
import { ArmError } from "../arm.ts";
import { type Clock, type Request, type Transport } from "../connector.ts";

export { ArmError };

type Power = "deallocated" | "starting" | "running" | "deallocating";
type Vm = { power: Power; until: number };
type Command = { script: string; state: "Running" | "Succeeded" | "Failed"; until: number; exitCode: number };
export type Execution = { job: string; name: string; at: number; status: "Running" | "Succeeded" | "Failed"; body: unknown };

export class FakeAzure implements Transport {
	static readonly RUN_COMMANDS = 25;
	readonly received: Request[] = [];
	readonly vms = new Map<string, Vm>();
	readonly commands = new Map<string, Command>();
	readonly executions: Execution[] = [];
	bootMs = 90_000;
	stopMs = 60_000;
	commandMs = 120_000;
	failCommands = false;
	// The job's image: what an execution does once it starts. It reports the execution's end.
	onExecution: (job: string) => Promise<"Succeeded" | "Failed"> = async () => "Succeeded";

	private readonly clock: Clock;
	private readonly token: string;
	constructor(clock: Clock, token: string) {
		this.clock = clock;
		this.token = token;
	}

	readonly subscriptions: { subscriptionId: string; displayName: string; state: "Enabled" | "Disabled" }[] = [];
	addSubscription(subscriptionId: string, displayName: string, state: "Enabled" | "Disabled" = "Enabled"): void {
		this.subscriptions.push({ subscriptionId, displayName, state });
	}

	addVm(name: string, power: Power = "deallocated"): void {
		this.vms.set(name.toLowerCase(), { power, until: 0 });
	}
	// The VM's power state now, after any transition whose time has come.
	power(name: string): Power {
		const vm = this.vms.get(name.toLowerCase());
		if (!vm) throw new ArmError(404, "ResourceNotFound");
		if (vm.power === "starting" && this.clock.now() >= vm.until) vm.power = "running";
		if (vm.power === "deallocating" && this.clock.now() >= vm.until) vm.power = "deallocated";
		return vm.power;
	}
	// When the VM last reached running: its boot's end, or 0 for a VM added running. Null while it is not running.
	runningSince(name: string): number | null {
		return this.power(name) === "running" ? this.vms.get(name.toLowerCase())!.until : null;
	}

	async send(r: Request): Promise<unknown> {
		this.received.push(r);
		if (r.credential !== this.token) throw new ArmError(401, "InvalidAuthenticationToken");
		// The subscriptions the managed identity can see (subscription.json's account.read).
		if (r.method === "GET" && r.path === "/subscriptions") return { value: this.subscriptions.map((s) => ({ ...s })) };
		const vm = /\/providers\/Microsoft\.Compute\/virtualMachines\/([^/]+)(\/.*)$/.exec(r.path);
		if (vm) return this.compute(decodeURIComponent(vm[1]!), vm[2]!, r);
		const job = /\/providers\/Microsoft\.App\/jobs\/([^/]+)\/(start|executions)$/.exec(r.path);
		if (job) return this.job(decodeURIComponent(job[1]!).toLowerCase(), job[2]!, r);
		const deployment = /\/providers\/Microsoft\.Resources\/deployments\/([^/]+)$/.exec(r.path);
		if (deployment) return this.deployment(r.path, r);
		if (/^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/providers\/[^/]+(\/[^/]+\/[^/]+)+$/.test(r.path)) return this.resource(decodeURIComponent(r.path), r);
		throw new ArmError(404, "NotFound");
	}

	// Any other resource, by its id. A DELETE is accepted at once and takes deleteMs, and a GET answers 404 from then on.
	// A resource that `keep` names stays after its DELETE, as one whose deletion fails later does.
	readonly resources = new Map<string, { goneAt: number | null }>();
	deleteMs = 60_000;
	keep: string | null = null;
	private resource(id: string, r: Request): unknown {
		const x = this.resources.get(id);
		if (x?.goneAt != null && this.clock.now() >= x.goneAt) this.resources.delete(id);
		if (!this.resources.has(id)) throw new ArmError(404, "ResourceNotFound");
		if (r.method === "DELETE" && this.keep !== id) x!.goneAt ??= this.clock.now() + this.deleteMs;
		return r.method === "GET" ? { id, properties: { provisioningState: x!.goneAt === null ? "Succeeded" : "Deleting" } } : {};
	}

	// A template deployment: a PUT is accepted at once and runs for deployMs, then ends as failDeployments says. A GET
	// reads its provisioningState. A deployment that succeeded has made its template's resources: `onDeployed` gets its
	// body once, when a GET first finds it succeeded.
	readonly deployments = new Map<string, { body: unknown; until: number; puts: number; made?: boolean }>();
	deployMs = 180_000;
	failDeployments = false;
	onDeployed: (body: unknown) => void = () => {};
	private deployment(id: string, r: Request): unknown {
		const now = this.clock.now();
		const d = this.deployments.get(id);
		if (r.method === "PUT") {
			this.deployments.set(id, { body: r.body, until: now + this.deployMs, puts: (d?.puts ?? 0) + 1 });
			return { id, properties: { provisioningState: "Accepted" } };
		}
		if (r.method !== "GET" || !d) throw new ArmError(404, "DeploymentNotFound");
		const state = now < d.until ? "Running" : this.failDeployments ? "Failed" : "Succeeded";
		if (state === "Succeeded" && !d.made) {
			d.made = true;
			this.onDeployed(d.body);
		}
		return { id, properties: { provisioningState: state } };
	}

	private compute(name: string, rest: string, r: Request): unknown {
		const power = this.power(name);
		const vm = this.vms.get(name.toLowerCase())!;
		const now = this.clock.now();
		if (r.method === "GET" && rest === "/instanceView") return { statuses: [{ code: "ProvisioningState/succeeded" }, { code: `PowerState/${power}` }] };
		if (r.method === "POST" && rest === "/start") {
			// Azure refuses a start while the VM deallocates; a start of a running or starting VM changes nothing.
			if (power === "deallocating") throw new ArmError(409, "OperationNotAllowed");
			if (power === "deallocated") Object.assign(vm, { power: "starting", until: now + this.bootMs });
			return {};
		}
		if (r.method === "POST" && rest === "/deallocate") {
			if (power === "running" || power === "starting") Object.assign(vm, { power: "deallocating", until: now + this.stopMs });
			return {};
		}
		if (rest === "/runCommands" && r.method === "GET") return { value: [...this.commands.keys()].map((name) => ({ name })) };
		const cmd = /^\/runCommands\/([^/]+)$/.exec(rest);
		if (cmd && r.method === "DELETE") {
			this.commands.delete(cmd[1]!);
			return {};
		}
		if (cmd && r.method === "PUT") {
			if (power !== "running") throw new ArmError(409, "VMNotRunning");
			// Azure keeps at most 25 managed run commands on a VM, and refuses to create another.
			if (!this.commands.has(cmd[1]!) && this.commands.size >= FakeAzure.RUN_COMMANDS) throw new ArmError(409, "OperationNotAllowed");
			const script = String((r.body as { properties?: { source?: { script?: unknown } } } | null)?.properties?.source?.script ?? "");
			this.commands.set(cmd[1]!, { script, state: "Running", until: now + this.commandMs, exitCode: this.failCommands ? 1 : 0 });
			return { name: cmd[1], properties: { provisioningState: "Creating" } };
		}
		if (cmd && r.method === "GET") {
			const c = this.commands.get(cmd[1]!);
			if (!c) throw new ArmError(404, "NotFound");
			if (c.state === "Running" && now >= c.until) c.state = c.exitCode === 0 ? "Succeeded" : "Failed";
			return { name: cmd[1], properties: { instanceView: { executionState: c.state, exitCode: c.state === "Running" ? null : c.exitCode } } };
		}
		throw new ArmError(404, "NotFound");
	}

	private async job(name: string, action: string, r: Request): Promise<unknown> {
		if (r.method === "POST" && action === "start") {
			const e: Execution = { job: name, name: `${name}-${this.executions.length + 1}`, at: this.clock.now(), status: "Running", body: r.body };
			this.executions.push(e);
			// The execution runs on its own; the start answers at once, as Azure's 202 does.
			void this.onExecution(name).then((s) => {
				e.status = s;
			});
			return { id: `${r.path.replace(/\/start$/, "")}/executions/${e.name}`, name: e.name };
		}
		if (r.method === "GET" && action === "executions") return { value: this.executions.filter((e) => e.job === name).map((e) => ({ name: e.name, properties: { status: e.status } })) };
		throw new ArmError(404, "NotFound");
	}
}
