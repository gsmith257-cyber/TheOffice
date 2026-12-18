// The night's control (lead decision L23). It reads packages/control/loop/main.ts's environment, plus OFFICE_CLOCK_FILE,
// and starts control on the offset clock with the executor's internal port as its ExecutorPorts. control's own log goes
// to stderr, so its one ready line on stdout is {type: "control.started", url, findings}: the findings name each
// cycle and port it lacks. Over the IPC channel the driver asks `settled`, answered once no cycle control started is
// still in flight.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Environment } from "../../packages/core/connector/manifest.ts";
import type { LegalEntityId } from "../../packages/core/ids.ts";
import { type ControlEnv, type ControlKeys, StartRefused, startControl } from "../../packages/control/loop/main.ts";
import { executorPorts } from "../../packages/executor/main.ts";
import { loopClock, offsetClock } from "../clock.ts";
import { answer, need } from "./ipc.ts";

const env: ControlEnv = {
	OFFICE_ENV: need("OFFICE_ENV") as Environment,
	DATABASE_URL: need("DATABASE_URL"),
	ENTITY: need("ENTITY") as LegalEntityId,
	ENTITY_TZ: need("ENTITY_TZ"),
	PORT: Number(need("PORT")),
	EXECUTOR_INTERNAL: need("EXECUTOR_INTERNAL"),
	...(process.env.SITES_DOMAIN ? { SITES_DOMAIN: process.env.SITES_DOMAIN } : {}),
};
const keys: ControlKeys = {
	owner: createPublicKey(readFileSync(need("OWNER_PUBLIC_KEY"), "utf8")),
	signing: createPrivateKey(readFileSync(need("SIGNING_KEY"), "utf8")),
	internal: readFileSync(need("INTERNAL_KEY"), "utf8").trim(),
	unsubscribe: Buffer.from(readFileSync(need("UNSUBSCRIBE_KEY"), "utf8").trim(), "utf8"),
};

try {
	const control = await startControl(env, {
		clock: loopClock(offsetClock(need("OFFICE_CLOCK_FILE"))),
		keys,
		ports: executorPorts(env.EXECUTOR_INTERNAL, async () => keys.internal, fetch),
		log: (line) => process.stderr.write(`${line}\n`),
	});
	console.log(JSON.stringify({ type: "control.started", url: control.url, findings: control.findings }));
	answer({ settled: async () => (await control.settled(), true) });
	const stop = () => void control.stop().then(() => process.exit(0));
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
} catch (err) {
	console.error(err instanceof StartRefused ? err.message : `control: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
