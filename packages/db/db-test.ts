// node:test's test for every package's database tests: each fails after 30 s, so a hang names its test well inside a
// CI job's 5 minutes; the slowest healthy one takes a few seconds. node --test --test-timeout does not do this: it also
// times out each test file's process as a whole, so a file of healthy tests that runs longer fails, and a hang names
// only its file. Each test:db script adds --test-force-exit, which ends the run though a hung test's handles remain.
import { test as nodeTest } from "node:test";

export const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 30_000 }, fn);
