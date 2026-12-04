// The JDWP agent (-agentlib:jdwp): HotSpot's jdb attaches to test/jdwp/Target.java and
// Wait.java on java-web and on HotSpot, runs the same commands, and the sessions must match.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const classes = join(root, "build", "test-jdwp");
const source = join(root, "test", "jdwp", "Target.java");
mkdirSync(classes, { recursive: true });
execFileSync(hotspot("javac"), ["-g", "-d", classes, source, join(root, "test", "jdwp", "Wait.java")]);

const lines = readFileSync(source, "utf8").split("\n");
// the line of the first occurrence of text
const line = (text: string) => lines.findIndex((l) => l.includes(text)) + 1;

const TIMEOUT = 10 * 60_000;
// a command's output is complete once jdb prints its prompt and then stays quiet
const QUIET = 600;

// what the target's agent and jdb print, with what differs between runs and VMs removed
function normalize(text: string): string[] {
  const ids = new Map<string, string>();
  const id = (s: string) => {
    if (!ids.has(s)) ids.set(s, `#${ids.size + 1}`);
    return ids.get(s)!;
  };
  return text
    .replace(/\r/g, "")
    .replace(/(?:^|(?<=: ))(?:> |[\w-]+\[\d+\] )+/gm, "")
    .replace(/\(id=(\d+)\)/g, (_, n) => `(id=${id(n)})`)
    .replace(/\)(\d+) /g, (_, n) => `)${id(n)} `)
    .replace(/0x[0-9a-f]+|@[0-9a-f]{4,}/g, "@N")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l !== "");
}

type Vm = "hotspot" | "java-web";

const alive = new Set<ChildProcess>();
const stopAll = () => {
  for (const p of alive) p.kill("SIGKILL");
  alive.clear();
};
process.once("exit", stopAll);

// The program under the agent. port() resolves to the address of each Listening line in turn.
function launch(vm: Vm, main: string, suspend: boolean) {
  const agent = `-agentlib:jdwp=transport=dt_socket,server=y,suspend=${suspend ? "y" : "n"},address=127.0.0.1:0`;
  const args = [agent, "-cp", classes, main];
  const process = vm === "hotspot"
    ? spawn(hotspot("java"), ["-XX:ActiveProcessorCount=2", ...args])
    : spawn(globalThis.process.execPath, ["--max-old-space-size=1536", join(root, "src", "node.ts"), ...args]);
  alive.add(process);
  let seen = "", taken = 0, exited = false;
  const waiting: { resolve: (port: number) => void; reject: (e: Error) => void }[] = [];
  const ports: number[] = [];
  process.stdout!.on("data", (d: Buffer) => {
    seen += d;
    for (const m of [...seen.matchAll(/address: (\d+)/g)].slice(ports.length)) ports.push(Number(m[1]));
    while (waiting.length && taken < ports.length) waiting.shift()!.resolve(ports[taken++]);
  });
  // a program that exits without listening fails the test at once
  const gone = () => new Error(`${vm} exited before listening: ${seen}`);
  process.once("exit", () => {
    exited = true;
    for (const w of waiting.splice(0)) w.reject(gone());
  });
  return {
    process,
    port: () => new Promise<number>((resolve, reject) => {
      if (taken < ports.length) resolve(ports[taken++]);
      else if (exited) reject(gone());
      else waiting.push({ resolve, reject });
    }),
  };
}

// commands that let the program run, so their output ends when it stops again or ends
const RESUMES = /^(cont|run|step|next|stepi|step up)$/;
const STOPPED = /Breakpoint hit|Step completed|Exception occurred|The application exited/;

const PROMPT = /(?:^|\n)(?:(?:> )+|(?:[\w-]+\[\d+\] )+)$|The application exited\n*$/;

// A jdb attached to a port.
class Jdb {
  readonly process: ChildProcess;
  private text = "";
  private mark = 0;
  private done = false;
  constructor(port: number) {
    this.process = spawn(hotspot("jdb"), ["-attach", `127.0.0.1:${port}`]);
    alive.add(this.process);
    this.process.stdout!.on("data", (d) => (this.text += d));
    this.process.once("exit", () => (this.done = true));
  }
  // what jdb printed since the last call, once it has printed its prompt and then stayed
  // quiet; with stop, also once the program stopped again or exited
  settle(stop = false): Promise<string[]> {
    return new Promise((resolve) => {
      let last = Date.now(), len = -1;
      const started = Date.now();
      const finish = (suffix = "") => {
        clearInterval(timer);
        const out = this.text.slice(this.mark) + suffix;
        this.mark = this.text.length;
        resolve(normalize(out));
      };
      const timer = setInterval(() => {
        if (this.text.length !== len) {
          len = this.text.length;
          last = Date.now();
          return;
        }
        const quiet = Date.now() - last > QUIET;
        const since = this.text.slice(this.mark);
        const stopped = !stop || STOPPED.test(since);
        if (quiet && ((stopped && PROMPT.test(since)) || this.done)) finish();
        else if (Date.now() - started > 60_000) finish("\n<no prompt>");
      }, 50);
    });
  }
  async say(command: string, stop: boolean): Promise<string[]> {
    this.process.stdin!.write(command + "\n");
    return this.settle(stop);
  }
  end() {
    this.process.stdin!.end();
    this.process.kill("SIGKILL");
  }
}

// Runs the commands one at a time and returns the output of each, with the attach first.
async function converse(jdb: Jdb, script: Script): Promise<string[][]> {
  const out: string[][] = [await jdb.settle()];
  for (const [c, , stop] of script) {
    out.push(await jdb.say(c, stop ?? RESUMES.test(c)));
    const last = out[out.length - 1].join("\n");
    if (last.includes("<no prompt>") || last.includes("The application exited")) break;
  }
  return out;
}

// the thread list also names VM threads, and pads its columns to the longest name
// and main may or may not have reached join(), so states are left out
const ours = (out: string[]) => out.filter((l) => /\b(main|worker)\b/.test(l)).map((l) => l.trim().split(/\s+/).slice(0, 2).join(" ").replace(/\)#\d+/, ")#"));

// a command, what to compare of its output, and whether its output ends with a stop
// (by default, when the command lets the program run)
type Script = [string, ((out: string[]) => string[])?, boolean?][];

const sorted = (out: string[]) => [...out].sort();

const debugTarget: Script = [
  [`stop at Target:${line("counter = sum(4)")}`],
  ["cont"],
  ["locals"],
  ["print str"],
  ["print str.length()"],
  ["print arr"],
  ["dump arr"],
  ["print arr[1]"],
  ["print b + s + i"],
  ["print l * 2"],
  ["print f"],
  ["print d"],
  ["print z"],
  ["print c"],
  ["print obj"],
  ["dump obj"],
  ["print obj.x"],
  ["print obj.name"],
  ["print obj.data[1]"],
  ["set i = 9"],
  ["print i"],
  ["set obj.x = 70"],
  ["print obj.x"],
  ["class Target"],
  ["methods Target", sorted],
  ["fields Target"],
  ["step"],
  ["where"],
  ["locals"],
  ["stepi"],
  ["next"],
  ["next"],
  ["next"],
  ["step up"],
  ["print counter"],
  ["next"],
  ["stop in Target.twice"],
  ["cont"],
  ["where"],
  ["up"],
  ["down"],
  ["print v"],
  ["print this.x"],
  ["clear Target.twice"],
  ["eval this.twice(5)"],
  ["next"],
  ["next"],
  ["eval Target.sum(3)"],
  ["eval new Target().name"],
  ["catch IllegalStateException"],
  ["stop in Target.lambda$main$0"],
  ["cont"],
  ["where"],
  ["up"],
  ["locals"],
  ["cont"],
  ["where"],
  ["threads", ours],
  ["cont"],
  ["where"],
  ["cont"],
];

// attached while the program runs: stops at a breakpoint, leaves, and attaches again
const attachToRunning: [Script, Script] = [
  [
    ["stop in Wait.tick", undefined, true],
    ["where"],
    ["print Wait.counter > 0"],
    ["next"],
    ["clear Wait.tick"],
    ["stop in Wait.step"],
    ["cont"],
    ["where"],
    ["clear Wait.step"],
    ["cont", undefined, false],
    ["quit"],
  ],
  [
    ["stop in Wait.tick", undefined, true],
    ["where"],
    ["locals"],
    ["clear Wait.tick"],
    ["cont", undefined, false],
    ["quit"],
  ],
];

test("jdb sees the same on java-web as on HotSpot", { timeout: TIMEOUT }, async () => {
  const names = ["(attach)", ...debugTarget.map(([c]) => c)];
  const filters = [undefined, ...debugTarget.map(([, f]) => f)];
  const view = (out: string[][]) => names.map((command, i) => ({ command, out: out[i] ? (filters[i] ?? ((o: string[]) => o))(out[i]) : ["<none>"] }));
  const session = async (vm: Vm) => {
    const target = launch(vm, "Target", true);
    try {
      const jdb = new Jdb(await target.port());
      try {
        return await converse(jdb, debugTarget);
      } finally {
        jdb.end();
      }
    } finally {
      target.process.kill("SIGKILL");
    }
  };
  // each session waits on jdb's output most of the time, so both run at once
  const [hotspotOut, ours] = await Promise.all([session("hotspot"), session("java-web")]);
  const results: Record<Vm, string[][]> = { hotspot: hotspotOut, "java-web": ours };
  // JDWP_TRANSCRIPTS=dir keeps both transcripts, to diff them
  const keep = process.env.JDWP_TRANSCRIPTS;
  if (keep) {
    mkdirSync(keep, { recursive: true });
    for (const vm of ["hotspot", "java-web"] as const) {
      writeFileSync(join(keep, `${vm}.txt`), results[vm].map((o, i) => `=== ${names[i]}\n${o.join("\n")}\n`).join(""));
    }
  }
  assert.deepEqual(view(results["java-web"]), view(results.hotspot));
});

test("jdb attaches to a running program, leaves, and attaches again", { timeout: TIMEOUT }, async () => {
  const session = async (vm: Vm) => {
    const target = launch(vm, "Wait", false);
    try {
      const first = new Jdb(await target.port());
      const a = await converse(first, attachToRunning[0]);
      first.end();
      // the VM runs on, and listens again
      const second = new Jdb(await target.port());
      const b = await converse(second, attachToRunning[1]);
      second.end();
      return [...a, ["(second attach)"], ...b];
    } finally {
      target.process.kill("SIGKILL");
    }
  };
  const [hotspotOut, ours] = await Promise.all([session("hotspot"), session("java-web")]);
  assert.deepEqual(ours, hotspotOut);
});

test("agent options that fail, fail as on HotSpot", { timeout: TIMEOUT }, () => {
  const specs = [
    "foo",
    "transport=dt_socket,server=y,suspend=maybe",
    "address=5005",
    "transport=dt_socket",
    "transport=dt_socket,server=n",
    "transport=dt_socket,server=y,address=x",
    "transport=dt_socket,server=y,address=",
    "transport=dt_socket,server=y,suspend=",
    "transport=,server=y",
    "transport=dt_socket,server=n,address=127.0.0.1:1",
    "transport=dt_shmem,server=y,address=a",
  ];
  const run = (vm: Vm, spec: string) => {
    const args = [`-agentlib:jdwp=${spec}`, "-cp", classes, "Target"];
    const r = vm === "hotspot"
      ? spawnSync(hotspot("java"), ["-XX:ActiveProcessorCount=2", ...args], { encoding: "utf8", timeout: 120_000 })
      : spawnSync(process.execPath, ["--max-old-space-size=1536", join(root, "src", "node.ts"), ...args], { encoding: "utf8", timeout: 120_000 });
    // HotSpot aborts on a missing transport library and prints its native stack to stdout
    const missing = /^transport=(?!dt_socket)/.test(spec);
    const stdout = vm === "hotspot" && missing ? "" : r.stdout;
    return { spec, stdout, stderr: r.stderr, status: missing ? 2 : r.status };
  };
  for (const spec of specs) assert.deepEqual(run("java-web", spec), run("hotspot", spec));
});

// ---- the wire protocol without jdb: commands jdb does not send ----------------

class Pack {
  private parts: number[] = [];
  u1(v: number) { this.parts.push(v & 255); return this; }
  u4(v: number) { this.parts.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); return this; }
  u8(v: bigint | number) {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(v));
    this.parts.push(...b);
    return this;
  }
  str(s: string) {
    const b = Buffer.from(s, "utf8");
    return this.u4(b.length).raw(b);
  }
  raw(b: Uint8Array) { this.parts.push(...b); return this; }
  bytes() { return Buffer.from(this.parts); }
}

class Read {
  private pos = 0;
  private buf: Buffer;
  constructor(buf: Buffer) {
    this.buf = buf;
  }
  u1() { return this.buf[this.pos++]; }
  u4() { const v = this.buf.readUInt32BE(this.pos); this.pos += 4; return v; }
  i4() { const v = this.buf.readInt32BE(this.pos); this.pos += 4; return v; }
  u8() { const v = this.buf.readBigUInt64BE(this.pos); this.pos += 8; return v; }
  str() { const n = this.u4(); const s = this.buf.toString("utf8", this.pos, this.pos + n); this.pos += n; return s; }
  get done() { return this.pos >= this.buf.length; }
}

// A debugger written for the test: commands in, replies and events out.
class Wire {
  private socket!: net.Socket;
  private inbuf = Buffer.alloc(0);
  private nextId = 1;
  private replies = new Map<number, (r: { error: number; data: Buffer }) => void>();
  private events: Buffer[] = [];
  private eventWaiters: ((e: Buffer) => void)[] = [];
  private shake!: () => void;

  async connect(port: number) {
    this.socket = net.connect(port, "127.0.0.1");
    const shaken = new Promise<void>((r) => (this.shake = r));
    this.socket.on("data", (d: Buffer) => this.onData(d));
    this.socket.write("JDWP-Handshake");
    await shaken;
  }

  private onData(d: Buffer) {
    this.inbuf = Buffer.concat([this.inbuf, d]);
    if (this.shake && this.inbuf.length >= 14) {
      this.inbuf = this.inbuf.subarray(14);
      this.shake();
      this.shake = undefined as never;
    }
    while (this.inbuf.length >= 11 && !this.shake) {
      const len = this.inbuf.readUInt32BE(0);
      if (this.inbuf.length < len) return;
      const id = this.inbuf.readUInt32BE(4), flags = this.inbuf[8];
      const body = this.inbuf.subarray(11, len);
      if (flags & 0x80) this.replies.get(id)!({ error: this.inbuf.readUInt16BE(9), data: Buffer.from(body) });
      else {
        const e = Buffer.from(body);
        const w = this.eventWaiters.shift();
        if (w) w(e);
        else this.events.push(e);
      }
      this.inbuf = this.inbuf.subarray(len);
    }
  }

  // sends a command, and returns its reply
  send(set: number, cmd: number, data: Pack = new Pack()): Promise<{ error: number; data: Buffer }> {
    const body = data.bytes();
    const id = this.nextId++;
    const head = Buffer.alloc(11);
    head.writeUInt32BE(11 + body.length, 0);
    head.writeUInt32BE(id, 4);
    head[9] = set;
    head[10] = cmd;
    return new Promise((resolve) => {
      this.replies.set(id, resolve);
      this.socket.write(Buffer.concat([head, body]));
    });
  }

  // a command that must succeed, read from its start
  async ok(set: number, cmd: number, data?: Pack): Promise<Read> {
    const r = await this.send(set, cmd, data);
    assert.equal(r.error, 0, `command ${set}/${cmd} failed with ${r.error}`);
    return new Read(r.data);
  }

  event(): Promise<Buffer> {
    const e = this.events.shift();
    return e ? Promise.resolve(e) : new Promise((r) => this.eventWaiters.push(r));
  }

  close() { this.socket.destroy(); }
}

test("the commands jdb does not send work on the wire", { timeout: TIMEOUT }, async () => {
  const target = launch("java-web", "Target", true);
  const w = new Wire();
  try {
    await w.connect(await target.port());
    // VM_START, with all threads suspended
    const start = new Read(await w.event());
    assert.deepEqual([start.u1(), start.u4(), start.u1(), start.u4()], [2, 1, 90, 0]);
    const mainThread = start.u8();

    let r = await w.ok(1, 7);
    assert.deepEqual([r.u4(), r.u4(), r.u4(), r.u4(), r.u4()], [8, 8, 8, 8, 8]);
    r = await w.ok(1, 1);
    assert.match(r.str(), /^Java Debug Wire Protocol \(Reference Implementation\) version 25\.0/);
    assert.equal(r.u4(), 25);
    assert.equal((await w.send(1, 21)).error, 99);
    assert.equal((await w.send(1, 18)).error, 99);
    assert.equal((await w.send(2, 16, new Pack().u8(0))).error, 99);
    assert.equal((await w.send(2, 1, new Pack().u8(0))).error, 21);

    // threads
    r = await w.ok(11, 1, new Pack().u8(mainThread));
    assert.equal(r.str(), "main");
    r = await w.ok(11, 4, new Pack().u8(mainThread));
    assert.deepEqual([r.u4(), r.u4()], [1, 1]);
    r = await w.ok(11, 5, new Pack().u8(mainThread));
    const group = r.u8();
    assert.equal((await w.ok(12, 1, new Pack().u8(group))).str(), "main");
    const system = (await w.ok(12, 2, new Pack().u8(group))).u8();
    assert.equal((await w.ok(12, 1, new Pack().u8(system))).str(), "system");
    r = await w.ok(1, 5);
    assert.deepEqual([r.u4(), r.u8()], [1, system]);
    r = await w.ok(12, 3, new Pack().u8(group));
    assert.equal(r.u4(), 1);
    assert.equal(r.u8(), mainThread);
    assert.equal((await w.ok(11, 12, new Pack().u8(mainThread))).u4(), 1);

    // a class by its signature
    const find = async (sig: string) => {
      const found = await w.ok(1, 2, new Pack().str(sig));
      return found.u4() === 0 ? null : { tag: found.u1(), id: found.u8(), status: found.u4() };
    };
    const string = (await find("Ljava/lang/String;"))!;
    assert.equal(string.status, 7);
    assert.equal((await w.ok(2, 1, new Pack().u8(string.id))).str(), "Ljava/lang/String;");
    r = await w.ok(2, 13, new Pack().u8(string.id));
    assert.deepEqual([r.str(), r.str().includes("Comparable")], ["Ljava/lang/String;", true]);
    assert.equal((await w.ok(2, 7, new Pack().u8(string.id))).str(), "String.java");
    assert.equal((await w.ok(2, 2, new Pack().u8(string.id))).u8(), 0n);
    assert.equal((await w.send(2, 12, new Pack().u8(string.id))).error, 101);
    r = await w.ok(2, 4, new Pack().u8(string.id));
    const fields = Array.from({ length: r.u4() }, () => (r.u8(), { name: r.str(), sig: r.str(), mods: r.u4() }));
    assert.ok(fields.some((f) => f.name === "value" && f.sig === "[B" && f.mods === 0x12));
    r = await w.ok(2, 5, new Pack().u8(string.id));
    const methods = Array.from({ length: r.u4() }, () => (r.u8(), { name: r.str(), sig: r.str(), mods: r.u4() }));
    assert.ok(methods.some((m) => m.name === "length" && m.sig === "()I"));
    assert.equal((await find("LTarget;")), null);
    assert.ok(await find("[I"));

    // stop when Target is prepared, then at the start of main
    r = await w.ok(15, 1, new Pack().u1(8).u1(2).u4(1).u1(5).str("Target"));
    r.u4();
    await w.ok(1, 9);
    const prepared = new Read(await w.event());
    assert.deepEqual([prepared.u1(), prepared.u4(), prepared.u1()], [2, 1, 8]);
    prepared.u4();
    assert.equal(prepared.u8(), mainThread);
    prepared.u1();
    const target_ = prepared.u8();
    assert.equal(prepared.str(), "LTarget;");
    r = await w.ok(2, 5, new Pack().u8(target_));
    const own = Array.from({ length: r.u4() }, () => ({ id: r.u8(), name: r.str(), sig: r.str(), mods: r.u4() }));
    const method = (name: string) => own.find((m) => m.name === name)!;
    assert.ok(["<init>", "twice", "sum", "fail", "main", "lambda$main$0"].every((n) => own.some((m) => m.name === n)));
    const sum = method("sum");
    assert.equal(sum.mods, 0x8);
    r = await w.ok(6, 3, new Pack().u8(target_).u8(sum.id));
    assert.ok(r.u4() > 10);
    assert.equal(r.u1(), 0x03);
    r = await w.ok(6, 2, new Pack().u8(target_).u8(sum.id));
    assert.equal(r.u4(), 1);
    const slots = Array.from({ length: r.u4() }, () => (r.u8(), { name: r.str(), sig: r.str(), length: r.u4(), slot: r.u4() }));
    assert.deepEqual(slots.map((s) => `${s.name}:${s.sig}:${s.slot}`).sort(), ["i:I:2", "n:I:0", "total:I:1"]);
    const main = method("main");
    r = await w.ok(6, 1, new Pack().u8(target_).u8(main.id));
    assert.deepEqual([r.u8(), r.u8() > 10n, r.u4() > 10], [0n, true, true]);
    const entryPc = r.u8();
    assert.equal(r.u4(), line("byte b = 1"));
    await w.ok(15, 1, new Pack().u1(2).u1(2).u4(1).u1(7).u1(1).u8(target_).u8(main.id).u8(entryPc));
    await w.ok(1, 9);
    const hit = new Read(await w.event());
    assert.deepEqual([hit.u1(), hit.u4(), hit.u1()], [2, 1, 2]);
    hit.u4();
    assert.equal(hit.u8(), mainThread);
    // the frame, and its argument
    r = await w.ok(11, 6, new Pack().u8(mainThread).u4(0).u4(-1));
    assert.equal(r.u4(), 1);
    const frame = r.u8();
    r = await w.ok(16, 1, new Pack().u8(mainThread).u8(frame).u4(1).u4(0).u1(0x4c));
    assert.equal(r.u4(), 1);
    assert.equal(r.u1(), 0x5b);
    const args = r.u8();
    assert.equal((await w.ok(13, 1, new Pack().u8(args))).u4(), 0);
    r = await w.ok(16, 3, new Pack().u8(mainThread).u8(frame));
    assert.deepEqual([r.u1(), r.u8()], [0x4c, 0n]);
    r = await w.ok(9, 1, new Pack().u8(args));
    assert.deepEqual([r.u1()], [3]);

    // a static field, set and read, and a method called in the stopped thread
    r = await w.ok(2, 4, new Pack().u8(target_));
    const own2 = Array.from({ length: r.u4() }, () => ({ id: r.u8(), name: r.str() , sig: r.str(), mods: r.u4() }));
    const counter = own2.find((f) => f.name === "counter")!;
    r = await w.ok(2, 6, new Pack().u8(target_).u4(1).u8(counter.id));
    assert.deepEqual([r.u4(), r.u1(), r.u4()], [1, 0x49, 0]);
    await w.ok(3, 2, new Pack().u8(target_).u4(1).u8(counter.id).u4(5));
    r = await w.ok(2, 6, new Pack().u8(target_).u4(1).u8(counter.id));
    assert.deepEqual([r.u4(), r.u1(), r.u4()], [1, 0x49, 5]);
    r = await w.ok(3, 3, new Pack().u8(target_).u8(mainThread).u8(sum.id).u4(1).u1(0x49).u4(4).u4(0));
    assert.deepEqual([r.u1(), r.u4(), r.u1(), r.u8()], [0x49, 6, 0x4c, 0n]);
    // a thrown exception comes back as the exception
    const fail = method("fail");
    r = await w.ok(3, 3, new Pack().u8(target_).u8(mainThread).u8(fail.id).u4(1).u1(0x49).u4(0).u4(0));
    assert.deepEqual([r.u1()], [0x56]);
    assert.equal(r.u1(), 0x4c);
    const thrown = r.u8();
    assert.ok(thrown !== 0n);
    assert.equal((await w.send(3, 3, new Pack().u8(target_).u8(0xdeadn).u8(sum.id).u4(1).u1(0x49).u4(1).u4(0))).error, 20);

    // strings, class objects, loaders
    const created = (await w.ok(1, 11, new Pack().str("héllo"))).u8();
    assert.equal((await w.ok(10, 1, new Pack().u8(created))).str(), "héllo");
    const mirror = (await w.ok(2, 11, new Pack().u8(target_))).u8();
    r = await w.ok(17, 1, new Pack().u8(mirror));
    assert.deepEqual([r.u1(), r.u8()], [1, target_]);
    const loader = (await w.ok(2, 2, new Pack().u8(target_))).u8();
    assert.ok(loader !== 0n);
    r = await w.ok(14, 1, new Pack().u8(loader));
    const seen = Array.from({ length: r.u4() }, () => (r.u1(), r.u8()));
    assert.ok(seen.includes(target_));
    r = await w.ok(2, 19, new Pack().u8(target_));
    const module = r.u8();
    assert.equal(r.done, true);
    r = await w.ok(18, 1, new Pack().u8(module));
    assert.equal(r.str(), "");

    // arrays
    const ints = (await find("[I"))!;
    r = await w.ok(4, 1, new Pack().u8(ints.id).u4(3));
    assert.equal(r.u1(), 0x5b);
    const array = r.u8();
    await w.ok(13, 3, new Pack().u8(array).u4(1).u4(2).u4(7).u4(8));
    r = await w.ok(13, 2, new Pack().u8(array).u4(0).u4(3));
    assert.deepEqual([r.u1(), r.u4(), r.u4(), r.u4(), r.u4()], [0x49, 3, 0, 7, 8]);
    assert.equal((await w.send(13, 2, new Pack().u8(array).u4(2).u4(5))).error, 504);

    // all threads, then a single one
    await w.ok(1, 8);
    assert.equal((await w.ok(11, 12, new Pack().u8(mainThread))).u4(), 2);
    await w.ok(1, 9);
    await w.ok(11, 3, new Pack().u8(mainThread));
    assert.equal((await w.ok(11, 12, new Pack().u8(mainThread))).u4(), 0);
    assert.equal((await w.send(11, 6, new Pack().u8(mainThread).u4(0).u4(-1))).error, 13);
    await w.ok(1, 6);
  } finally {
    w.close();
    target.process.kill("SIGKILL");
  }
});
