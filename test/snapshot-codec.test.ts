// The bytes dist/ ships a boot snapshot as.

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend, VFS } from "../src/fs.ts";
import { JVM, LM_CLASS } from "../src/jvm.ts";
import { NodeBackend } from "../src/node.ts";
import { decodeImage, encodeImage } from "../src/snapshot-codec.ts";
import type { SnapshotImage } from "../src/snapshot.ts";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const out = join(root, "build", "test-snapshot-codec");
mkdirSync(out, { recursive: true });
execFileSync(hotspot("javac"), ["-d", out, join(root, "test", "snapshot", "Boot.java")]);

async function run(snapshots: { load: () => SnapshotImage | null; save: (image: SnapshotImage) => void }) {
  const vfs = new VFS();
  vfs.mount("/", new MemoryBackend());
  vfs.mount("/jdk", new NodeBackend(join(root, "build", "jdk")));
  vfs.mount("/app", new NodeBackend(out));
  let stdout = "";
  const vm = new JVM({
    fs: vfs, javaHome: "/jdk", classpath: ["/app"], cwd: "/",
    snapshots: { build: "test", wants: () => true, drop: () => assert.fail("dropped"), ...snapshots },
    stdout: (b) => { stdout += Buffer.from(b).toString(); }, stderr: (b) => process.stderr.write(b),
  });
  return { code: await vm.run(LM_CLASS, "Boot", ["a", "b"]), stdout };
}

test("an image restores the same from its bytes, more than once", async () => {
  let bytes: Uint8Array | undefined;
  const booted = await run({ load: () => null, save: (image) => { bytes = encodeImage(image); } });
  const image = decodeImage(bytes!);
  for (let i = 0; i < 2; i++) assert.deepEqual(await run({ load: () => image, save: () => assert.fail("booted again") }), booted);
});
