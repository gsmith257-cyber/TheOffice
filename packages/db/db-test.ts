// node:test's test for every package's database tests: each fails after 30 s, so a hang names its test well inside a
// CI job's 5 minutes. The slowest healthy one took 5 to 8 s on an idle machine and up to about 14 s on a loaded one. node
// --test --test-timeout does not do this: it also times out each test file's process as a whole, so a file of healthy
// tests that runs longer fails, and a hang names only its file. Each test:db script adds --test-force-exit, which ends
// the run though a hung test's handles remain. A hung test's after() hooks do not run, so its scratch database stays,
// which CI can leave because each run starts on a new server. db-test.unit.test.ts checks every DB test file uses this.
import { test as nodeTest } from "node:test";

export const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 30_000 }, fn);
