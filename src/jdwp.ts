// A JDWP agent, as HotSpot's libjdwp is for JVMTI: it serves a debugger over a
// socket (transport dt_socket, server mode) on the hooks of src/debug.ts. Ids
// are 8 bytes. A debugger attaches to one session at a time.

import { className, decodeMutf8, encodeMutf8, utf8 } from "./classfile.ts";
import type { ClassFile } from "./classfile.ts";
import { Debugger, OPAQUE_FRAME } from "./debug.ts";
import { checkRedefinition, isObsolete, latest } from "./redefine.ts";
import type { DebugEvents } from "./debug.ts";
import type { JVM } from "./jvm.ts";
import { sourceFile } from "./natives/util.ts";
import { ACC_ABSTRACT, ERRONEOUS, INITIALIZED, JArray, LINKED, dataOf } from "./runtime.ts";
import type { JClass, JField, JMethod, JObject } from "./runtime.ts";
import { Sock } from "./sockets.ts";
import { Frame, JThread, JavaThrow, RUNNABLE, TERMINATED } from "./thread.ts";
import type { AnyFrame, NativeGen } from "./thread.ts";

// ---- options ----------------------------------------------------------------

interface JdwpOptions {
  server: boolean;
  suspend: boolean;
  address: string;
}

// The agent could not start; message is what HotSpot prints, exit its exit code.
export class JdwpOptionError extends Error {
  readonly exit: number;
  constructor(message: string, exit: number) {
    super(message);
    this.exit = exit;
  }
}

const LIB = "-agentlib:jdwp";
const BOOLEAN_KEYS = new Set(["pause", "datadump", "coredump", "errorexit", "suspend", "server", "strict", "quiet", "onuncaught", "mutf8", "stdalloc"]);
const VALUE_KEYS = new Set(["launch", "onthrow", "logfile", "logflags", "debugflags", "includevirtualthreads", "assert"]);

// The text after -agentlib:jdwp= as libjdwp's parseOptions reads it.
export function parseJdwp(spec: string): JdwpOptions {
  const bad = (msg: string) => new JdwpOptionError(`ERROR: JDWP ${msg}: ${LIB}=${spec}`, 1);
  const syntax = () => bad("option syntax error");
  let transports = 0, transport = "", address: string | null = null;
  let server = false, suspend = true;
  for (const part of spec === "" ? [] : spec.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) throw syntax();
    const key = part.slice(0, eq), value = part.slice(eq + 1);
    // an empty transport is a transport HotSpot cannot find, any other empty value bad syntax
    if (value === "" && key !== "transport") throw syntax();
    if (key === "transport") {
      transports++;
      transport = value;
      address = null;
    } else if (key === "address" || key === "allow" || key === "timeout") {
      if (transports === 0) throw bad(`${key} specified without transport`);
      if (key === "address") address = value;
    } else if (key === "exitpause" || key === "precrash") throw bad(`The ${key} option removed, use -XX:OnError`);
    else if (BOOLEAN_KEYS.has(key)) {
      if (value !== "y" && value !== "n") throw syntax();
      if (key === "suspend") suspend = value === "y";
      else if (key === "server") server = value === "y";
    } else if (VALUE_KEYS.has(key)) {
      if (key === "assert" && !["y", "n", "fatal"].includes(value)) throw syntax();
    } else throw syntax();
  }
  if (transports === 0) throw bad("no transport specified");
  if (transports > 1) throw bad("multiple transports are not supported in this release");
  if (!server && address === null) {
    throw new JdwpOptionError(`ERROR: JDWP Non-server transport ${transport} must have a connection address specified through the 'address=' option\nERROR: JDWP invalid option: ${LIB}=${spec}`, 1);
  }
  if (transport !== "dt_socket") {
    throw new JdwpOptionError(`ERROR: transport library not found: ${transport}\nERROR: JDWP Transport ${transport} failed to initialize, TRANSPORT_LOAD(509)\n${noTransports(196, "TRANSPORT_LOAD")}`, 2);
  }
  return { server, suspend, address: address ?? "" };
}

const noTransports = (code: number, name: string) =>
  `JDWP exit error AGENT_ERROR_${name}(${code}): No transports initialized [src/jdk.jdwp.agent/share/native/libjdwp/debugInit.c:697]`;

const initFailed = (detail: string) =>
  new JdwpOptionError(`ERROR: transport error ${detail}\nERROR: JDWP Transport dt_socket failed to initialize, TRANSPORT_INIT(510)\n${noTransports(197, "TRANSPORT_INIT")}`, 2);

// ---- protocol constants -------------------------------------------------------

const E = {
  NONE: 0, INVALID_THREAD: 10, INVALID_THREAD_GROUP: 11, THREAD_NOT_SUSPENDED: 13, INVALID_OBJECT: 20, INVALID_CLASS: 21,
  CLASS_NOT_PREPARED: 22, INVALID_METHODID: 23, INVALID_LOCATION: 24, INVALID_FIELDID: 25, INVALID_FRAMEID: 30,
  OPAQUE_FRAME, TYPE_MISMATCH: 34, INVALID_SLOT: 35, NOT_IMPLEMENTED: 99, NULL_POINTER: 100, ABSENT_INFORMATION: 101,
  INVALID_EVENT_TYPE: 102, ILLEGAL_ARGUMENT: 103, VM_DEAD: 112, INTERNAL: 113, INVALID_MODULE: 42, ALREADY_INVOKING: 502,
  INVALID_INDEX: 503, INVALID_LENGTH: 504, INVALID_STRING: 506, INVALID_ARRAY: 508, NATIVE_METHOD: 511, INVALID_COUNT: 512,
};

const EV = {
  SINGLE_STEP: 1, BREAKPOINT: 2, FRAME_POP: 3, EXCEPTION: 4, THREAD_START: 6, THREAD_DEATH: 7, CLASS_PREPARE: 8,
  CLASS_UNLOAD: 9, FIELD_ACCESS: 20, FIELD_MODIFICATION: 21, METHOD_ENTRY: 40, METHOD_EXIT: 41,
  METHOD_EXIT_WITH_RETURN_VALUE: 42, VM_START: 90, VM_DEATH: 99,
};
const METHOD_EVENTS = [EV.METHOD_ENTRY, EV.METHOD_EXIT, EV.METHOD_EXIT_WITH_RETURN_VALUE];
const FIELD_EVENTS = [EV.FIELD_ACCESS, EV.FIELD_MODIFICATION];

const POLICY_NONE = 0, POLICY_EVENT_THREAD = 1, POLICY_ALL = 2;
// JDWP StepSize.MIN, StepDepth.INTO and StepDepth.OUT (OVER is 1)
const STEP_MIN = 0, STEP_INTO = 0, STEP_OUT = 2;
const INVOKE_SINGLE_THREADED = 1, INVOKE_NONVIRTUAL = 2;
const MOD_SYNTHETIC = 0xf0000000;
const METHOD_FLAGS = 0x19ff;
const FIELD_FLAGS = 0x50df;

const TAG = {
  ARRAY: 0x5b, BYTE: 0x42, CHAR: 0x43, OBJECT: 0x4c, FLOAT: 0x46, DOUBLE: 0x44, INT: 0x49, LONG: 0x4a, SHORT: 0x53,
  VOID: 0x56, BOOLEAN: 0x5a, STRING: 0x73, THREAD: 0x74, THREAD_GROUP: 0x67, CLASS_LOADER: 0x6c, CLASS_OBJECT: 0x63,
};

class JdwpError extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`JDWP error ${code}`);
    this.code = code;
  }
}
const fail = (code: number): never => {
  throw new JdwpError(code);
};

// ---- packets ------------------------------------------------------------------

class Out {
  private buf = new Uint8Array(64);
  private dv = new DataView(this.buf.buffer);
  n = 0;
  private room(k: number) {
    if (this.n + k <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.n + k));
    b.set(this.buf);
    this.buf = b;
    this.dv = new DataView(b.buffer);
  }
  u1(v: number) { this.room(1); this.buf[this.n++] = v; return this; }
  u2(v: number) { this.room(2); this.dv.setUint16(this.n, v); this.n += 2; return this; }
  u4(v: number) { this.room(4); this.dv.setUint32(this.n, v >>> 0); this.n += 4; return this; }
  i4(v: number) { this.room(4); this.dv.setInt32(this.n, v); this.n += 4; return this; }
  // ids and indexes: a non-negative number below 2^53, or -1 for all ones
  u8(v: number) {
    this.room(8);
    if (v < 0) this.dv.setBigUint64(this.n, 0xffffffffffffffffn);
    else {
      this.dv.setUint32(this.n, Math.floor(v / 2 ** 32));
      this.dv.setUint32(this.n + 4, v >>> 0);
    }
    this.n += 8;
    return this;
  }
  i8(v: bigint) { this.room(8); this.dv.setBigInt64(this.n, v); this.n += 8; return this; }
  f4(v: number) { this.room(4); this.dv.setFloat32(this.n, v); this.n += 4; return this; }
  f8(v: number) { this.room(8); this.dv.setFloat64(this.n, v); this.n += 8; return this; }
  str(s: string) {
    const b = encodeMutf8(s);
    this.u4(b.length);
    this.bytes(b);
    return this;
  }
  bytes(b: Uint8Array) { this.room(b.length); this.buf.set(b, this.n); this.n += b.length; return this; }
  done(): Uint8Array { return this.buf.subarray(0, this.n); }
}

class In {
  private readonly b: Uint8Array;
  private readonly dv: DataView;
  private pos = 0;
  constructor(b: Uint8Array) {
    this.b = b;
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  private need(k: number) {
    if (this.pos + k > this.b.length) fail(E.ILLEGAL_ARGUMENT);
  }
  u1() { this.need(1); return this.b[this.pos++]; }
  i1() { this.need(1); return this.dv.getInt8(this.pos++); }
  u2() { this.need(2); const v = this.dv.getUint16(this.pos); this.pos += 2; return v; }
  i2() { this.need(2); const v = this.dv.getInt16(this.pos); this.pos += 2; return v; }
  u4() { this.need(4); const v = this.dv.getUint32(this.pos); this.pos += 4; return v; }
  i4() { this.need(4); const v = this.dv.getInt32(this.pos); this.pos += 4; return v; }
  u8() { this.need(8); const hi = this.dv.getUint32(this.pos), lo = this.dv.getUint32(this.pos + 4); this.pos += 8; return hi * 2 ** 32 + lo; }
  i8() { this.need(8); const v = this.dv.getBigInt64(this.pos); this.pos += 8; return v; }
  f4() { this.need(4); const v = this.dv.getFloat32(this.pos); this.pos += 4; return v; }
  f8() { this.need(8); const v = this.dv.getFloat64(this.pos); this.pos += 8; return v; }
  bool() { return this.u1() !== 0; }
  str() {
    return decodeMutf8(this.bytes(this.u4()));
  }
  bytes(n: number) {
    this.need(n);
    const b = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
}

// ---- ids ----------------------------------------------------------------------

// Strong, two-way ids from one counter. Frame ids stay valid while their thread is suspended.
class Ids<T> {
  private readonly ids = new Map<T, number>();
  private readonly items = new Map<number, T>();
  private next = 1;
  id(x: T): number {
    let n = this.ids.get(x);
    if (n === undefined) {
      n = this.next++;
      this.ids.set(x, n);
      this.items.set(n, x);
    }
    return n;
  }
  get(n: number): T | undefined { return this.items.get(n); }
  drop(n: number) {
    const x = this.items.get(n);
    if (x === undefined) return;
    this.items.delete(n);
    this.ids.delete(x);
  }
  clear() {
    this.ids.clear();
    this.items.clear();
  }
}

// ---- requests -----------------------------------------------------------------

type Mod =
  | { k: 1; count: number }
  | { k: 2 }
  | { k: 3; thread: JThread }
  | { k: 4; cls: JClass }
  | { k: 5 | 6 | 12; pattern: string }
  | { k: 7; m: JMethod; pc: number }
  | { k: 8; cls: JClass | null; caught: boolean; uncaught: boolean }
  | { k: 9; cls: JClass; field: JField }
  | { k: 10; thread: JThread; size: number; depth: number }
  | { k: 11; obj: JObject }
  | { k: 13 };

interface Req {
  id: number;
  kind: number;
  policy: number;
  mods: Mod[];
}

// the state of a thread's step request, as libjdwp's StepRequest
interface Step {
  req: Req;
  size: number;
  depth: number;
  // the Java frame the step started in, and how many frames the thread had up to and including it
  frame: AnyFrame | null;
  len: number;
  method: JMethod | null;
  line: number;
  // the location the step started at, where its first instruction is not a step
  skipFrame: AnyFrame | null;
  skipPc: number;
}

interface Where {
  t: JThread | null;
  cls: JClass | null;
  // the frame the event is in
  frame: AnyFrame | null;
  // a field event's field, and the object whose field it is (null when static)
  field?: JField;
  obj?: JObject | null;
}

interface Event {
  kind: number;
  req: number;
  policy: number;
  write: (o: Out) => void;
}

const classNames = new WeakMap<JClass, string>();
function nameOf(c: JClass): string {
  let n = classNames.get(c);
  if (n === undefined) classNames.set(c, (n = c.javaName));
  return n;
}

// libjdwp's patternStringMatch: an exact name, or one end is *
function patternMatch(name: string, pattern: string): boolean {
  if (pattern[0] !== "*" && pattern[pattern.length - 1] !== "*") return name === pattern;
  const len = pattern.length - 1;
  if (name.length < len) return false;
  return pattern[0] === "*" ? name.endsWith(pattern.slice(1)) : name.startsWith(pattern.slice(0, len));
}

// a version of a redefined method that the debugger sees as the current one has its lines, as on HotSpot
function lineOf(m: JMethod, pc: number): number {
  const lines = latest(m).code?.lines;
  if (!lines || lines.length === 0) return -1;
  let line = lines[1];
  for (let i = 2; i < lines.length && lines[i] <= pc; i += 2) line = lines[i + 1];
  return line;
}

const hasLines = (m: JMethod) => (latest(m).code?.lines?.length ?? 0) > 0;
// the class a method belongs to; a version of a redefined method runs in a view of it
const classOf = (m: JMethod) => m.cls.viewOf ?? m.cls;
const typeTag = (c: JClass) => (c.isArray ? 3 : c.isInterface ? 2 : 1);
function hasSuper(c: JClass, name: string): boolean {
  for (const s of c.allSupers()) if (s.name === name) return true;
  return false;
}

function* rethrow(exc: JObject): NativeGen {
  throw new JavaThrow(exc);
}

function pad(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const c = new Uint8Array(a.length + b.length);
  c.set(a);
  c.set(b, a.length);
  return c;
}

const HANDSHAKE = new TextEncoder().encode("JDWP-Handshake");

// ---- the agent ----------------------------------------------------------------

type Handler = (i: In) => Out | Promise<Out> | void;

class Agent implements DebugEvents {
  readonly vm: JVM;
  readonly opts: JdwpOptions;
  dbg!: Debugger;
  private readonly main: JThread;
  private readonly version: { version: string; name: string; info: string };
  private listener: Sock | null = null;
  private conn: Sock | null = null;
  private shaken = false;
  private inbuf: Uint8Array = new Uint8Array(0);
  // a debugger has attached while main waited for it
  private attached: (() => void) | null = null;
  private held: Uint8Array[] | null = null;
  private nextPacket = 1;
  private readonly handlers = new Map<number, Handler>();

  private objects = new Ids<JObject>();
  private objectRefs = new Map<number, number>();
  private types = new Ids<JClass>();
  private methods = new Ids<JMethod>();
  private fields = new Ids<JField>();
  private frames = new Map<number, { t: JThread; f: AnyFrame }>();
  private frameIds = new Map<AnyFrame, number>();
  private nextFrame = 1;
  private prepared = new Set<WeakRef<JClass>>();

  private requests = new Map<number, Req>();
  private nextRequest = 1;
  private breakpoints = new Map<JMethod, Map<number, number>>();
  private steps = new Map<JThread, Step>();
  // method entry and exit requests, whose threads run stepped so each call and return is seen,
  // and the frames already reported as entered and as returning
  private methodReqs = new Set<Req>();
  private entered = new WeakSet<Frame>();
  private returning = new WeakSet<Frame>();
  private suspendAll = 0;
  // threads an event stopped, which can run invocations
  private atEvent = new Set<JThread>();
  private invoking = new Set<JThread>();
  private dead = false;

  constructor(vm: JVM, opts: JdwpOptions, main: JThread, version: Agent["version"]) {
    this.vm = vm;
    this.opts = opts;
    this.main = main;
    this.version = version;
    this.commands();
  }

  // ---- connection -------------------------------------------------------------

  private hostAndPort(): { host: string; port: number } {
    const a = this.opts.address === "" ? "0" : this.opts.address;
    const colon = a.lastIndexOf(":");
    const port = colon < 0 ? a : a.slice(colon + 1);
    if (!/^\d*$/.test(port) || Number(port) > 65535) throw initFailed("103: invalid port number specified");
    return { host: colon < 0 ? "" : a.slice(0, colon), port: port === "" ? 0 : Number(port) };
  }

  *listen(t: JThread): NativeGen {
    const { host, port } = this.hostAndPort();
    const net = this.vm.net;
    let addr: Uint8Array;
    if (host === "*") addr = new Uint8Array(4);
    else if (host === "") addr = Uint8Array.of(127, 0, 0, 1);
    else {
      const found = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? [Uint8Array.from(host.split(".").map(Number))] : yield t.block(net.lookup(host));
      if (!found?.length) throw initFailed(`202: getaddrinfo: ${host}: Name or service not known`);
      addr = found[0];
    }
    const s = new Sock("stream");
    let e = net.bind(s, { addr, port });
    if (e instanceof Promise) e = yield t.block(e);
    if (e === 0) e = net.listen(s, 1);
    if (e !== 0) {
      net.close(s);
      throw initFailed(`202: bind failed: ${e === 98 ? "Address already in use" : e === 13 ? "Permission denied" : e === 99 ? "Cannot assign requested address" : `errno ${e}`}`);
    }
    this.listener = s;
    s.watchers.add(() => queueMicrotask(() => this.accept()));
    this.out(`Listening for transport dt_socket at address: ${s.local!.port}\n`);
  }

  private out(text: string) {
    this.vm.opts.stdout(new TextEncoder().encode(text));
  }

  private accept() {
    const l = this.listener;
    if (!l) return;
    const c = l.backlog.shift();
    if (!c) return;
    this.vm.net.accepted?.(l);
    // one debugger at a time: the listener closes, and opens again after it leaves
    this.vm.net.close(l);
    this.listener = null;
    this.conn = c;
    this.shaken = false;
    this.inbuf = new Uint8Array(0);
    c.watchers.add(() => queueMicrotask(() => this.pump()));
    this.pump();
  }

  private pump() {
    const c = this.conn;
    if (!c) return;
    if (c.rxBytes > 0) {
      const b = new Uint8Array(c.rxBytes);
      c.take(b, 0, b.length);
      this.inbuf = pad(this.inbuf, b);
    }
    for (;;) {
      if (!this.shaken) {
        if (this.inbuf.length < HANDSHAKE.length) break;
        if (!HANDSHAKE.every((v, i) => this.inbuf[i] === v)) return this.disconnect();
        this.inbuf = this.inbuf.subarray(HANDSHAKE.length);
        this.shaken = true;
        this.raw(HANDSHAKE);
        this.connected();
        continue;
      }
      if (this.inbuf.length < 11) break;
      const dv = new DataView(this.inbuf.buffer, this.inbuf.byteOffset, this.inbuf.byteLength);
      const len = dv.getUint32(0);
      if (len < 11) return this.disconnect();
      if (this.inbuf.length < len) break;
      const id = dv.getUint32(4), flags = this.inbuf[8];
      const data = this.inbuf.slice(11, len);
      const set = this.inbuf[9], cmd = this.inbuf[10];
      this.inbuf = this.inbuf.subarray(len);
      if ((flags & 0x80) === 0) this.command(id, set, cmd, data);
      if (this.conn !== c) return;
    }
    if (c.eof || c.closed || c.error) this.disconnect();
  }

  private raw(b: Uint8Array) {
    const c = this.conn;
    if (c && this.vm.net.write(c, b) !== 0) queueMicrotask(() => this.disconnect());
  }

  private packet(id: number, flags: number, a: number, b: number, data: Uint8Array) {
    const o = new Out();
    o.u4(11 + data.length).u4(id).u1(flags);
    if (flags & 0x80) o.u2(a);
    else o.u1(a).u1(b);
    o.bytes(data);
    this.raw(o.done());
  }

  // The debugger finished its handshake. Only one that the VM waited for gets the
  // start event, as in HotSpot, which drops events nobody is connected for.
  private connected() {
    const attached = this.attached;
    this.attached = null;
    if (!attached) return;
    attached();
    this.send(POLICY_ALL, this.main, [{
      kind: EV.VM_START, req: 0, policy: 0, write: (o) => o.u8(this.objectId(this.main.obj!)),
    }]);
  }

  // Waits for a debugger, as suspend=y has the VM do before it starts main.
  waitForDebugger(): Promise<void> {
    return new Promise((r) => (this.attached = r));
  }

  // The debugger left: the VM runs freely again, with none of its requests.
  private disconnect() {
    const c = this.conn;
    if (!c) return;
    this.conn = null;
    this.shaken = false;
    this.held = null;
    this.vm.net.close(c);
    for (const req of [...this.requests.values()]) this.removeRequest(req);
    this.dbg.clearAllBreakpoints();
    this.breakpoints.clear();
    this.steps.clear();
    this.watchAll();
    this.suspendAll = 0;
    this.atEvent.clear();
    this.dbg.release();
    this.invoking.clear();
    for (const t of this.vm.threads) while (t.suspends > 0) this.dbg.resume(t);
    this.objects.clear();
    this.objectRefs.clear();
    this.types.clear();
    this.methods.clear();
    this.fields.clear();
    this.frames.clear();
    this.frameIds.clear();
    if (this.dead) return;
    this.relisten();
  }

  // listens again from outside a thread: the generator only waits on promises
  private relisten() {
    const gen = this.listen(this.main);
    const run = (v?: any) => {
      try {
        const r = gen.next(v);
        if (!r.done) (r.value as any).promise.then(run);
      } catch (e) {
        if (!(e instanceof JdwpOptionError)) throw e;
        this.vm.opts.stderr(new TextEncoder().encode(e.message + "\n"));
      }
    };
    run();
  }

  // ---- commands ---------------------------------------------------------------

  private command(id: number, set: number, cmd: number, data: Uint8Array) {
    const h = this.handlers.get(set << 8 | cmd);
    const reply = (out: Out | void) => this.packet(id, 0x80, E.NONE, 0, out ? out.done() : new Uint8Array(0));
    const error = (e: unknown) => {
      if (!(e instanceof JdwpError)) this.vm.debug("jdwp:", e);
      this.packet(id, 0x80, e instanceof JdwpError ? e.code : E.INTERNAL, 0, new Uint8Array(0));
    };
    if (!h) return error(new JdwpError(E.NOT_IMPLEMENTED));
    try {
      const r = h(new In(data));
      if (r instanceof Promise) r.then(reply, error);
      else reply(r);
    } catch (e) {
      error(e);
    }
  }

  // ---- values -----------------------------------------------------------------

  objectId(o: JObject | null): number {
    if (o === null) return 0;
    const n = this.objects.id(o);
    this.objectRefs.set(n, (this.objectRefs.get(n) ?? 0) + 1);
    return n;
  }
  typeId(c: JClass): number { return this.types.id(c); }
  methodId(m: JMethod): number { return this.methods.id(m); }
  fieldId(f: JField): number { return this.fields.id(f); }

  private object(i: In): JObject {
    const n = i.u8();
    return (n === 0 ? null : this.objects.get(n)) ?? fail(E.INVALID_OBJECT);
  }
  private nullable(i: In): JObject | null {
    const n = i.u8();
    if (n === 0) return null;
    return this.objects.get(n) ?? fail(E.INVALID_OBJECT);
  }
  private cls(i: In): JClass { return this.types.get(i.u8()) ?? fail(E.INVALID_CLASS); }
  private method(i: In): JMethod { return this.methods.get(i.u8()) ?? fail(E.INVALID_METHODID); }
  private field(i: In): JField { return this.fields.get(i.u8()) ?? fail(E.INVALID_FIELDID); }
  private thread(i: In): JThread {
    const o = this.object(i);
    const t = hasSuper(o.cls, "java/lang/Thread") ? dataOf(o) : undefined;
    return t instanceof JThread ? t : fail(E.INVALID_THREAD);
  }
  private group(i: In): JObject {
    const o = this.object(i);
    return hasSuper(o.cls, "java/lang/ThreadGroup") ? o : fail(E.INVALID_THREAD_GROUP);
  }
  private array(i: In): JArray {
    const o = this.object(i);
    return o instanceof JArray ? o : fail(E.INVALID_ARRAY);
  }

  private tagOf(o: JObject | null): number {
    if (o === null) return TAG.OBJECT;
    if (o instanceof JArray) return TAG.ARRAY;
    const supers = o.cls.allSupers();
    const has = (n: string) => {
      for (const s of supers) if (s.name === n) return true;
      return false;
    };
    if (o.cls.name === "java/lang/String") return TAG.STRING;
    if (has("java/lang/Thread")) return TAG.THREAD;
    if (has("java/lang/ThreadGroup")) return TAG.THREAD_GROUP;
    if (has("java/lang/ClassLoader")) return TAG.CLASS_LOADER;
    if (o.cls.name === "java/lang/Class") return TAG.CLASS_OBJECT;
    return TAG.OBJECT;
  }

  private tagged(out: Out, o: JObject | null) {
    out.u1(this.tagOf(o)).u8(this.objectId(o));
  }

  // a value of the type desc names, untagged
  private put(out: Out, desc: string, v: any) {
    switch (desc[0]) {
      case "B": case "Z": out.u1(Number(v) & 0xff); break;
      case "C": case "S": out.u2(Number(v) & 0xffff); break;
      case "I": out.i4(Number(v)); break;
      case "J": out.i8(BigInt(v ?? 0)); break;
      case "F": out.f4(Number(v)); break;
      case "D": out.f8(Number(v)); break;
      case "V": break;
      default: out.u8(this.objectId(v ?? null));
    }
  }

  // a tagged value of the type desc names
  private putTagged(out: Out, desc: string, v: any) {
    if (desc[0] === "L" || desc[0] === "[") this.tagged(out, v ?? null);
    else {
      out.u1(desc.charCodeAt(0));
      this.put(out, desc, v);
    }
  }

  private take(i: In, tag: number): any {
    switch (String.fromCharCode(tag)) {
      case "B": return i.i1();
      case "Z": return i.u1() !== 0 ? 1 : 0;
      case "C": return i.u2();
      case "S": return i.i2();
      case "I": return i.i4();
      case "J": return i.i8();
      case "F": return i.f4();
      case "D": return i.f8();
      case "V": return undefined;
      case "L": case "[": case "s": case "t": case "g": case "l": case "c": return this.nullable(i);
      default: return fail(E.INVALID_OBJECT);
    }
  }

  private takeTagged(i: In): any { return this.take(i, i.u1()); }

  // ---- classes ----------------------------------------------------------------

  private loaders(): (JObject | null)[] {
    const list: (JObject | null)[] = [null];
    const loaders = this.vm.boot.get("jdk/internal/loader/ClassLoaders");
    if (loaders) for (const n of ["PLATFORM_LOADER", "APP_LOADER"]) {
      const l = loaders.findField(n)?.cls.statics[loaders.findField(n)!.slot];
      if (l) list.push(l);
    }
    return list;
  }

  allClasses(): JClass[] {
    const all = new Set<JClass>();
    for (const l of this.loaders()) for (const c of this.vm.loaderClasses(l).values()) all.add(c);
    for (const r of this.prepared) {
      const c = r.deref();
      if (c) all.add(c);
      else this.prepared.delete(r);
    }
    return [...all];
  }

  private statusOf(c: JClass): number {
    if (c.isArray) return 7;
    if (c.state === ERRONEOUS) return 11;
    if (c.state === INITIALIZED) return 7;
    return c.state >= LINKED ? 3 : 0;
  }

  // a hidden class's name ends in /0x..., which a signature spells .0x...
  private signatureOf(c: JClass): string {
    const d = c.desc;
    if (!c.hidden) return d;
    const at = d.lastIndexOf("/");
    return `${d.slice(0, at)}.${d.slice(at + 1)}`;
  }

  private genericOf(c: JClass): string {
    const raw = c.cf?.attrs.get("Signature");
    return raw ? utf8(c.cf!.cp, (raw[0] << 8) | raw[1]) : "";
  }

  private memberGeneric(attrs: Map<string, Uint8Array>, c: JClass): string {
    const raw = attrs.get("Signature");
    return raw ? utf8(c.cf!.cp, (raw[0] << 8) | raw[1]) : "";
  }

  private classInfo(out: Out, c: JClass, what: "sig" | "generic" | "none") {
    out.u1(typeTag(c)).u8(this.typeId(c));
    if (what !== "none") out.str(this.signatureOf(c));
    if (what === "generic") out.str(this.genericOf(c));
    return out;
  }

  private nested(c: JClass): JClass[] {
    const found: JClass[] = [];
    for (const o of this.allClasses()) {
      const raw = o.cf?.attrs.get("InnerClasses");
      if (!raw || o === c) continue;
      for (let n = (raw[0] << 8) | raw[1], p = 2; n > 0; n--, p += 8) {
        const inner = (raw[p] << 8) | raw[p + 1], outer = (raw[p + 2] << 8) | raw[p + 3];
        if (outer !== 0 && className(o.cf!.cp, inner) === o.name && className(o.cf!.cp, outer) === c.name) {
          found.push(o);
          break;
        }
      }
    }
    return found;
  }

  // ---- threads ----------------------------------------------------------------

  private liveThreads(): JThread[] {
    return [...this.vm.threads].filter((t) => t.obj !== null && t.state !== TERMINATED);
  }

  private groupOf(t: JThread): JObject | null {
    const holder = t.obj && this.vm.getField(t.obj, "java/lang/Thread", "holder");
    return holder ? this.vm.getField(holder, "java/lang/Thread$FieldHolder", "group") : null;
  }

  private parentOf(g: JObject): JObject | null { return this.vm.getField(g, "java/lang/ThreadGroup", "parent"); }

  private threadStatus(t: JThread): number {
    if (t.state === TERMINATED) return 0;
    const holder = t.obj && this.vm.getField(t.obj, "java/lang/Thread", "holder");
    const s: number = holder ? this.vm.getField(holder, "java/lang/Thread$FieldHolder", "threadStatus") : 5;
    if (s & 0x2) return 0;
    if (s & 0x40) return 2;
    if (s & 0x400) return 3;
    if (s & 0x80) return 4;
    return 1;
  }

  private suspended(t: JThread) {
    if (t.suspends === 0) fail(E.THREAD_NOT_SUSPENDED);
  }

  private suspendThread(t: JThread) { this.dbg.suspend(t); }

  private resumeThread(t: JThread) {
    this.dbg.resume(t);
    if (t.suspends > 0) return;
    this.atEvent.delete(t);
    this.dropFrameIds(t);
  }

  // frame ids are valid only while their thread is suspended and its frames stay
  private dropFrameIds(t: JThread) {
    for (const [n, e] of this.frames) {
      if (e.t !== t) continue;
      this.frames.delete(n);
      this.frameIds.delete(e.f);
    }
  }

  private suspendEverything() {
    this.suspendAll++;
    for (const t of this.vm.threads) if (t.state !== TERMINATED) this.suspendThread(t);
  }

  private resumeEverything() {
    if (this.suspendAll > 0) this.suspendAll--;
    for (const t of [...this.vm.threads]) if (t.suspends > 0) this.resumeThread(t);
    this.frames.clear();
    this.frameIds.clear();
  }

  // ---- frames -----------------------------------------------------------------

  private javaFrames(t: JThread): AnyFrame[] { return this.dbg.frames(t); }

  private frameId(t: JThread, f: AnyFrame): number {
    let n = this.frameIds.get(f);
    if (n === undefined) {
      n = this.nextFrame++;
      this.frameIds.set(f, n);
      this.frames.set(n, { t, f });
    }
    return n;
  }

  private location(out: Out, f: AnyFrame | null, pc?: number) {
    const m = f?.m;
    if (!f || !m) return out.u1(0).u8(0).u8(0).u8(0);
    // as libjdwp, an obsolete method's id is 0
    const c = classOf(m);
    return out.u1(typeTag(c)).u8(this.typeId(c)).u8(isObsolete(m) ? 0 : this.methodId(latest(m))).u8(f instanceof Frame ? pc ?? f.pc : -1);
  }

  private frame(i: In): { t: JThread; f: Frame } {
    const t = this.thread(i);
    const e = this.frames.get(i.u8());
    if (!e || e.t !== t || !t.frames.includes(e.f)) fail(E.INVALID_FRAMEID);
    this.suspended(t);
    return { t, f: (e!.f instanceof Frame ? e!.f : fail(E.OPAQUE_FRAME)) as Frame };
  }

  private thisOf(f: AnyFrame | null): JObject | null {
    if (!(f instanceof Frame) || f.m.isStatic || !f.locals) return null;
    return f.locals[0] ?? null;
  }

  // ---- events -----------------------------------------------------------------

  // Whether the event passes the request's filters in order (1), and whether a count ran out (2, the request is then done).
  private passes(req: Req, w: Where, exc?: { obj: JObject; caught: boolean }): number {
    let del = 0;
    const cls = w.cls;
    for (const m of req.mods) {
      switch (m.k) {
        case 1:
          if (--m.count > 0) return del;
          del = 2;
          break;
        case 3: if (w.t !== m.thread) return del; break;
        case 4: if (!cls || !cls.allSupers().has(m.cls)) return del; break;
        case 5: if (!cls || !patternMatch(nameOf(cls), m.pattern)) return del; break;
        case 6: if (cls && patternMatch(nameOf(cls), m.pattern)) return del; break;
        case 7: if (!(w.frame instanceof Frame) || latest(w.frame.m) !== m.m || w.frame.pc !== m.pc) return del; break;
        // the field's own class, as JVMTI names it in the event
        case 9: if (w.field !== m.field || m.cls !== m.field.cls) return del; break;
        case 8:
          if (!exc || !(exc.caught ? m.caught : m.uncaught)) return del;
          if (m.cls && !exc.obj.cls.allSupers().has(m.cls)) return del;
          break;
        case 10: if (!this.handleStep(w, m)) return del; break;
        case 11: {
          const inst = w.field ? w.obj ?? null : this.thisOf(w.frame);
          if (inst !== null && inst !== m.obj) return del;
          break;
        }
        case 12: {
          const src = cls && sourceFile(cls);
          if (!src || !patternMatch(src, m.pattern)) return del;
          break;
        }
      }
    }
    return del | 1;
  }

  // The requests of a kind that the event passes, newest first as libjdwp lists them in the event set.
  private matching(kind: number, w: Where, exc?: { obj: JObject; caught: boolean }): Req[] {
    const hits: Req[] = [];
    for (const req of [...this.requests.values()].reverse()) {
      if (req.kind !== kind) continue;
      const r = this.passes(req, w, exc);
      if (r & 1) hits.push(req);
      if (r & 2) this.removeRequest(req);
    }
    return hits;
  }

  // Sends one packet of events and stops threads as the policy says. True when t is now stopped.
  private send(policy: number, t: JThread | null, events: Event[]): boolean {
    if (this.shaken && this.conn) {
      const o = new Out().u1(policy).u4(events.length);
      for (const e of events) {
        o.u1(e.kind).u4(e.req);
        e.write(o);
      }
      const body = o.done();
      const frame = new Out().u4(11 + body.length).u4(this.nextPacket++).u1(0).u1(64).u1(100).bytes(body).done();
      if (this.held) this.held.push(frame);
      else this.raw(frame);
    }
    if (policy === POLICY_ALL) {
      this.suspendEverything();
      if (t) this.atEvent.add(t);
    } else if (policy === POLICY_EVENT_THREAD && t) {
      this.suspendThread(t);
      this.atEvent.add(t);
    }
    return t !== null && policy !== POLICY_NONE;
  }

  private post(reqs: Req[], t: JThread | null, kind: number, write: (o: Out) => void): boolean {
    if (reqs.length === 0) return false;
    const policy = Math.max(...reqs.map((r) => r.policy));
    return this.send(policy, t, reqs.map((r) => ({ kind, req: r.id, policy: r.policy, write })));
  }

  private at(t: JThread, o: Out, f: AnyFrame | null) {
    o.u8(this.objectId(t.obj));
    this.location(o, f);
  }

  breakpoint(t: JThread, f: Frame): boolean {
    const w: Where = { t, cls: classOf(f.m), frame: f };
    return this.post(this.matching(EV.BREAKPOINT, w), t, EV.BREAKPOINT, (o) => this.at(t, o, f));
  }

  step(t: JThread, f: Frame): boolean {
    const s = this.steps.get(t);
    if (!s && this.methodReqs.size === 0) {
      this.dbg.setStepping(t, false);
      return false;
    }
    const w: Where = { t, cls: classOf(f.m), frame: f };
    const events = this.methodEvents(t, f, w);
    let policy = Math.max(POLICY_NONE, ...events.map((e) => e.policy));
    // a method event that stops the thread goes alone: the step is decided when the instruction comes again
    if (policy !== POLICY_NONE) return this.send(policy, t, events);
    if (s) {
      const req = s.req;
      const r = this.passes(req, w);
      if (r & 2) this.removeRequest(req);
      if (r & 1) {
        events.push({ kind: EV.SINGLE_STEP, req: req.id, policy: req.policy, write: (o) => this.at(t, o, f) });
        policy = Math.max(policy, req.policy);
      }
    }
    if (events.length === 0) return false;
    // a breakpoint at the same place is reported with these events, and not again
    if (this.dbg.hasBreakpoint(f.m, f.pc)) {
      const bps = this.matching(EV.BREAKPOINT, w);
      for (const b of bps) {
        events.push({ kind: EV.BREAKPOINT, req: b.id, policy: b.policy, write: (o) => this.at(t, o, f) });
        policy = Math.max(policy, b.policy);
      }
      if (bps.length > 0) this.dbg.reported(f);
    }
    return this.send(policy, t, events);
  }

  // Method entry at a frame's first instruction, and method exit at the return instruction it is about
  // to run (with the value it returns), each reported once per frame. Exits by an exception are not.
  private methodEvents(t: JThread, f: Frame, w: Where): Event[] {
    const events: Event[] = [];
    if (this.methodReqs.size === 0) return events;
    const add = (kind: number, write: (o: Out) => void) => {
      for (const r of this.matching(kind, w)) events.push({ kind, req: r.id, policy: r.policy, write });
    };
    if (f.pc === 0 && !this.entered.has(f)) {
      this.entered.add(f);
      add(EV.METHOD_ENTRY, (o) => this.at(t, o, f));
    }
    const code = f.m.code!;
    const op = (code.original ?? code.code)[f.pc];
    if (op >= 0xac && op <= 0xb1 && !this.returning.has(f)) {
      this.returning.add(f);
      add(EV.METHOD_EXIT, (o) => this.at(t, o, f));
      const ret = f.m.ret;
      // the value on top of the operand stack; a long or double takes two slots
      const at = f.sp - (ret === "J" || ret === "D" ? 2 : 1);
      const value = ret === "V" || at < 0 ? undefined : f.stack[at];
      add(EV.METHOD_EXIT_WITH_RETURN_VALUE, (o) => {
        this.at(t, o, f);
        this.putTagged(o, ret, value);
      });
    }
    return events;
  }

  fieldAccess(t: JThread, f: Frame, field: JField, obj: JObject | null): boolean {
    const w: Where = { t, cls: classOf(f.m), frame: f, field, obj };
    return this.post(this.matching(EV.FIELD_ACCESS, w), t, EV.FIELD_ACCESS, (o) => this.fieldEvent(o, t, f, field, obj));
  }

  fieldModification(t: JThread, f: Frame, field: JField, obj: JObject | null, value: any): boolean {
    const w: Where = { t, cls: classOf(f.m), frame: f, field, obj };
    return this.post(this.matching(EV.FIELD_MODIFICATION, w), t, EV.FIELD_MODIFICATION, (o) => {
      this.fieldEvent(o, t, f, field, obj);
      this.putTagged(o, field.desc, value);
    });
  }

  private fieldEvent(o: Out, t: JThread, f: Frame, field: JField, obj: JObject | null) {
    this.at(t, o, f);
    o.u1(typeTag(field.cls)).u8(this.typeId(field.cls)).u8(this.fieldId(field));
    this.tagged(o, obj);
  }

  exception(t: JThread, exc: JObject): boolean {
    const top = this.javaFrames(t)[0] ?? null;
    const found = this.dbg.catchLocation(t, exc);
    // nothing catches it: the thread is on its way out, and its steps end
    if (!found) this.endSteps(t);
    const w: Where = { t, cls: top?.m ? classOf(top.m) : null, frame: top };
    return this.post(this.matching(EV.EXCEPTION, w, { obj: exc, caught: found !== null }), t, EV.EXCEPTION, (o) => {
      this.at(t, o, top);
      this.tagged(o, exc);
      if (found) this.location(o, found.f, found.pc);
      else this.location(o, null);
    });
  }

  classPrepare(t: JThread | null, c: JClass): void {
    this.prepared.add(new WeakRef(c));
    this.dbg.prepared(c);
    if (!this.conn) return;
    const th = t ?? this.main;
    const reqs = this.matching(EV.CLASS_PREPARE, { t: th, cls: c, frame: null });
    this.post(reqs, th, EV.CLASS_PREPARE, (o) => {
      o.u8(this.objectId(th.obj)).u1(typeTag(c)).u8(this.typeId(c)).str(this.signatureOf(c)).u4(this.statusOf(c));
    });
  }

  threadStart(t: JThread): void {
    if (!this.conn || !t.obj) return;
    if (this.methodReqs.size > 0) this.watch(t);
    for (let n = this.suspendAll; n > 0; n--) this.suspendThread(t);
    const reqs = this.matching(EV.THREAD_START, { t, cls: t.obj.cls, frame: null });
    this.post(reqs, t, EV.THREAD_START, (o) => o.u8(this.objectId(t.obj)));
  }

  threadEnd(t: JThread): void {
    this.steps.delete(t);
    this.atEvent.delete(t);
    if (!this.conn || !t.obj) return;
    const reqs = this.matching(EV.THREAD_DEATH, { t, cls: t.obj.cls, frame: null });
    this.post(reqs, t, EV.THREAD_DEATH, (o) => o.u8(this.objectId(t.obj)));
  }

  vmDeath(): void {
    this.dead = true;
    const c = this.conn;
    if (c && this.shaken) {
      const reqs = this.matching(EV.VM_DEATH, { t: null, cls: null, frame: null });
      const events: Event[] = reqs.map((r) => ({ kind: EV.VM_DEATH, req: r.id, policy: r.policy, write: () => {} }));
      if (events.length === 0) events.push({ kind: EV.VM_DEATH, req: 0, policy: 0, write: () => {} });
      this.held = null;
      this.send(Math.max(...events.map((e) => e.policy)), null, events);
    }
    if (c) this.vm.net.close(c);
    this.conn = null;
    if (this.listener) this.vm.net.close(this.listener);
    this.listener = null;
  }

  // ---- stepping ---------------------------------------------------------------

  private beginStep(req: Req, t: JThread, size: number, depth: number) {
    const s: Step = { req, size, depth, frame: null, len: 0, method: null, line: -1, skipFrame: null, skipPc: -1 };
    this.initStep(t, s);
    this.steps.set(t, s);
    this.dbg.setStepping(t, true);
  }

  // A thread runs stepped while it has a step request or a method event request covers it.
  // A count before the thread filter counts every thread's events, so they all run stepped.
  private watch(t: JThread) {
    let on = this.steps.has(t);
    for (const r of this.methodReqs) {
      if (on) break;
      const first = r.mods.find((m) => m.k === 1 || m.k === 3);
      on = first?.k !== 3 || first.thread === t;
    }
    this.dbg.setStepping(t, on);
  }

  private watchAll() {
    for (const t of this.vm.threads) this.watch(t);
  }

  // where the step counts from: the thread's top Java frame
  private initStep(t: JThread, s: Step) {
    const top = this.javaFrames(t)[0] ?? null;
    s.frame = top;
    s.len = top ? t.frames.indexOf(top) + 1 : 0;
    s.method = top instanceof Frame ? top.m : null;
    s.line = top instanceof Frame && s.size !== STEP_MIN ? lineOf(top.m, top.pc) : -1;
    s.skipFrame = top;
    s.skipPc = top instanceof Frame ? top.pc : -1;
  }

  private endSteps(t: JThread) {
    if (this.steps.delete(t)) this.watch(t);
  }

  private endStep(req: Req) {
    for (const [t, s] of this.steps) {
      if (s.req !== req) continue;
      this.steps.delete(t);
      this.watch(t);
    }
  }

  // Whether the instruction t is about to run completes its step (libjdwp's stepControl_handleStep).
  private handleStep(w: Where, m: { thread: JThread }): boolean {
    const t = w.t!;
    const s = this.steps.get(t);
    const f = w.frame as Frame;
    if (!s || t !== m.thread) return false;
    const skip = s.skipFrame === f && s.skipPc === f.pc;
    s.skipFrame = null;
    if (skip) return false;
    if (s.depth === STEP_INTO && s.size === STEP_MIN) return this.completed(t, s);
    if (s.frame && (t.depth < s.len || t.stack[s.len - 1] !== s.frame)) return this.completed(t, s);
    if (t.depth > s.len) {
      return s.depth === STEP_INTO && !this.filtered(s.req, classOf(f.m)) && hasLines(f.m) && this.completed(t, s);
    }
    if (s.depth === STEP_OUT) return false;
    if (s.size === STEP_MIN) return this.completed(t, s);
    if (s.line === -1) return this.completed(t, s);
    const line = f.m === s.method ? lineOf(f.m, f.pc) : -1;
    return line !== s.line && this.completed(t, s);
  }

  private completed(t: JThread, s: Step): boolean {
    this.initStep(t, s);
    return true;
  }

  // libjdwp's eventFilter_predictFiltering: the class filters before the first count
  private filtered(req: Req, c: JClass): boolean {
    for (const m of req.mods) {
      if (m.k === 1) break;
      if (m.k === 4 && !c.allSupers().has(m.cls)) return true;
      if (m.k === 5 && !patternMatch(nameOf(c), m.pattern)) return true;
      if (m.k === 6 && patternMatch(nameOf(c), m.pattern)) return true;
    }
    return false;
  }

  // ---- requests ---------------------------------------------------------------

  private removeRequest(req: Req) {
    this.requests.delete(req.id);
    if (req.kind === EV.SINGLE_STEP) this.endStep(req);
    if (this.methodReqs.delete(req)) this.watchAll();
    // only the first field or location filter set a watch or a breakpoint, as in libjdwp
    const watch = FIELD_EVENTS.includes(req.kind) ? req.mods.find((m) => m.k === 9) : undefined;
    if (watch) this.dbg.watchField(watch.field, req.kind === EV.FIELD_MODIFICATION, false, this.allClasses());
    const bp = req.kind === EV.BREAKPOINT ? req.mods.find((m) => m.k === 7) : undefined;
    if (bp) this.unsetBreakpoint(bp.m, bp.pc);
  }

  private setBreakpoint(m: JMethod, pc: number) {
    let pcs = this.breakpoints.get(m);
    if (!pcs) this.breakpoints.set(m, (pcs = new Map()));
    const n = pcs.get(pc) ?? 0;
    pcs.set(pc, n + 1);
    if (n === 0) this.dbg.setBreakpoint(m, pc);
  }

  private unsetBreakpoint(m: JMethod, pc: number) {
    const pcs = this.breakpoints.get(m);
    const n = pcs?.get(pc);
    if (!pcs || n === undefined) return;
    if (n > 1) return void pcs.set(pc, n - 1);
    pcs.delete(pc);
    if (pcs.size === 0) this.breakpoints.delete(m);
    this.dbg.clearBreakpoint(m, pc);
  }

  private readModifier(i: In, kind: number): Mod {
    const k = i.u1();
    switch (k) {
      case 1: {
        const count = i.i4();
        if (count < 1) fail(E.INVALID_COUNT);
        return { k, count };
      }
      case 2: i.u4(); return { k };
      case 3: return { k, thread: this.thread(i) };
      case 4: return { k, cls: this.cls(i) };
      case 5: case 6: case 12: return { k, pattern: i.str() };
      case 7: {
        i.u1();
        const c = this.cls(i), m = this.method(i), pc = i.u8();
        if (m.cls !== c || !m.code || pc >= m.code.code.length) fail(E.INVALID_LOCATION);
        return { k, m, pc };
      }
      case 8: {
        const id = i.u8();
        const cls = id === 0 ? null : this.types.get(id) ?? fail(E.INVALID_CLASS);
        return { k, cls, caught: i.bool(), uncaught: i.bool() };
      }
      case 9: {
        if (!FIELD_EVENTS.includes(kind)) fail(E.ILLEGAL_ARGUMENT);
        return { k, cls: this.cls(i), field: this.field(i) };
      }
      case 10: {
        if (kind !== EV.SINGLE_STEP) fail(E.ILLEGAL_ARGUMENT);
        const thread = this.thread(i), size = i.i4(), depth = i.i4();
        if (size < 0 || size > 1 || depth < 0 || depth > 2) fail(E.ILLEGAL_ARGUMENT);
        return { k, thread, size, depth };
      }
      case 11: return { k, obj: this.object(i) };
      case 13: return { k };
      default: return fail(E.ILLEGAL_ARGUMENT);
    }
  }

  private setRequest(i: In): Out {
    const kind = i.u1(), policy = i.u1(), n = i.u4();
    const supported = METHOD_EVENTS.includes(kind) || FIELD_EVENTS.includes(kind);
    if (kind === EV.FRAME_POP || (kind >= 20 && kind <= 46 && !supported)) fail(E.NOT_IMPLEMENTED);
    if (!Object.values(EV).includes(kind)) fail(E.INVALID_EVENT_TYPE);
    if (policy > POLICY_ALL) fail(E.ILLEGAL_ARGUMENT);
    const mods: Mod[] = [];
    for (let k = 0; k < n; k++) mods.push(this.readModifier(i, kind));
    const req: Req = { id: this.nextRequest++, kind, policy, mods };
    const bp = mods.find((m) => m.k === 7);
    const step = mods.find((m) => m.k === 10);
    const watch = mods.find((m) => m.k === 9);
    if (kind === EV.BREAKPOINT && !bp) fail(E.ILLEGAL_ARGUMENT);
    if (kind === EV.SINGLE_STEP && !step) fail(E.ILLEGAL_ARGUMENT);
    // libjdwp sets no watch without a field and answers INTERNAL
    if (FIELD_EVENTS.includes(kind) && !watch) fail(E.INTERNAL);
    this.requests.set(req.id, req);
    // a location filter on another kind of request only filters
    if (bp && kind === EV.BREAKPOINT) this.setBreakpoint(bp.m, bp.pc);
    if (step) this.beginStep(req, step.thread, step.size, step.depth);
    if (watch) this.dbg.watchField(watch.field, kind === EV.FIELD_MODIFICATION, true, this.allClasses());
    if (METHOD_EVENTS.includes(kind)) {
      this.methodReqs.add(req);
      this.watchAll();
    }
    return new Out().u4(req.id);
  }

  // ---- command table ----------------------------------------------------------

  private def(set: number, cmd: number, h: Handler) {
    this.handlers.set(set << 8 | cmd, h);
  }

  private commands() {
    const vm = this.vm;
    const def = this.def.bind(this);
    const sig = (c: JClass) => this.signatureOf(c);

    // VirtualMachine
    def(1, 1, () => {
      const v = this.version;
      return new Out()
        .str(`Java Debug Wire Protocol (Reference Implementation) version 25.0\nJVM Debug Interface version 25.0\nJVM version ${v.version} (${v.name}, ${v.info})`)
        .u4(25).u4(0).str(v.version).str(v.name);
    });
    def(1, 2, (i) => {
      const s = i.str();
      const hits = this.allClasses().filter((c) => sig(c) === s);
      const o = new Out().u4(hits.length);
      for (const c of hits) o.u1(typeTag(c)).u8(this.typeId(c)).u4(this.statusOf(c));
      return o;
    });
    const all = (generic: boolean) => () => {
      const cs = this.allClasses();
      const o = new Out().u4(cs.length);
      for (const c of cs) {
        this.classInfo(o, c, generic ? "generic" : "sig");
        o.u4(this.statusOf(c));
      }
      return o;
    };
    def(1, 3, all(false));
    def(1, 20, all(true));
    def(1, 4, () => {
      const ts = this.liveThreads();
      const o = new Out().u4(ts.length);
      for (const t of ts) o.u8(this.objectId(t.obj));
      return o;
    });
    def(1, 5, () => {
      let root: JObject | null = null;
      for (const t of this.liveThreads()) {
        for (let g = this.groupOf(t); g; g = this.parentOf(g)) root = g;
        if (root) break;
      }
      return root ? new Out().u4(1).u8(this.objectId(root)) : new Out().u4(0);
    });
    def(1, 6, () => {
      queueMicrotask(() => this.disconnect());
    });
    def(1, 7, () => new Out().u4(8).u4(8).u4(8).u4(8).u4(8));
    def(1, 8, () => {
      this.suspendEverything();
    });
    def(1, 9, () => {
      this.resumeEverything();
    });
    def(1, 10, (i) => {
      const code = i.i4();
      queueMicrotask(() => vm.halt(code));
    });
    def(1, 11, (i) => new Out().u8(this.objectId(vm.str(i.str()))));
    def(1, 12, () => new Out().bytes(Uint8Array.of(1, 1, 1, 1, 0, 0, 0)));
    def(1, 13, () => {
      const cp = vm.opts.classpath ?? [];
      const o = new Out().str(vm.opts.cwd ?? "/").u4(cp.length);
      for (const p of cp) o.str(p);
      return o.u4(0);
    });
    def(1, 14, (i) => {
      for (let n = i.u4(); n > 0; n--) {
        const id = i.u8(), count = i.u4();
        const left = (this.objectRefs.get(id) ?? 0) - count;
        if (left > 0) this.objectRefs.set(id, left);
        else {
          this.objectRefs.delete(id);
          this.objects.drop(id);
        }
      }
    });
    def(1, 15, () => {
      this.held ??= [];
    });
    def(1, 16, () => {
      const held = this.held;
      this.held = null;
      for (const f of held ?? []) this.raw(f);
    });
    def(1, 17, () => {
      // owned and contended monitors, monitor info, adding methods, unrestricted redefinition, early return: no
      const caps = [1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0];
      return new Out().bytes(Uint8Array.from([...caps, ...new Array(32 - caps.length).fill(0)]));
    });
    def(1, 18, (i) => {
      const defs: { c: JClass; bytes: Uint8Array; cf?: ClassFile }[] = [];
      for (let n = i.u4(); n > 0; n--) defs.push({ c: this.cls(i), bytes: i.bytes(i.u4()).slice() });
      // every class passes before any changes, as in JVMTI
      for (const d of defs) {
        const r = checkRedefinition(vm, d.c, d.bytes);
        if (typeof r === "number") fail(r);
        d.cf = r as ClassFile;
      }
      for (const d of defs) {
        // libjdwp drops the breakpoints in a redefined class
        for (const req of [...this.requests.values()]) {
          if (req.kind === EV.BREAKPOINT && req.mods.some((m) => m.k === 7 && m.m.cls === d.c)) this.removeRequest(req);
        }
        this.dbg.redefine(d.c, d.cf!, d.bytes, this.allClasses());
      }
      // a step in a frame that now runs a version of its method goes on in that version
      for (const s of this.steps.values()) if (s.frame instanceof Frame) s.method = s.frame.m;
    });
    def(1, 19, () => fail(E.NOT_IMPLEMENTED));
    def(1, 21, () => fail(E.NOT_IMPLEMENTED));
    def(1, 22, () => {
      const mods = new Set<JObject>();
      for (const m of vm.bootModules.values()) mods.add(m);
      if (vm.bootUnnamedModule) mods.add(vm.bootUnnamedModule);
      for (const l of this.loaders()) {
        if (!l) continue;
        for (const m of vm.loaderData(l).modules.values()) mods.add(m);
        const unnamed = vm.getField(l, "java/lang/ClassLoader", "unnamedModule");
        if (unnamed) mods.add(unnamed);
      }
      const o = new Out().u4(mods.size);
      for (const m of mods) o.u8(this.objectId(m));
      return o;
    });

    // ReferenceType
    const member = (f: JField | JMethod, flags: number, synthetic: boolean) => (f.access & flags) | (synthetic ? MOD_SYNTHETIC : 0);
    def(2, 1, (i) => new Out().str(sig(this.cls(i))));
    def(2, 2, (i) => new Out().u8(this.objectId(this.cls(i).loader)));
    def(2, 3, (i) => new Out().u4(vm.classModifiers(this.cls(i))));
    const fieldsOf = (generic: boolean) => (i: In) => {
      const c = this.cls(i);
      const o = new Out().u4(c.fields.length);
      for (const f of c.fields) {
        o.u8(this.fieldId(f)).str(f.name).str(f.desc);
        if (generic) o.str(this.memberGeneric(f.attrs, c));
        o.u4(member(f, FIELD_FLAGS, (f.access & 0x1000) !== 0));
      }
      return o;
    };
    def(2, 4, fieldsOf(false));
    def(2, 14, fieldsOf(true));
    const methodsOf = (generic: boolean) => (i: In) => {
      const c = this.cls(i);
      const o = new Out().u4(c.methods.length);
      for (const m of c.methods) {
        o.u8(this.methodId(m)).str(m.name).str(m.desc);
        if (generic) o.str(this.memberGeneric(m.attrs, c));
        o.u4(member(m, METHOD_FLAGS, (m.access & 0x1000) !== 0));
      }
      return o;
    };
    def(2, 5, methodsOf(false));
    def(2, 15, methodsOf(true));
    def(2, 6, (i) => {
      this.cls(i);
      const n = i.u4();
      const o = new Out().u4(n);
      for (let k = 0; k < n; k++) {
        const f = this.field(i);
        if (!f.isStatic) fail(E.INVALID_FIELDID);
        this.putTagged(o, f.desc, f.cls.statics[f.slot]);
      }
      return o;
    });
    def(2, 7, (i) => new Out().str(sourceFile(this.cls(i)) ?? fail(E.ABSENT_INFORMATION)));
    def(2, 8, (i) => {
      const cs = this.nested(this.cls(i));
      const o = new Out().u4(cs.length);
      for (const c of cs) o.u1(typeTag(c)).u8(this.typeId(c));
      return o;
    });
    def(2, 9, (i) => new Out().u4(this.statusOf(this.cls(i))));
    def(2, 10, (i) => {
      const c = this.cls(i);
      const o = new Out().u4(c.interfaces.length);
      for (const x of c.interfaces) o.u8(this.typeId(x));
      return o;
    });
    def(2, 11, (i) => new Out().u8(this.objectId(vm.mirror(this.cls(i)))));
    def(2, 12, (i) => {
      this.cls(i);
      fail(E.ABSENT_INFORMATION);
    });
    def(2, 13, (i) => {
      const c = this.cls(i);
      return new Out().str(sig(c)).str(this.genericOf(c));
    });
    def(2, 16, () => fail(E.NOT_IMPLEMENTED));
    def(2, 17, (i) => {
      const c = this.cls(i);
      if (!c.cf) fail(E.ABSENT_INFORMATION);
      return new Out().u4(c.cf!.major).u4(c.cf!.minor);
    });
    def(2, 18, () => fail(E.NOT_IMPLEMENTED));
    def(2, 19, (i) => new Out().u8(this.objectId(vm.moduleOf(this.cls(i)))));

    // ClassType, ArrayType, InterfaceType
    def(3, 1, (i) => new Out().u8(((c) => (c.superclass ? this.typeId(c.superclass) : 0))(this.cls(i))));
    def(3, 2, (i) => {
      const c = this.cls(i);
      for (let n = i.u4(); n > 0; n--) {
        const f = this.field(i);
        if (!f.isStatic) fail(E.INVALID_FIELDID);
        f.cls.statics[f.slot] = this.take(i, f.desc.charCodeAt(0));
      }
      void c;
    });
    def(3, 3, (i) => {
      const c = this.cls(i), t = this.thread(i), m = this.method(i);
      return this.invoke(t, m, null, this.args(i, m), i.i4(), c);
    });
    def(3, 4, (i) => {
      const c = this.cls(i), t = this.thread(i), m = this.method(i);
      if (c.isInterface || c.isArray || (c.access & ACC_ABSTRACT) !== 0 || m.name !== "<init>" || m.cls !== c) fail(E.INVALID_CLASS);
      const args = this.args(i, m);
      const obj = vm.newObject(c);
      return this.invoke(t, m, obj, args, i.i4(), c, obj);
    });
    def(4, 1, (i) => {
      const c = this.cls(i), n = i.i4();
      if (!c.isArray || n < 0) fail(E.INVALID_ARRAY);
      const a = vm.newArray(c.component!, n);
      return new Out().u1(TAG.ARRAY).u8(this.objectId(a));
    });
    def(5, 1, (i) => {
      const c = this.cls(i), t = this.thread(i), m = this.method(i);
      return this.invoke(t, m, null, this.args(i, m), i.i4(), c);
    });

    // Method
    const code = (i: In) => {
      this.cls(i);
      const m = this.method(i);
      if (m.isNative) fail(E.NATIVE_METHOD);
      return m;
    };
    def(6, 1, (i) => {
      const m = code(i);
      if (!m.code) fail(E.ABSENT_INFORMATION);
      const lines = m.code!.lines ?? [];
      const o = new Out().u8(0).u8(m.code!.code.length - 1).u4(lines.length / 2);
      for (let k = 0; k < lines.length; k += 2) o.u8(lines[k]).u4(lines[k + 1]);
      return o;
    });
    const variables = (generic: boolean) => (i: In) => {
      const m = code(i);
      const raw = m.code?.localVars;
      // as JVMTI: a method with no table has an empty one when another method of its class has one
      if (!raw) {
        if (!m.cls.methods.some((x) => x.code?.localVars)) fail(E.ABSENT_INFORMATION);
        return new Out().u4(m.argSlots).u4(0);
      }
      const cp = m.cls.cf!.cp;
      const n = (raw[0] << 8) | raw[1];
      const o = new Out().u4(m.argSlots).u4(n);
      for (let k = 0, p = 2; k < n; k++, p += 10) {
        const u2 = (at: number) => (raw![at] << 8) | raw![at + 1];
        o.u8(u2(p)).str(utf8(cp, u2(p + 4))).str(utf8(cp, u2(p + 6)));
        if (generic) o.str("");
        o.u4(u2(p + 2)).u4(u2(p + 8));
      }
      return o;
    };
    def(6, 2, variables(false));
    def(6, 5, variables(true));
    def(6, 3, (i) => {
      this.cls(i);
      const m = this.method(i);
      const c = m.code;
      const b = c ? c.original ?? c.code : new Uint8Array(0);
      return new Out().u4(b.length).bytes(b);
    });
    // a location in an obsolete method has method id 0; every other id is a current method
    def(6, 4, (i) => {
      this.cls(i);
      const id = i.u8();
      if (id !== 0) this.methods.get(id) ?? fail(E.INVALID_METHODID);
      return new Out().u1(id === 0 ? 1 : 0);
    });

    // ObjectReference
    def(9, 1, (i) => {
      const c = this.object(i).cls;
      return new Out().u1(typeTag(c)).u8(this.typeId(c));
    });
    def(9, 2, (i) => {
      const obj = this.object(i), n = i.u4();
      const o = new Out().u4(n);
      for (let k = 0; k < n; k++) {
        const f = this.field(i);
        if (!f.isStatic && !obj.cls.allSupers().has(f.cls)) fail(E.INVALID_FIELDID);
        this.putTagged(o, f.desc, f.isStatic ? f.cls.statics[f.slot] : obj[f.key]);
      }
      return o;
    });
    def(9, 3, (i) => {
      const obj = this.object(i);
      for (let n = i.u4(); n > 0; n--) {
        const f = this.field(i);
        const v = this.take(i, f.desc.charCodeAt(0));
        if (f.isStatic) f.cls.statics[f.slot] = v;
        else if (obj.cls.allSupers().has(f.cls)) obj[f.key] = v;
        else fail(E.INVALID_FIELDID);
      }
    });
    def(9, 5, () => fail(E.NOT_IMPLEMENTED));
    def(9, 6, (i) => {
      const obj = this.object(i), t = this.thread(i), c = this.cls(i), m = this.method(i);
      const args = this.args(i, m);
      const options = i.i4();
      let target = m;
      if (!m.isStatic && !m.isPrivate && (options & INVOKE_NONVIRTUAL) === 0) target = obj.cls.selectMethod(m.key) ?? m;
      return this.invoke(t, target, m.isStatic ? null : obj, args, options, c);
    });
    def(9, 7, (i) => void this.object(i));
    def(9, 8, (i) => void this.object(i));
    def(9, 9, (i) => {
      this.object(i);
      return new Out().u1(0);
    });
    def(9, 10, () => fail(E.NOT_IMPLEMENTED));

    // StringReference
    def(10, 1, (i) => {
      const o = this.object(i);
      if (o.cls.name !== "java/lang/String") fail(E.INVALID_STRING);
      return new Out().str(vm.jsString(o));
    });

    // ThreadReference
    def(11, 1, (i) => new Out().str(this.thread(i).name));
    def(11, 2, (i) => void this.suspendThread(this.thread(i)));
    def(11, 3, (i) => void this.resumeThread(this.thread(i)));
    def(11, 4, (i) => {
      const t = this.thread(i);
      const status = this.atEvent.has(t) && t.state !== TERMINATED ? 1 : this.threadStatus(t);
      return new Out().u4(status).u4(t.suspends > 0 ? 1 : 0);
    });
    def(11, 5, (i) => new Out().u8(this.objectId(this.groupOf(this.thread(i)))));
    def(11, 6, (i) => {
      const t = this.thread(i), start = i.i4(), len = i.i4();
      this.suspended(t);
      const fs = this.javaFrames(t);
      if (start < 0 || start > fs.length || len < -1) fail(E.INVALID_INDEX);
      const part = fs.slice(start, len === -1 ? undefined : start + len);
      const o = new Out().u4(part.length);
      for (const f of part) {
        o.u8(this.frameId(t, f));
        this.location(o, f);
      }
      return o;
    });
    def(11, 7, (i) => {
      const t = this.thread(i);
      this.suspended(t);
      return new Out().u4(this.javaFrames(t).length);
    });
    def(11, 8, (i) => {
      this.thread(i);
      return new Out().u4(0);
    });
    def(11, 9, (i) => {
      this.thread(i);
      return new Out().u1(TAG.OBJECT).u8(0);
    });
    def(11, 10, (i) => {
      const t = this.thread(i), exc = this.object(i);
      if (!hasSuper(exc.cls, "java/lang/Throwable")) fail(E.INVALID_OBJECT);
      t.pushNative(rethrow(exc), null, "V", false);
      t.wake?.();
    });
    def(11, 11, (i) => {
      const t = this.thread(i);
      t.interrupted = true;
      t.wake?.();
    });
    def(11, 12, (i) => new Out().u4(this.thread(i).suspends));
    def(11, 13, () => fail(E.NOT_IMPLEMENTED));
    def(11, 14, () => fail(E.NOT_IMPLEMENTED));
    def(11, 15, (i) => {
      this.thread(i);
      return new Out().u1(0);
    });

    // ThreadGroupReference
    def(12, 1, (i) => new Out().str(((g) => {
      const n = vm.getField(g, "java/lang/ThreadGroup", "name");
      return n ? vm.jsString(n) : "";
    })(this.group(i))));
    def(12, 2, (i) => new Out().u8(this.objectId(this.parentOf(this.group(i)))));
    def(12, 3, (i) => {
      const g = this.group(i);
      const threads = this.liveThreads().filter((t) => this.groupOf(t) === g);
      const groups = new Set<JObject>();
      for (const t of this.liveThreads()) {
        for (let x = this.groupOf(t); x; x = this.parentOf(x)) if (this.parentOf(x) === g) groups.add(x);
      }
      const n: number = vm.getField(g, "java/lang/ThreadGroup", "ngroups");
      const strong: JArray | null = vm.getField(g, "java/lang/ThreadGroup", "groups");
      for (let k = 0; strong && k < n; k++) if (strong.a[k]) groups.add(strong.a[k] as JObject);
      const o = new Out().u4(threads.length);
      for (const t of threads) o.u8(this.objectId(t.obj));
      o.u4(groups.size);
      for (const x of groups) o.u8(this.objectId(x));
      return o;
    });

    // ArrayReference
    def(13, 1, (i) => new Out().u4(this.array(i).a.length));
    def(13, 2, (i) => {
      const a = this.array(i), first = i.i4(), n = i.i4();
      if (first < 0 || n < 0 || first + n > a.a.length) fail(E.INVALID_LENGTH);
      const desc = a.cls.component!.desc;
      const o = new Out();
      if (desc[0] === "L" || desc[0] === "[") {
        o.u1(TAG.OBJECT).u4(n);
        for (let k = 0; k < n; k++) this.tagged(o, (a.a as (JObject | null)[])[first + k]);
      } else {
        o.u1(desc.charCodeAt(0)).u4(n);
        for (let k = 0; k < n; k++) this.put(o, desc, (a.a as any)[first + k]);
      }
      return o;
    });
    def(13, 3, (i) => {
      const a = this.array(i), first = i.i4(), n = i.i4();
      if (first < 0 || n < 0 || first + n > a.a.length) fail(E.INVALID_LENGTH);
      const tag = a.cls.component!.desc.charCodeAt(0);
      for (let k = 0; k < n; k++) (a.a as any)[first + k] = this.take(i, tag === TAG.ARRAY ? TAG.OBJECT : tag);
    });

    // ClassLoaderReference
    def(14, 1, (i) => {
      const l = this.object(i);
      const cs = [...vm.loaderClasses(l).values()];
      const o = new Out().u4(cs.length);
      for (const c of cs) o.u1(typeTag(c)).u8(this.typeId(c));
      return o;
    });

    // EventRequest
    def(15, 1, (i) => this.setRequest(i));
    def(15, 2, (i) => {
      const kind = i.u1(), id = i.u4();
      const req = this.requests.get(id);
      if (req && req.kind === kind) this.removeRequest(req);
    });
    def(15, 3, () => {
      for (const req of [...this.requests.values()]) if (req.kind === EV.BREAKPOINT) this.removeRequest(req);
    });

    // StackFrame
    def(16, 1, (i) => {
      const { f } = this.frame(i), n = i.u4();
      const o = new Out().u4(n);
      for (let k = 0; k < n; k++) {
        const slot = i.u4(), tag = i.u1();
        if (!f.locals) fail(E.OPAQUE_FRAME);
        if (slot >= f.locals.length) fail(E.INVALID_SLOT);
        const v = f.locals[slot];
        const desc = String.fromCharCode(tag);
        if (tag === TAG.OBJECT || tag === TAG.ARRAY || tag === TAG.STRING || tag === TAG.THREAD || tag === TAG.THREAD_GROUP || tag === TAG.CLASS_LOADER || tag === TAG.CLASS_OBJECT) this.tagged(o, v ?? null);
        else {
          o.u1(tag);
          this.put(o, desc, v ?? (desc === "J" ? 0n : 0));
        }
      }
      return o;
    });
    def(16, 2, (i) => {
      const { f } = this.frame(i);
      for (let n = i.u4(); n > 0; n--) {
        const slot = i.u4(), v = this.takeTagged(i);
        if (!f.locals) fail(E.OPAQUE_FRAME);
        if (slot >= f.locals.length) fail(E.INVALID_SLOT);
        f.locals[slot] = v;
      }
    });
    def(16, 3, (i) => {
      const self = this.thisOf(this.frame(i).f);
      return new Out().u1(this.tagOf(self)).u8(this.objectId(self));
    });
    def(16, 4, (i) => {
      const t = this.thread(i);
      const e = this.frames.get(i.u8());
      if (!e || e.t !== t || !t.frames.includes(e.f)) fail(E.INVALID_FRAMEID);
      this.suspended(t);
      // one frame at a time as libjdwp pops them, so an error keeps the frames above popped
      let popped: Frame | number;
      do popped = this.dbg.popFrame(t);
      while (popped instanceof Frame && popped !== e!.f && t.frames.includes(e!.f));
      this.dropFrameIds(t);
      const s = this.steps.get(t);
      if (s) this.initStep(t, s);
      if (!(popped instanceof Frame)) fail(popped);
    });

    // ClassObjectReference, ModuleReference
    def(17, 1, (i) => {
      const o = this.object(i);
      if (o.cls.name !== "java/lang/Class") fail(E.INVALID_OBJECT);
      const c = vm.classOf(o);
      return new Out().u1(typeTag(c)).u8(this.typeId(c));
    });
    const module = (i: In) => {
      const o = this.object(i);
      return o.cls.name === "java/lang/Module" ? o : fail(E.INVALID_MODULE);
    };
    def(18, 1, (i) => {
      const n = vm.getField(module(i), "java/lang/Module", "name");
      return new Out().str(n ? vm.jsString(n) : "");
    });
    def(18, 2, (i) => new Out().u8(this.objectId(vm.getField(module(i), "java/lang/Module", "loader"))));
  }

  // ---- invocation -------------------------------------------------------------

  private args(i: In, m: JMethod): any[] {
    const n = i.u4();
    if (n !== m.params.length) fail(E.ILLEGAL_ARGUMENT);
    const args: any[] = [];
    for (let k = 0; k < n; k++) args.push(this.takeTagged(i));
    return args;
  }

  // Runs m in t, which an event has stopped. The reply carries the return value
  // (or the new object) and the exception.
  private invoke(t: JThread, m: JMethod, recv: JObject | null, args: any[], options: number, c: JClass, created?: JObject): Promise<Out> {
    if (!this.atEvent.has(t) || t.suspends === 0 || t.state !== RUNNABLE) fail(E.INVALID_THREAD);
    if (this.invoking.has(t)) fail(E.ALREADY_INVOKING);
    if (!m.isStatic && recv === null) fail(E.INVALID_OBJECT);
    if (m.isAbstract) fail(E.INVALID_METHODID);
    void c;
    this.invoking.add(t);
    const all = (options & INVOKE_SINGLE_THREADED) === 0;
    return this.dbg.invoke(t, m, recv ? [recv, ...args] : args, all).then(({ value, exc }) => {
      this.invoking.delete(t);
      const o = new Out();
      if (created) this.tagged(o, exc ? null : created);
      else this.putTagged(o, m.ret, m.ret === "V" ? undefined : value === true ? 1 : value === false ? 0 : value);
      this.tagged(o, exc);
      return o;
    });
  }
}

// ---- starting -----------------------------------------------------------------

// Starts the agent on the main thread before it loads the main class: listens,
// and with suspend=y waits for the debugger. Ends the VM if the agent cannot start.
export function* startJdwp(vm: JVM, t: JThread, spec: string): NativeGen {
  let agent: Agent;
  try {
    const opts = parseJdwp(spec);
    const system = vm.loadBootOrFail("java/lang/System");
    const get = system.methodMap.get("getProperty(Ljava/lang/String;)Ljava/lang/String;")!;
    const props: string[] = [];
    for (const k of ["java.version", "java.vm.name", "java.vm.info"]) {
      const v = yield t.call(get, vm.str(k));
      props.push(v ? vm.jsString(v) : "<unknown>");
    }
    agent = new Agent(vm, opts, t, { version: props[0], name: props[1], info: props[2] });
    agent.dbg = vm.debugger = new Debugger(vm, agent);
    // compiled code predates the record of what it inlines
    for (const c of agent.allClasses()) for (const m of c.methods) m.jit = null;
    if (!opts.server) throw initFailed("202: connect failed: Connection refused");
    yield* agent.listen(t);
  } catch (e) {
    if (!(e instanceof JdwpOptionError)) throw e;
    vm.opts.stderr(new TextEncoder().encode(e.message + "\n"));
    vm.debugger = null;
    vm.halt(e.exit);
    return;
  }
  if (agent.opts.suspend) yield t.block(agent.waitForDebugger());
}
