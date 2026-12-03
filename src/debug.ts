// What a debugger agent needs from the VM, as JVMTI gives it to HotSpot's
// JDWP agent: breakpoints, single steps, thread suspension, events, frames
// and method invocation in a suspended thread. src/jdwp.ts speaks JDWP over it.
//
// A breakpoint replaces its instruction's opcode with 0xca (the JVM spec's
// reserved breakpoint opcode) in the method's own copy of its bytecode, so
// methods without breakpoints run as before. A method with a breakpoint runs
// in the interpreter, and compiled code that inlined it is dropped. A thread
// that steps runs every frame in the interpreter, one instruction at a time.
// Threads stop between scheduler turns, when compiled code has spilled its
// state into ordinary frames, so a suspended thread's frames hold its locals.

import { Frame, JavaThrow, NativeFrame, RUNNABLE } from "./thread.ts";
import type { AnyFrame, JThread, NativeGen } from "./thread.ts";
import type { JClass, JMethod, JObject } from "./runtime.ts";
import { INITIALIZED, sched } from "./runtime.ts";
import type { JVM } from "./jvm.ts";
import { dropInlined, hooks } from "./jit.ts";

export const BREAKPOINT = 0xca;

// The agent's side. A handler that returns true has suspended the thread
// (with suspend()), which then stops before running further.
export interface DebugEvents {
  breakpoint(t: JThread, f: Frame): boolean;
  // before each instruction of a stepping thread, in f, its top frame
  step(t: JThread, f: Frame): boolean;
  // exc is thrown and about to unwind t's stack from its top frame
  exception(t: JThread, exc: JObject): boolean;
  // c is defined, by t when a Java thread runs
  classPrepare(t: JThread | null, c: JClass): void;
  threadStart(t: JThread): void;
  threadEnd(t: JThread): void;
  vmDeath(): void;
}

export class Debugger {
  readonly vm: JVM;
  readonly events: DebugEvents;
  // breakpoint pcs by method
  private readonly bps = new Map<JMethod, Set<number>>();
  // whether a method was kept from the JIT before its first breakpoint
  private readonly noJit = new Map<JMethod, boolean>();
  // the pc a frame stopped at a breakpoint, until the instruction there runs
  private readonly stopped = new WeakMap<Frame, number>();
  // bumped when the agent lets go of every thread, so invocations that end later restore nothing
  private epoch = 0;

  constructor(vm: JVM, events: DebugEvents) {
    this.vm = vm;
    this.events = events;
  }

  // ---- breakpoints ----------------------------------------------------------

  // Native and abstract methods have no bytecode, so no breakpoints; the agent
  // refuses such locations with INVALID_LOCATION before it gets here.
  setBreakpoint(m: JMethod, pc: number) {
    const code = m.code;
    if (code === null || pc >= code.code.length) return;
    let pcs = this.bps.get(m);
    if (!pcs) {
      this.bps.set(m, (pcs = new Set()));
      this.noJit.set(m, m.noJit);
      m.noJit = true;
      m.jit = null;
      dropInlined(m);
      // frames of m running now switch to the copy too
      const own = code.ownCode();
      for (const t of this.vm.threads) for (const f of t.frames) if (f instanceof Frame && f.m === m) f.code = own;
    }
    pcs.add(pc);
    code.breakpoints = pcs.size;
    code.code[pc] = BREAKPOINT;
  }

  clearBreakpoint(m: JMethod, pc: number) {
    const pcs = this.bps.get(m);
    if (!pcs?.delete(pc)) return;
    const code = m.code!;
    code.code[pc] = code.original![pc];
    code.breakpoints = pcs.size;
    if (pcs.size > 0) return;
    this.bps.delete(m);
    m.noJit = this.noJit.get(m)!;
    this.noJit.delete(m);
  }

  clearAllBreakpoints() {
    for (const [m, pcs] of [...this.bps]) for (const pc of [...pcs]) this.clearBreakpoint(m, pc);
  }

  // The interpreter met a breakpoint at f.pc. Reports it unless this is the
  // same frame and pc it stopped at last, then runs the original instruction.
  // Returns what is left of budget.
  atBreakpoint(t: JThread, f: Frame, budget: number): number {
    const pc = f.pc;
    if (this.stopped.get(f) !== pc) {
      this.stopped.set(f, pc);
      if (this.events.breakpoint(t, f)) return 0;
    }
    const patched = f.code;
    f.code = f.m.code!.original!;
    try {
      hooks.interpret(t, f, 1);
    } finally {
      f.code = patched;
    }
    // kept while the instruction waits to run again: a monitor, or class loading or
    // initialization. A branch back to the same pc ran, so it stops there again.
    const top = t.top;
    const waits = top === f && f.pc === pc && t.state !== RUNNABLE;
    if (!waits && !(top instanceof NativeFrame && top.reexec)) this.stopped.delete(f);
    return budget - 1;
  }

  // Marks f at its pc as reported, so a breakpoint there does not report again.
  reported(f: Frame) {
    this.stopped.set(f, f.pc);
  }

  hasBreakpoint(m: JMethod, pc: number): boolean {
    return this.bps.get(m)?.has(pc) ?? false;
  }

  // ---- suspension -----------------------------------------------------------

  suspend(t: JThread) {
    t.suspends++;
    if (sched.thread === t) this.vm.endTurn();
  }

  resume(t: JThread) {
    if (t.suspends === 0) return;
    if (--t.suspends === 0 && t.state === RUNNABLE) this.vm.wake(t);
  }

  // The agent lets every thread go: invocations still running do not suspend again when they end.
  release() {
    this.epoch++;
  }

  // ---- stepping -------------------------------------------------------------

  setStepping(t: JThread, on: boolean) {
    t.stepping = on;
  }

  // ---- exceptions -----------------------------------------------------------

  // exc starts to unwind t's stack. True when the agent stopped t: the throw
  // then waits in a frame on top and goes on when t resumes.
  thrown(t: JThread, exc: JObject): boolean {
    if (t.excReported === exc) return false;
    t.excReported = exc;
    if (!this.events.exception(t, exc)) return false;
    t.pushNative(rethrow(exc), null, "V", false);
    return true;
  }

  // ---- frames ---------------------------------------------------------------

  // t's frames from the top: Java frames and those of native methods, as
  // JVMTI shows them. VM work (class initialization and the like) is left out.
  frames(t: JThread): (Frame | NativeFrame)[] {
    const out: (Frame | NativeFrame)[] = [];
    for (let i = t.frames.length - 1; i >= 0; i--) {
      const f: AnyFrame = t.frames[i];
      if (f instanceof Frame || (f.m !== null && f.entry === null)) out.push(f);
    }
    return out;
  }

  // Where exc thrown in t is caught: the first Java frame from the top with
  // a handler for it, and the handler's pc; null when nothing catches it.
  catchLocation(t: JThread, exc: JObject): { f: Frame; pc: number } | null {
    for (let i = t.frames.length - 1; i >= 0; i--) {
      const f = t.frames[i];
      if (!(f instanceof Frame)) continue;
      for (const h of f.m.code!.handlers) {
        if (f.pc < h.start || f.pc >= h.end) continue;
        if (h.catchType === 0 || isNamed(exc.cls, this.vm.cpClassName(f.m.cls, h.catchType))) return { f, pc: h.handler };
      }
    }
    return null;
  }

  // ---- invocation -----------------------------------------------------------

  // Calls m in suspended thread t, which resumes for the call and is
  // suspended again as before when it returns. With all, the other threads
  // run during the call too. Resolves to the value or the exception thrown.
  invoke(t: JThread, m: JMethod, args: any[], all: boolean): Promise<{ value: any; exc: JObject | null }> {
    return new Promise((resolve) => {
      const counts = new Map<JThread, number>();
      for (const x of all ? this.vm.threads : [t]) {
        counts.set(x, x.suspends);
        x.suspends = 0;
      }
      const epoch = this.epoch;
      // suspensions made during the call stay on top of the ones taken away
      const done = (value: any, exc: JObject | null) => {
        if (this.epoch === epoch) for (const [x, n] of counts) x.suspends += n;
        if (sched.thread !== null) this.vm.endTurn();
        resolve({ value, exc });
      };
      t.pushNative(call(this.vm, t, m, args, done), null, "V", true);
      for (const x of counts.keys()) if (x.state === RUNNABLE) this.vm.wake(x);
    });
  }
}

function* rethrow(exc: JObject): NativeGen {
  throw new JavaThrow(exc);
}

function* call(vm: JVM, t: JThread, m: JMethod, args: any[], done: (value: any, exc: JObject | null) => void): NativeGen {
  let value: any, exc: JObject | null = null;
  try {
    // a static call or a constructor initializes its class, as in the JVM
    if (m.cls.state !== INITIALIZED && (m.isStatic || m.name === "<init>")) yield* vm.initGen(t, m.cls);
    value = yield { kind: "invoke", m, args };
  } catch (e) {
    if (!(e instanceof JavaThrow)) throw e;
    exc = e.obj;
  }
  done(value, exc);
}

function isNamed(c: JClass | null, name: string): boolean {
  for (; c; c = c.superclass) if (c.name === name) return true;
  return false;
}
