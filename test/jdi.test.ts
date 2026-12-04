// The JDK's Java Debug Interface (jdk.jdi) in the VM, debugging another VM through the JDWP
// agent: test/jdi/Attach.java stops test/jdi/Counter.java at a line, reads its locals, steps
// and calls a method. Both run on java-web in one process, sharing a loopback as VMs in one
// browser worker do, and the session must match the same pair on HotSpot.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runNode } from "../src/node.ts";
import { LoopbackHub, LoopbackNet } from "../src/sockets.ts";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const classes = join(root, "build", "test-jdi");
mkdirSync(classes, { recursive: true });
execFileSync(hotspot("javac"), ["-g", "-d", classes, join(root, "test", "jdi", "Counter.java"), join(root, "test", "jdi", "Attach.java")]);

const TIMEOUT = 10 * 60_000;
const AGENT = "transport=dt_socket,server=y,suspend=y,address=127.0.0.1:5005";
// the line of Counter the debugger stops at: `int sq = square(i);`
const LINE = "11";

// HotSpot's session: Counter with its JDWP agent, then Attach in a second process
async function onHotSpot(): Promise<{ target: string; debuggerOut: string; debuggerErr: string }> {
  const target = spawn(hotspot("java"), [`-agentlib:jdwp=${AGENT.replace(":5005", ":0")}`, "-cp", classes, "Counter"]);
  let out = "";
  // all of its output is in once its pipes close, which can come after it exits
  const closed = new Promise((resolve) => target.once("close", resolve));
  const port = await new Promise<string>((resolve, reject) => {
    target.stdout.on("data", (d) => {
      out += d;
      const m = /address: (\d+)\n/.exec(out);
      if (m) resolve(m[1]);
    });
    target.once("exit", () => reject(new Error(`HotSpot exited before listening: ${out}`)));
  });
  const r = spawnSync(hotspot("java"), ["-cp", classes, "Attach", port, "Counter", LINE], { encoding: "utf8", timeout: 240_000, killSignal: "SIGKILL" });
  if (r.status !== 0) {
    target.kill("SIGKILL");
    throw new Error(`HotSpot's debugger failed (${r.status ?? r.signal}): ${r.stdout}${r.stderr}`);
  }
  await closed;
  return { target: out.replace(/Listening[^\n]*\n/, ""), debuggerOut: r.stdout, debuggerErr: r.stderr };
}

test("JDI in one VM debugs another VM through the JDWP agent, as on HotSpot", { timeout: TIMEOUT }, async () => {
  const ref = await onHotSpot();

  const hub = new LoopbackHub();
  const targetNet = new LoopbackNet(), debuggerNet = new LoopbackNet();
  hub.join(targetNet);
  hub.join(debuggerNet);
  const targetOut: Uint8Array[] = [];
  let listening!: () => void;
  const listened = new Promise<void>((resolve) => (listening = resolve));
  const target = runNode({
    classpath: [classes], mainClass: "Counter", jdwp: AGENT, net: targetNet,
    stdout: (b) => {
      targetOut.push(b);
      if (Buffer.concat(targetOut).includes("Listening")) listening();
    },
    stderr: (b) => targetOut.push(b),
  });
  // a target that ends before it listens fails the test at once; once it listens, its end is awaited below
  let ready = false;
  await Promise.race([listened.then(() => { ready = true; }), target.then((c) => {
    if (!ready) throw new Error(`the target exited (${c}) before listening: ${Buffer.concat(targetOut).toString("utf8")}`);
  })]);
  const debuggerOut: Uint8Array[] = [], debuggerErr: Uint8Array[] = [];
  const code = await runNode({
    classpath: [classes], mainClass: "Attach", args: ["5005", "Counter", LINE], net: debuggerNet,
    stdout: (b) => debuggerOut.push(b), stderr: (b) => debuggerErr.push(b),
  });
  assert.equal(await target, 0);
  assert.equal(code, 0);
  assert.equal(Buffer.concat(debuggerErr).toString("utf8"), ref.debuggerErr);
  assert.equal(Buffer.concat(debuggerOut).toString("utf8"), ref.debuggerOut);
  assert.equal(Buffer.concat(targetOut).toString("utf8").replace(/Listening[^\n]*\n/, ""), ref.target);
});
