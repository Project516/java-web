// JDI in one VM debugging another VM through the JDWP agent. A debugger program in test/jdi
// attaches to a debuggee there; both run on java-web in one process, sharing a loopback as VMs
// in one browser worker do, and the session must match the same pair on HotSpot. Sessions that
// IDE debuggers drive run with the JDK's JDI and with Eclipse JDT's, which java-debug uses.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runNode } from "../src/node.ts";
import { LoopbackHub, LoopbackNet } from "../src/sockets.ts";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const src = join(root, "test", "jdi");
const classes = join(root, "build", "test-jdi");
mkdirSync(classes, { recursive: true });
execFileSync(hotspot("javac"), ["-g", "-d", classes, ...readdirSync(src).filter((f) => f.endsWith(".java")).map((f) => join(src, f))]);

// new versions of Hot for the hot code replace session, each in a directory of its own
const versions = join(root, "build", "test-jdi-hot");
const HOT = readFileSync(join(src, "Hot.java"), "utf8");
for (const [version, edit] of Object.entries({
  field: (s: string) => s.replace("public class Hot {", "public class Hot {\n  static int added;"),
  method: (s: string) => s.replace("public class Hot {", "public class Hot {\n  static int added() { return 0; }"),
  body: (s: string) => s.replace("n + 1", "n * 10"),
  both: (s: string) => s.replace("n + 1", "n * 100").replace("return value(n);", "return value(n) + 1000;"),
})) {
  const dir = join(versions, version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Hot.java"), edit(HOT));
  execFileSync(hotspot("javac"), ["-g", "-d", dir, join(dir, "Hot.java")]);
}

const TIMEOUT = 10 * 60_000;
const AGENT = "transport=dt_socket,server=y,suspend=y,address=127.0.0.1:5005";

// Eclipse JDT's JDI, from the bundle that ships it, and the OSGi classes it loads
const ECLIPSE = "org/eclipse/jdt/org.eclipse.jdt.debug/3.26.0/org.eclipse.jdt.debug-3.26.0.jar";
const ECLIPSE_SHA1 = "25ec54c20463a754f23ed5eb801b8fb9250814ef";
async function eclipseJdi(): Promise<string[]> {
  const dir = join(root, "build", "eclipse-jdi");
  const jar = join(dir, "jdimodel.jar"), osgi = join(dir, "osgi");
  if (!existsSync(jar)) {
    mkdirSync(dir, { recursive: true });
    let res = await fetch(`https://repo1.maven.org/maven2/${ECLIPSE}`);
    if (!res.ok) res = await fetch(`https://repo1.maven.org/maven2/${ECLIPSE}`);
    if (!res.ok) throw new Error(`${res.status} fetching ${ECLIPSE}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const sum = createHash("sha1").update(bytes).digest("hex");
    if (sum !== ECLIPSE_SHA1) throw new Error(`${ECLIPSE}: sha1 ${sum}, expected ${ECLIPSE_SHA1}`);
    writeFileSync(join(dir, "bundle.jar"), bytes);
    execFileSync(hotspot("jar"), ["xf", "bundle.jar", "jdimodel.jar"], { cwd: dir });
  }
  const stubs = join(src, "osgi");
  execFileSync(hotspot("javac"), ["-d", osgi, ...readdirSync(stubs).map((f) => join(stubs, f))]);
  return [jar, osgi];
}

interface Session { target: string; debuggerOut: string; debuggerErr: string }

// The debuggee with HotSpot's JDWP agent, then the debugger in a second process
async function onHotSpot(debuggee: string, client: string, args: (port: string) => string[], cp: string[]): Promise<Session> {
  const target = spawn(hotspot("java"), [`-agentlib:jdwp=${AGENT.replace(":5005", ":0")}`, "-cp", classes, debuggee]);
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
  const r = spawnSync(hotspot("java"), ["-cp", cp.join(":"), client, ...args(port)], { encoding: "utf8", timeout: 240_000, killSignal: "SIGKILL" });
  if (r.status !== 0) {
    target.kill("SIGKILL");
    throw new Error(`HotSpot's debugger failed (${r.status ?? r.signal}): ${r.stdout}${r.stderr}`);
  }
  await closed;
  return { target: out.replace(/Listening[^\n]*\n/, ""), debuggerOut: r.stdout, debuggerErr: r.stderr };
}

async function onJavaWeb(debuggee: string, client: string, args: (port: string) => string[], cp: string[]): Promise<Session> {
  const hub = new LoopbackHub();
  const targetNet = new LoopbackNet(), debuggerNet = new LoopbackNet();
  hub.join(targetNet);
  hub.join(debuggerNet);
  const targetOut: Uint8Array[] = [];
  let listening!: () => void;
  const listened = new Promise<void>((resolve) => (listening = resolve));
  const target = runNode({
    classpath: [classes], mainClass: debuggee, jdwp: AGENT, net: targetNet,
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
    classpath: cp, mainClass: client, args: args("5005"), net: debuggerNet,
    stdout: (b) => debuggerOut.push(b), stderr: (b) => debuggerErr.push(b),
  });
  assert.equal(await target, 0);
  assert.equal(code, 0, Buffer.concat(debuggerErr).toString("utf8"));
  const text = (chunks: Uint8Array[]) => Buffer.concat(chunks).toString("utf8");
  return { target: text(targetOut).replace(/Listening[^\n]*\n/, ""), debuggerOut: text(debuggerOut), debuggerErr: text(debuggerErr) };
}

async function sameAsHotSpot(debuggee: string, client: string, args: (port: string) => string[], cp = [classes]) {
  const ref = await onHotSpot(debuggee, client, args, cp);
  const got = await onJavaWeb(debuggee, client, args, cp);
  assert.equal(got.debuggerErr, ref.debuggerErr);
  assert.equal(got.debuggerOut, ref.debuggerOut);
  assert.equal(got.target, ref.target);
}

// Attach stops Counter at a line, reads its locals, steps and calls a method
test("JDI in one VM debugs another VM through the JDWP agent, as on HotSpot", { timeout: TIMEOUT }, async () => {
  // the line of Counter the debugger stops at: `int sq = square(i);`
  await sameAsHotSpot("Counter", "Attach", (port) => [port, "Counter", "11"]);
});

for (const jdi of ["jdk", "eclipse"]) {
  const cp = async () => (jdi === "eclipse" ? [classes, ...(await eclipseJdi())] : [classes]);

  test(`data breakpoints as java-debug sets them, with the ${jdi} JDI, as on HotSpot`, { timeout: TIMEOUT }, async () => {
    await sameAsHotSpot("Points", "Watch", (port) => [jdi, port], await cp());
  });

  test(`restart frame as java-debug does it, with the ${jdi} JDI, as on HotSpot`, { timeout: TIMEOUT }, async () => {
    await sameAsHotSpot("Frames", "Restart", (port) => [jdi, port], await cp());
  });

  test(`hot code replace as java-debug does it, with the ${jdi} JDI, as on HotSpot`, { timeout: TIMEOUT }, async () => {
    await sameAsHotSpot("Hot", "Hcr", (port) => [jdi, port, versions], await cp());
  });
}
