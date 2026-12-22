// The night's console (L82 D7, L88 D11 b): the console's own process, started by packages/console/main.ts's startConsole on
// the night's office_console role, calling control's /console routes with the console key. Its sign-in goes to the
// console's fake Entra (packages/console/fake-entra.ts), a provider fake made here as mains/executor.ts makes the
// executor's: main.ts's own entry names the tenant's login.microsoftonline.com authority, and startConsole's
// `entraAuthority` replaces it, as in the console's tests. The fake signs in OWNER_OBJECT_ID, the owner's Entra object.
// The console and its fake Entra run on the night's offset clock (B5, L105), so a session's signed_in_at is the night's
// time, as every other record's is. The owner signs in anew for each acceptance (rehearsal/owner.ts), so a jump between
// two rows ends no session it still uses. Its one ready line on stdout is {type: "console.started", url, host}.
import { fakeEntra } from "../../packages/console/fake-entra.ts";
import { ConsoleRefused, consoleEnv, startConsole } from "../../packages/console/main.ts";
import { offsetClock } from "../clock.ts";
import { answer, need } from "./ipc.ts";

try {
	const clock = offsetClock(need("OFFICE_CLOCK_FILE"));
	const entra = await fakeEntra({ oid: need("OWNER_OBJECT_ID"), name: "Rehearsal owner" }, clock.nowMs);
	const parsed = consoleEnv({ ...process.env, ENTRA_TENANT_ID: entra.tenantId, ENTRA_CLIENT_ID: entra.clientId, ENTRA_CLIENT_SECRET: entra.clientSecret });
	if (!parsed.ok) throw new ConsoleRefused(`unset: ${parsed.missing.join(", ")}`);
	const c = await startConsole(parsed.env, { entraAuthority: entra.authority, now: clock.now });
	console.log(JSON.stringify({ type: "console.started", url: c.url, host: parsed.env.CONSOLE_HOST }));
	answer({ settled: async () => true });
	const stop = () => void Promise.all([c.stop(), entra.close()]).then(() => process.exit(0));
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
} catch (err) {
	console.error(`console: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
