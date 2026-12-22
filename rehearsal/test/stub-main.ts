// A stand-in main for the driver's tests: on the night's offset clock, it ticks every virtual hour and writes the
// virtual time it saw to STUB_SEEN, and it reports busy in STUB_BUSY while a tick's work runs. With STUB_FAIL it exits.
import { renameSync, writeFileSync } from "node:fs";
import { offsetClock } from "../clock.ts";

if (process.env.STUB_FAIL) process.exit(3);
const clock = offsetClock(process.env.OFFICE_CLOCK_FILE!);
clock.every(3_600_000, () => {
	writeFileSync(process.env.STUB_BUSY!, "1");
	setTimeout(() => {
		// A rename, so the test never reads the file between its truncation and its write.
		writeFileSync(`${process.env.STUB_SEEN!}.tmp`, clock.now());
		renameSync(`${process.env.STUB_SEEN!}.tmp`, process.env.STUB_SEEN!);
		writeFileSync(process.env.STUB_BUSY!, "0");
	}, 5);
});
console.log(JSON.stringify({ ready: true }));
setInterval(() => {}, 1 << 30);
