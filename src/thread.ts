// Java threads are green threads: each has its own frame stack and the
// scheduler interleaves them at instruction boundaries.

import type { JMethod, JObject } from "./runtime.ts";
import type { JVM } from "./jvm.ts";

export class Frame {
  m: JMethod;
  code: Uint8Array;
  // While this frame is calling out, pc stays on the invoke instruction.
  pc = 0;
  sp = 0;
  // null for frames of direct compiled calls until they spill
  locals: any[];
  stack: any[];
  // monitor taken by a synchronized method, and whether it is still owed
  lock: JObject | null = null;
  needLock = false;
  // called by compiled code, which takes it over: its return value goes to
  // t.ret, and an exception that pops it is thrown to the caller
  direct = false;
  // made by a stack walk for a compiled call that has no frame of its own
  mat = false;
  constructor(m: JMethod, lazy = false) {
    const code = m.code!;
    this.m = m;
    this.code = code.code;
    this.locals = lazy ? (null as any) : new Array(code.maxLocals);
    this.stack = lazy ? (null as any) : new Array(code.maxStack + 2);
  }
}

// A promise that never rejects and calls its waiter inside resolve, not in a
// microtask, so a thread blocked on one is runnable again in the same
// scheduler turn as the thread that woke it. It holds one waiter: only
// t.block consumes it.
export class Signal<T = void> implements PromiseLike<T> {
  private settled = false;
  private value: T | undefined;
  private waiter: ((v: T) => void) | null = null;
  constructor(executor: (resolve: (v?: T) => void) => void) {
    executor((v) => {
      if (this.settled) return;
      this.settled = true;
      this.value = v;
      const w = this.waiter;
      this.waiter = null;
      w?.(v as T);
    });
  }
  then(ok?: ((v: T) => any) | null): any {
    if (!ok) return;
    if (this.settled) ok(this.value as T);
    else this.waiter = ok;
  }
}

// What a generator native can yield. "resume" waits for frames the native
// pushed itself to return to it. "yield" ends the thread's turn.
export type Request =
  // with tail, the method takes the place of the native's frame and returns to
  // its caller, so a virtual thread that blocks in the method can unmount
  | { kind: "invoke"; m: JMethod; args: any[]; tail?: boolean }
  | { kind: "wait"; promise: PromiseLike<any> }
  | { kind: "yield" }
  | { kind: "resume" }
  // unmounts the mounted virtual thread, frames of this native included; it
  // continues from the yield when the virtual thread is mounted again
  | { kind: "unmount" };

export type NativeGen = Generator<Request, any, any>;

// Runs JS code that calls back into Java. The generator yields Requests and
// its return value goes to the caller frame.
export class NativeFrame {
  readonly gen: NativeGen;
  // native method this frame implements, or null for VM-internal work
  readonly m: JMethod | null;
  // return type descriptor delivered to the caller ("V" for nothing)
  readonly ret: string;
  // when set, the caller re-executes its current instruction instead of
  // taking a return value (used for class loading and initialization)
  readonly reexec: boolean;
  input: any = undefined;
  thrown: JObject | null = null;
  // set on the frame of Continuation.enterSpecial while its continuation is mounted
  entry: { cont: JObject; virtual: boolean } | null = null;
  constructor(gen: NativeGen, m: JMethod | null, ret: string, reexec: boolean) {
    this.gen = gen;
    this.m = m;
    this.ret = ret;
    this.reexec = reexec;
  }
}

export type AnyFrame = Frame | NativeFrame;

// JavaThrow and PendingThrow are control flow: V8 would capture a JS stack
// trace for each, which costs more than the throw and is never read.
const limitTraces = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit")?.writable === true;

// A Java exception in flight through JS code.
export class JavaThrow extends Error {
  readonly obj: JObject;
  constructor(obj: JObject) {
    const limit = Error.stackTraceLimit;
    if (limitTraces) Error.stackTraceLimit = 0;
    super("java exception");
    if (limitTraces) Error.stackTraceLimit = limit;
    this.obj = obj;
  }
}

// Thrown by JS code that wants a new Java exception; the interpreter
// constructs it with its real constructor before throwing it.
export class PendingThrow extends Error {
  readonly cls: string;
  readonly msg: string | null;
  // a constructor other than (String) or (), with its arguments
  readonly ctor?: { desc: string; args: any[] };
  // bytecode position of the failing instruction, set by compiled code
  pc?: number;
  // the native method that threw it, which its stack trace starts with
  native?: JMethod;
  constructor(cls: string, msg: string | null = null, ctor?: { desc: string; args: any[] }) {
    const limit = Error.stackTraceLimit;
    if (limitTraces) Error.stackTraceLimit = 0;
    super(`${cls}: ${msg}`);
    if (limitTraces) Error.stackTraceLimit = limit;
    this.cls = cls;
    this.msg = msg;
    this.ctor = ctor;
  }
}

export function fromNative(e: unknown, m: JMethod): unknown {
  if (e instanceof PendingThrow && !m.intrinsic && !m.polymorphic) e.native ??= m;
  return e;
}

export const RUNNABLE = 0, WAITING = 1, TERMINATED = 2;

// JVMTI thread status values stored in Thread.FieldHolder.threadStatus
export const STATUS_NEW = 0, STATUS_RUNNABLE = 5, STATUS_TERMINATED = 2;
export const STATUS_SLEEPING = 0x00e1, STATUS_WAITING = 0x0191, STATUS_TIMED_WAITING = 0x01a1;
export const STATUS_PARKED = 0x0291, STATUS_PARKED_TIMED = 0x02a1, STATUS_BLOCKED = 0x0401;

// compiled frames nested on one JS stack before calls go through the run loop
export const MAX_DIRECT = 120;

// more than any thread's stackLimit
const SLOTS = 16384;
// By index in the frame stack of the running thread: the call site of the
// compiled method there, or 0 for a frame that is no running compiled code.
// One thread runs compiled code at a time, so all share these. A site is a
// method's id and a pc: storing a number needs no GC write barrier, which a
// pointer pays for on every call while the engine marks.
export const SITES = new Int32Array(SLOTS);
const PC_BITS = 13;
// the monitor that a synchronized method without a frame holds, by index
export const LOCKS: (JObject | null)[] = new Array(SLOTS).fill(null);
// compiled code at an index below LIMIT.at calls compiled code directly
export const LIMIT = { at: 0 };
// The methods of call sites, by id; weak, as a class can be unloaded. A
// redefined method keeps its id: the debugger redefines between turns, when no
// compiled code is on the JS stack.
const siteMethods: (WeakRef<JMethod> | null)[] = [null];
const siteIds = new WeakMap<JMethod, number>();

// The call site at pc 0 of m, whose compiled code holds m; add a pc to it.
export function siteBase(m: JMethod): number {
  let id = siteIds.get(m);
  if (id === undefined) {
    if (siteMethods.length >= 2 ** (31 - PC_BITS)) throw new Error("too many compiled methods");
    siteIds.set(m, (id = siteMethods.push(new WeakRef(m)) - 1));
  }
  return id << PC_BITS;
}

export function siteAt(site: number, pc: number): number { return (site >>> PC_BITS << PC_BITS) | pc; }
export function sitePc(site: number): number { return site & ((1 << PC_BITS) - 1); }
export function siteMethod(site: number): JMethod { return siteMethods[site >>> PC_BITS]!.deref()!; }

// no compiled code is on the JS stack
const NONE = 1 << 30;

let nextId = 1;

export class JThread {
  readonly vm: JVM;
  readonly id = nextId++;
  obj: JObject | null = null;
  // The frames are stack[0, depth). A method that compiled code calls has no
  // frame: its slot is empty until the stack is looked at, when a frame without
  // locals is made from SITES, or until it leaves compiled code and builds its
  // own. So while compiled code runs, depth and these slots are only right
  // where it calls into the runtime.
  slots: (AnyFrame | null)[] = [];
  depth = 0;
  // the frame count when the run loop entered the compiled code that is running
  base = NONE;
  // waiting to enter a monitor
  blockedOnMonitor = false;
  // the monitor it is blocked entering, and the one it is in wait() on
  pendingOn: JObject | null = null;
  waitingOn: JObject | null = null;
  // contended monitor entries, and waits and sleeps, for ThreadInfo
  blockedCount = 0;
  waitedCount = 0;
  // Continuation.pin() depth
  pins = 0;
  // monitors a mounted virtual thread took, which move to the virtual thread when it unmounts
  owned: JObject[] = [];
  // set when a mounted virtual thread must unmount instead of blocking on this monitor
  unmounting: JObject | null = null;
  // the virtual thread mounted on this carrier thread, if any
  mounted: JObject | null = null;
  // Thread.scopedValueCache
  scopedValueCache: JObject | null = null;
  state = RUNNABLE;
  daemon = false;
  parkPermit = false;
  // frame count that triggers StackOverflowError
  private maxDepth = 6000;
  // return value of a frame that compiled code took over
  ret: any = undefined;
  // the exception of a compiled call that returned without a result
  thrown: JObject | null = null;
  // what is left of the run loop's budget while compiled code runs: its
  // loops and the calls it interprets in place spend it
  slice = 0;
  // instructions of its next turn, and the VM's count of short turns when it last ran
  quantum = 0;
  shortSeen = 0;
  // its last turn ended with it still runnable
  timed = false;
  // wakes the thread early from sleep, park or wait, for interrupt/unpark
  wake: (() => void) | null = null;
  // set when the bottom frame finishes
  onExit: (() => void) | null = null;
  // debugger state (src/debug.ts): suspensions, whether it steps, and the exception it reported last
  suspends = 0;
  stepping = false;
  excReported: JObject | null = null;
  constructor(vm: JVM) {
    this.vm = vm;
  }

  get stack(): (AnyFrame | null)[] {
    if (this.base !== NONE) for (let i = Math.max(this.base - 1, 0); i < this.depth; i++) this.refresh(i);
    return this.slots;
  }

  // Brings slot i up to date with the compiled code running at it.
  private refresh(i: number) {
    const s = SITES[i];
    if (!s) return;
    let f = this.slots[i] as Frame | null | undefined;
    if (f && !f.mat) {
      f.pc = sitePc(s);
      return;
    }
    const m = siteMethod(s);
    if (!f) this.put(i, (f = new Frame(m, true)));
    f.m = m;
    f.code = m.code!.code;
    f.pc = sitePc(s);
    f.lock = m.isSynchronized ? LOCKS[i] : null;
    f.direct = true;
    f.mat = true;
  }

  // A copy of the frames, bottom first.
  get frames(): AnyFrame[] {
    return this.stack.slice(0, this.depth) as AnyFrame[];
  }

  put(d: number, f: AnyFrame) {
    // filled without holes, which would make V8 store it as a dictionary
    while (this.slots.length < d) this.slots.push(null);
    this.slots[d] = f;
  }

  push(f: AnyFrame) {
    const d = this.depth++;
    SITES[d] = 0;
    this.put(d, f);
  }

  pop(): AnyFrame | undefined {
    if (this.depth === 0) return undefined;
    const f = this.top;
    this.slots[--this.depth] = null;
    return f;
  }

  truncate(depth: number) {
    while (this.depth > depth) this.pop();
  }

  // Removes count frames from index at on.
  take(at: number, count: number): AnyFrame[] {
    const above = this.stack.slice(at, this.depth) as AnyFrame[];
    this.truncate(at);
    for (let i = count; i < above.length; i++) this.push(above[i]);
    above.length = count;
    return above;
  }

  // The run loop is about to run compiled code for the top frame.
  enterCompiled() {
    this.base = this.depth;
    SITES[this.depth - 1] = 0;
    this.limit();
  }

  leftCompiled() {
    this.base = NONE;
    // empty when a JS error escaped compiled code, which left no frames there
    while (this.depth > 0 && !this.slots[this.depth - 1]) this.depth--;
  }

  private limit() {
    LIMIT.at = Math.min(this.base + MAX_DIRECT, this.maxDepth) - 1;
  }

  get stackLimit(): number { return this.maxDepth; }
  set stackLimit(n: number) {
    this.maxDepth = n;
    if (this.base !== NONE) this.limit();
  }

  get top(): AnyFrame {
    const i = this.depth - 1;
    if (i >= this.base - 1) this.refresh(i);
    return this.slots[i] as AnyFrame;
  }

  get name(): string {
    if (!this.obj) return `thread-${this.id}`;
    const n = this.vm.getField(this.obj, "java/lang/Thread", "name");
    return n ? this.vm.jsString(n) : `thread-${this.id}`;
  }

  get interrupted(): boolean {
    return !!this.obj && this.vm.getField(this.obj, "java/lang/Thread", "interrupted") === 1;
  }

  set interrupted(v: boolean) {
    if (this.obj) this.vm.setField(this.obj, "java/lang/Thread", "interrupted", v ? 1 : 0);
  }

  pushNative(gen: NativeGen, m: JMethod | null, ret: string, reexec: boolean) {
    this.push(new NativeFrame(gen, m, ret, reexec));
  }

  // Blocks the thread until the promise settles. Resolves to the value, or
  // throws into the generator when the promise rejects with a JavaThrow.
  block(promise: PromiseLike<any>): Request {
    return { kind: "wait", promise };
  }

  // A Request to call a method directly (no virtual dispatch).
  call(m: JMethod, ...args: any[]): Request {
    return { kind: "invoke", m, args };
  }

  // A Request to end the native with a call to the Java method m, whose result is the native's.
  tailCall(m: JMethod, ...args: any[]): Request {
    return { kind: "invoke", m, args, tail: true };
  }

  // A Request to call a method through virtual dispatch on args[0].
  callVirtual(recv: JObject, name: string, desc: string, ...args: any[]): Request {
    const m = recv.cls.selectMethod(name + desc);
    if (!m) throw new Error(`no method ${name}${desc} in ${recv.cls.name}`);
    return { kind: "invoke", m, args: [recv, ...args] };
  }
}
