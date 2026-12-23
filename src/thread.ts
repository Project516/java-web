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
  // called directly by compiled code, which takes the return value from t.ret
  direct = false;
  // index in its thread's pool of direct-call frames, or -1
  poolSlot = -1;
  // a pooled frame that holds no values and no monitor: a call can take it as
  // it is, and returns without the run loop
  ready = false;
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

let nextId = 1;

export class JThread {
  readonly vm: JVM;
  readonly id = nextId++;
  obj: JObject | null = null;
  // The frames are stack[0, depth). A compiled call leaves its pooled frame in
  // its slot when it returns, so that calls only move depth.
  stack: (AnyFrame | null)[] = [];
  depth = 0;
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
  // return value of a direct compiled call, and the frame count when the
  // run loop last entered compiled code
  ret: any = undefined;
  private runBase = 0;
  // enter takes a ready frame below this depth
  private enterLimit = 0;
  // the exception of a direct compiled call that returned UNWIND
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

  // Frames for direct compiled calls, reused by stack depth. A frame that
  // suspends leaves the pool, so the pool never keeps the values it spilled.
  private pool: (Frame | null)[] = [];

  // A copy of the frames, bottom first.
  get frames(): AnyFrame[] {
    return this.stack.slice(0, this.depth) as AnyFrame[];
  }

  push(f: AnyFrame) {
    const d = this.depth++;
    if (d < this.stack.length) this.stack[d] = f;
    else this.stack.push(f);
  }

  pop(): AnyFrame | undefined {
    if (this.depth === 0) return undefined;
    const d = --this.depth, f = this.stack[d]!;
    const pooled = d < this.pool.length ? this.pool[d] : null;
    if (f !== pooled) this.stack[d] = pooled;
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

  // The pushed frame of a direct call to compiled m, or null when the call
  // goes through the run loop: the stack is too deep or the monitor is taken.
  // It runs for every call, so the frame left ready in the slot is taken first.
  enter(m: JMethod, recv: JObject | null): Frame | null {
    const d = this.depth;
    if (d < this.enterLimit) {
      const f = this.stack[d] as Frame | null;
      if (f !== null && f.ready && !m.isSynchronized) {
        if (f.m !== m) {
          f.m = m;
          f.code = m.code!.code;
        }
        f.pc = 0;
        this.depth = d + 1;
        return f;
      }
    }
    return this.enterSlow(m, recv);
  }

  private enterSlow(m: JMethod, recv: JObject | null): Frame | null {
    const d = this.depth;
    if (d - this.base >= MAX_DIRECT || d >= this.stackLimit) return null;
    let lock: JObject | null = null;
    if (m.isSynchronized) {
      lock = m.isStatic ? this.vm.mirror(m.cls) : recv!;
      if (!this.vm.tryMonitorEnter(this, lock)) return null;
    }
    const f = this.pool[d] ?? this.pooled(m, d);
    if (f.m !== m) {
      f.m = m;
      f.code = m.code!.code;
    }
    f.pc = 0;
    // only what a call or a spill left in it: this runs for every synchronized call
    if (f.locals !== null) {
      f.locals = null as any;
      f.stack = null as any;
      f.sp = 0;
      f.needLock = false;
      f.direct = true;
    }
    if (f.lock !== lock) f.lock = lock;
    f.ready = !m.isSynchronized;
    if (this.stack[d] === f) this.depth = d + 1;
    else this.push(f);
    if (d >= this.enterLimit) {
      // enter reads the slot above without a bounds check of its own
      if (this.depth === this.stack.length) this.stack.push(null);
      this.enterLimit = Math.min(this.base + MAX_DIRECT, this.stackLimit, this.stack.length);
    }
    return f;
  }

  // A new frame for slot d of the pool.
  private pooled(m: JMethod, d: number): Frame {
    // filled without holes, which would make V8 store it as a dictionary
    while (this.pool.length < d) this.pool.push(null);
    const f = new Frame(m, true);
    f.poolSlot = d;
    f.direct = true;
    this.pool[d] = f;
    return f;
  }

  // A direct frame whose call suspended: the run loop finishes it like any frame.
  unpool(f: Frame) {
    f.direct = false;
    f.ready = false;
    const d = f.poolSlot;
    if (this.pool[d] !== f) return;
    this.pool[d] = null;
    if (d >= this.depth && this.stack[d] === f) this.stack[d] = null;
  }

  get stackLimit(): number { return this.maxDepth; }
  set stackLimit(n: number) {
    this.maxDepth = n;
    this.enterLimit = 0;
  }

  get base(): number { return this.runBase; }
  set base(n: number) {
    this.runBase = n;
    this.enterLimit = Math.min(n + MAX_DIRECT, this.maxDepth, this.stack.length);
  }

  get top(): AnyFrame {
    return this.stack[this.depth - 1] as AnyFrame;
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
