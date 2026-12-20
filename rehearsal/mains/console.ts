// The night's console (L82 D7, L88 D11 b): the console's own process, started by packages/console/main.ts's startConsole on
// the night's office_console role, calling control's /console routes with the console key. Its sign-in goes to the
// console's fake Entra (packages/console/fake-entra.ts), a provider fake made here as mains/executor.ts makes the
// executor's: main.ts's own entry names the tenant's login.microsoftonline.com authority, and startConsole's
// `entraAuthority` replaces it, as in the console's tests. The fake signs in OWNER_OBJECT_ID, the owner's Entra object.
// The console runs on the wall clock, since startConsole takes none, so its sessions' signed_in_at is wall time. Its one
// ready line on stdout is {type: "console.started", url, host}.
import { fakeEntra } from "../../packages/console/fake-entra.ts";
import { ConsoleRefused, consoleEnv, startConsole } from "../../packages/console/main.ts";
import { answer, need } from "./ipc.ts";

try {
	const entra = await fakeEntra({ oid: need("OWNER_OBJECT_ID"), name: "Rehearsal owner" });
	const parsed = consoleEnv({ ...process.env, ENTRA_TENANT_ID: entra.tenantId, ENTRA_CLIENT_ID: entra.clientId, ENTRA_CLIENT_SECRET: entra.clientSecret });
	if (!parsed.ok) throw new ConsoleRefused(`unset: ${parsed.missing.join(", ")}`);
	const c = await startConsole(parsed.env, { entraAuthority: entra.authority });
	console.log(JSON.stringify({ type: "console.started", url: c.url, host: parsed.env.CONSOLE_HOST }));
	answer({ settled: async () => true });
	const stop = () => void Promise.all([c.stop(), entra.close()]).then(() => process.exit(0));
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
} catch (err) {
	console.error(`console: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
