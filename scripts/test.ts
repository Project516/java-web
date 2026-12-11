// Runs the test suite, capping parallel test files on low-memory hosts so
// concurrent JVMs do not exhaust RAM.

import { spawnSync } from "node:child_process";
import { availableParallelism, totalmem } from "node:os";

// Each test worker can hold a java-web VM and a HotSpot subprocess at once.
const BYTES_PER_WORKER = 5 * 1024 ** 3;

const FLAGS_WITH_VALUE = new Set([
  "--test-concurrency",
  "--test-global-setup",
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-rerun-failures",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
]);

function memoryLimit(): number {
  const limit = process.constrainedMemory?.();
  return limit && limit > 0 ? Math.min(totalmem(), limit) : totalmem();
}

const raw = process.argv.slice(2);
// pnpm forwards a leading "--" separator to the script
const args = raw[0] === "--" ? raw.slice(1) : raw;
let hasConcurrency = false;
let hasTarget = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--") { hasTarget = hasTarget || i + 1 < args.length; break; }
  if (a === "--test-concurrency" || a.startsWith("--test-concurrency=")) hasConcurrency = true;
  if (FLAGS_WITH_VALUE.has(a)) { i++; continue; }
  if (!a.startsWith("-")) hasTarget = true;
}

const concurrency = Math.max(1, Math.min(Math.max(1, availableParallelism() - 1), Math.floor(memoryLimit() / BYTES_PER_WORKER)));
const nodeArgs = [
  "--expose-gc",
  "--test",
  ...(hasConcurrency ? [] : [`--test-concurrency=${concurrency}`]),
  ...args,
  ...(hasTarget ? [] : ["test/**/*.test.ts"]),
];

const r = spawnSync(process.execPath, nodeArgs, { stdio: "inherit" });
if (r.error) throw r.error;
if (r.signal) process.kill(process.pid, r.signal);
process.exit(r.status ?? 1);
