// The process natives of a VM without host processes, as a page has.

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend, VFS } from "../src/fs.ts";
import { JVM, LM_CLASS } from "../src/jvm.ts";
import { NodeBackend } from "../src/node.ts";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const out = join(root, "build", "test-process-info");

test("ProcessHandle.current().info() reports the launch the VM ran", async () => {
  mkdirSync(out, { recursive: true });
  execFileSync(hotspot("javac"), ["-d", out, join(root, "test", "process", "CurrentInfo.java")]);
  const vfs = new VFS();
  vfs.mount("/", new MemoryBackend());
  vfs.mount("/jdk", new NodeBackend(join(root, "build", "jdk")));
  vfs.mount("/app", new NodeBackend(out));
  const stdout: Uint8Array[] = [];
  const vm = new JVM({
    fs: vfs, javaHome: "/jdk", classpath: ["/app"], cwd: "/",
    props: { "user.name": "page" },
    stdout: (b) => stdout.push(b), stderr: (b) => stdout.push(b),
  });
  const before = Date.now();
  assert.equal(await vm.run(LM_CLASS, "CurrentInfo", ["a b", "c"]), 0);
  assert.ok(vm.startTime <= before);
  assert.equal(Buffer.concat(stdout).toString("utf8"), [
    "/jdk/bin/java",
    "[-cp, /app, CurrentInfo, a b, c]",
    "/jdk/bin/java -cp /app CurrentInfo a b c",
    "true false page",
    "true false",
    "",
  ].join("\n"));
});
