// The sandboxed process of one simulation run (sandbox.ts starts it): it reads the run's inputs as JSON on stdin, runs
// the subscription code, and writes the result and the CPU time it used as JSON on stdout. Node's permission model lets
// it read only this folder: it can write no file and start no process. It runs in network, mount and process-id
// namespaces of its own, as sandbox.ts says.
import { type Inputs, simulate } from "./subscription.ts";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	input += chunk;
});
process.stdin.on("end", () => {
	const start = process.cpuUsage();
	const result = simulate(JSON.parse(input) as Inputs);
	const used = process.cpuUsage(start);
	process.stdout.write(JSON.stringify({ result, cpu_ms: Math.ceil((used.user + used.system) / 1000) }));
});
