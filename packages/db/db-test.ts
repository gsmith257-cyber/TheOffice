// node:test's test and hooks for every package's database tests: each test fails after 30 s, so a hang names its test
// well inside a CI job's 5 minutes. The slowest healthy one took 5 to 8 s on an idle machine and up to about 14 s on a
// loaded one. node --test --test-timeout does not do this: it also times out each test file's process as a whole, so a
// file of healthy tests that runs longer fails, and a hang names only its file. Each test:db script adds
// --test-force-exit, which ends the run though a hung test's handles remain. A hung test's after() hooks do not run, so
// its scratch database stays, which CI can leave because each run starts on a new server. Hooks get the same 30 s: a
// hook has no timeout of its own, so a before() that never settles, such as a listen error inside it, hung the file with
// no output. db-test.unit.test.ts checks every DB test file takes test and its hooks from here.
import { after as nodeAfter, afterEach as nodeAfterEach, before as nodeBefore, beforeEach as nodeBeforeEach, test as nodeTest } from "node:test";

const TIMEOUT_MS = 30_000;
// A hook may return what its body computed, as node:test's own hooks allow.
const hook = (h: typeof nodeBefore) => (fn: () => unknown) => h(fn, { timeout: TIMEOUT_MS });

export const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: TIMEOUT_MS }, fn);
export const before = hook(nodeBefore);
export const after = hook(nodeAfter);
export const beforeEach = hook(nodeBeforeEach);
export const afterEach = hook(nodeAfterEach);
