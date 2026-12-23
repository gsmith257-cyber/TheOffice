// The console with sample data, for a first look: a funded company with two businesses, requests that wait on the owner,
// a venture's board and an office with work on every floor. It runs on a throwaway database with a fake sign-in, holds
// no real credential, and drops the database when you stop it.
//   docker compose up -d --wait db && pnpm install && pnpm demo
import { seed } from "../board/fixture.ts";
import { harness } from "../harness.ts";
import { appender, morning, runnerPool } from "../office/browser.ts";
import { week } from "./week.ts";

const w = await harness("demo");
const runner = runnerPool(w);
await week(w);
await seed(w);
await morning(w, appender(w, runner));

console.log(`\nThe console is at ${w.base}\nSign in with Microsoft: a fake tenant signs you in as the fixture owner. Forms that need your passkey refuse, since the\nsample owner's passkey is not on your device. Press Ctrl+C to stop and drop the sample database.`);
await new Promise((stop) => {
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
});
await runner.end();
await w.close();
process.exit(0);
