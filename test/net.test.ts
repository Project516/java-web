// Sockets on the in-VM loopback backend, the only one a page has, and the
// hostName option. The same programs run on host sockets in programs.test.ts.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runNode } from "../src/node.ts";
import { LoopbackHub, LoopbackNet, Sock, ipv4Literal } from "../src/sockets.ts";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const out = join(root, "build", "test-net");
mkdirSync(out, { recursive: true });
execFileSync(hotspot("javac"), [
  "-d", out, join(root, "test", "java", "Sockets.java"), join(root, "test", "java", "SocketEdges.java"), join(root, "test", "java", "UnixSockets.java"), join(root, "test", "java", "Http.java"), join(root, "test", "net", "HostName.java"), join(root, "test", "net", "Backlog.java"),
  join(root, "test", "net", "EchoServer.java"), join(root, "test", "net", "EchoClient.java"),
]);

async function run(main: string, opts: { hostName?: string } = {}) {
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  const code = await runNode({
    classpath: [out], mainClass: main, net: new LoopbackNet(ipv4Literal(opts.hostName)), ...opts,
    stdout: (b) => stdout.push(b), stderr: (b) => stderr.push(b),
  });
  return { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
}

// Generous for a slow 2-core machine
const TIMEOUT = 10 * 60_000;

for (const main of ["Sockets", "SocketEdges", "UnixSockets", "Http", "Backlog"]) {
  test(`${main} on loopback sockets`, { timeout: TIMEOUT }, async () => {
    const ref = spawnSync(hotspot("java"), ["-cp", out, main], { encoding: "utf8", timeout: TIMEOUT });
    assert.equal(ref.error, undefined);
    const got = await run(main);
    assert.equal(got.stdout, ref.stdout);
    assert.equal(got.stderr, ref.stderr);
    assert.equal(got.code, ref.status);
  });
}

test("hostName sets the local host name", { timeout: TIMEOUT }, async () => {
  let got = await run("HostName", { hostName: "box.local" });
  assert.equal(got.stdout, "box.local 127.0.0.1\ntrue\ntrue true\n");
  assert.equal(got.stderr, "");
  assert.equal(got.code, 0);
  got = await run("HostName", { hostName: "10.10.90.200" });
  assert.equal(got.stdout, "10.10.90.200 10.10.90.200\ntrue\ntrue true\n");
  assert.equal(got.code, 0);
});

test("VMs joined by a LoopbackHub reach each other's listeners, and so does a MessagePort from outside", { timeout: TIMEOUT }, async () => {
  const hub = new LoopbackHub();
  const server = new LoopbackNet(), client = new LoopbackNet();
  hub.join(server);
  hub.join(client);
  const text = (chunks: Uint8Array[]) => Buffer.concat(chunks).toString("utf8");
  const serverOut: Uint8Array[] = [], clientOut: Uint8Array[] = [];
  const serverDone = runNode({ classpath: [out], mainClass: "EchoServer", args: ["7070"], net: server, stdout: (b) => serverOut.push(b), stderr: (b) => serverOut.push(b) });
  const clientCode = await runNode({ classpath: [out], mainClass: "EchoClient", args: ["7070"], net: client, stdout: (b) => clientOut.push(b), stderr: (b) => clientOut.push(b) });
  assert.equal(text(clientOut), "connected to 127.0.0.1:7070\nHELLO\n3145728\n");
  assert.equal(clientCode, 0);

  // the second client is page code: bytes over a MessagePort
  const ch = new MessageChannel();
  const got: unknown[] = [];
  const closed = new Promise<void>((resolve) => {
    ch.port1.onmessage = (e) => {
      // counts of bytes the server read
      if (typeof e.data === "number") return;
      got.push(e.data instanceof Uint8Array ? Buffer.from(e.data).toString("utf8") : e.data);
      if (e.data === "close") resolve();
    };
  });
  assert.equal(hub.accept(7070, ch.port2, 40000), true);
  ch.port1.postMessage(new TextEncoder().encode("page\n"));
  ch.port1.postMessage("eof");
  await closed;
  ch.port1.close();
  assert.deepEqual(got, ["accepted", "PAGE\n", "eof", "close"]);
  assert.equal(await serverDone, 0);
  assert.equal(text(serverOut), "listening\naccepted from 127.0.0.1\nclient closed\naccepted from 127.0.0.1\nclient closed\n");

  // nothing listens now
  const refused = new MessageChannel();
  const answer = new Promise((resolve) => (refused.port1.onmessage = (e) => resolve(e.data)));
  assert.equal(hub.accept(7070, refused.port2, 40001), false);
  assert.equal(await answer, "refused");
  refused.port1.close();
});

test("a LoopbackHub passes a port on to the next VM listening there, and shares only 127.0.0.1", () => {
  const hub = new LoopbackHub();
  const nets = [new LoopbackNet(), new LoopbackNet(), new LoopbackNet()];
  for (const n of nets) hub.join(n);
  const listener = (net: LoopbackNet, addr: number[]) => {
    const s = new Sock("stream");
    assert.equal(net.bind(s, { addr: Uint8Array.from(addr), port: 9000 }), 0);
    net.listen(s, 50);
    return s;
  };
  const first = listener(nets[0], [127, 0, 0, 1]);
  const second = listener(nets[1], [0, 0, 0, 0]);
  // not reachable at 127.0.0.1, so not shared
  listener(nets[2], [127, 0, 0, 2]);
  const unix = new Sock("stream");
  unix.unix = true;
  nets[2].bindUnix(unix, "/tmp/x.sock");
  nets[2].listen(unix, 50);
  const accepted = (s: Sock) => {
    const ch = new MessageChannel();
    const ok = hub.accept(9000, ch.port2, 40000);
    ch.port1.close();
    return ok && s.backlog.length === 1;
  };
  assert.equal(accepted(first), true);
  nets[0].close(first);
  assert.equal(accepted(second), true);
  nets[1].close(second);
  const ch = new MessageChannel();
  assert.equal(hub.accept(9000, ch.port2, 40000), false);
  ch.port1.close();
});

test("a stream from outside resets when Java closes it unread or never accepts it, and leaves with the VM", async () => {
  const hub = new LoopbackHub();
  const net = new LoopbackNet();
  hub.join(net);
  const l = new Sock("stream");
  net.bind(l, { addr: Uint8Array.of(127, 0, 0, 1), port: 9001 });
  net.listen(l, 50);
  // the messages a link gets until it closes or resets
  const open = () => {
    const ch = new MessageChannel();
    const got: unknown[] = [];
    const done = new Promise<unknown[]>((resolve) => {
      ch.port1.onmessage = (e) => {
        got.push(e.data);
        if (e.data === "close" || e.data === "reset" || e.data === "refused") resolve(got);
      };
    });
    return { ch, done, accepted: hub.accept(9001, ch.port2, 40000) };
  };
  const unread = open();
  assert.equal(unread.accepted, true);
  const b = l.backlog.shift()!;
  unread.ch.port1.postMessage(Uint8Array.of(1, 2, 3));
  while (b.rxBytes === 0) await new Promise((r) => setTimeout(r, 1));
  net.close(b);
  assert.deepEqual(await unread.done, ["accepted", "reset"]);
  // the other end goes without a word
  const dropped = open();
  const d = l.backlog.shift()!;
  dropped.ch.port1.close();
  while (!d.eof) await new Promise((r) => setTimeout(r, 1));
  assert.equal(d.error, 104);
  const queued = open();
  net.close(l);
  assert.deepEqual(await queued.done, ["accepted", "reset"]);
  for (const x of [unread, queued]) x.ch.port1.close();

  // a VM that exits closes its listeners, which leave the hub
  const l2 = new Sock("stream");
  net.bind(l2, { addr: Uint8Array.of(127, 0, 0, 1), port: 9001 });
  net.listen(l2, 50);
  net.closeAll();
  const gone = open();
  assert.equal(gone.accepted, false);
  assert.deepEqual(await gone.done, ["refused"]);
  gone.ch.port1.close();
});
