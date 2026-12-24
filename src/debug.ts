// What a debugger agent needs from the VM, as JVMTI gives it to HotSpot's
// JDWP agent: breakpoints, field watches, single steps, thread suspension,
// events, frames and method invocation in a suspended thread. src/jdwp.ts
// speaks JDWP over it.
//
// A breakpoint replaces its instruction's opcode with 0xca (the JVM spec's
// reserved breakpoint opcode) in the method's own copy of its bytecode, so
// methods without breakpoints run as before. A field watch patches the same
// way every getfield, putfield, getstatic and putstatic whose constant names a
// field of the watched field's name and type, and checks the resolved field
// when the instruction runs. A method with a patched instruction runs in the
// interpreter, and compiled code that inlined it is dropped. A thread that
// steps runs every frame in the interpreter, one instruction at a time.
// Threads stop between scheduler turns, when compiled code has spilled its
// state into ordinary frames, so a suspended thread's frames hold its locals.

import { Frame, JavaThrow, NativeFrame, RUNNABLE } from "./thread.ts";
import type { AnyFrame, JThread, NativeGen } from "./thread.ts";
import type { JClass, JField, JMethod } from "./runtime.ts";
import { INITIALIZED, JObject, isWide, monitorOf, parseMethodDesc, sched } from "./runtime.ts";
import type { JVM } from "./jvm.ts";
import { Tag, cpA, cpB, cpTag, utf8 } from "./classfile.ts";
import { dropInlined, hooks, insnLength } from "./jit.ts";
import { syncBlocks } from "./natives/management.ts";
import { latest, redefineClass, versions } from "./redefine.ts";
import type { ClassFile } from "./classfile.ts";

export const BREAKPOINT = 0xca;

// the JDWP errors popFrame answers with, as HotSpot's PopFrame does
export const NO_MORE_FRAMES = 31, OPAQUE_FRAME = 32;

// The agent's side. A handler that returns true has suspended the thread
// (with suspend()), which then stops before running further.
export interface DebugEvents {
  breakpoint(t: JThread, f: Frame): boolean;
  // before each instruction of a stepping thread, in f, its top frame
  step(t: JThread, f: Frame): boolean;
  // t is about to read field of obj (null for a static field) in f, its top frame
  fieldAccess(t: JThread, f: Frame, field: JField, obj: JObject | null): boolean;
  // t is about to write value into field of obj
  fieldModification(t: JThread, f: Frame, field: JField, obj: JObject | null, value: any): boolean;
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
  // patched pcs by method, for breakpoints and field watch sites
  private readonly patched = new Map<JMethod, Set<number>>();
  private readonly bps = new Map<JMethod, Set<number>>();
  // the get and put instructions whose constant may name a watched field
  private sites = new Map<JMethod, Set<number>>();
  // watched fields, with the number of watches on each
  private readonly access = new Map<JField, number>();
  private readonly modify = new Map<JField, number>();
  // name and type of watched fields, with 1 when read and 2 when written are watched
  private keys = new Map<string, number>();
  // whether a method was kept from the JIT before its first patch
  private readonly noJit = new Map<JMethod, boolean>();
  // the pc a frame stopped at a breakpoint, and reported a field event at, until the instruction there runs
  private readonly stopped = new WeakMap<Frame, number>();
  private readonly watched = new WeakMap<Frame, number>();
  // the frame that throws the exception an event stopped its thread at, when the thread goes on
  private readonly rethrows = new WeakMap<JThread, AnyFrame>();
  // bumped when the agent lets go of every thread, so invocations that end later restore nothing
  private epoch = 0;

  constructor(vm: JVM, events: DebugEvents) {
    this.vm = vm;
    this.events = events;
  }

  // ---- patches ----------------------------------------------------------------

  private patch(m: JMethod, pc: number) {
    const code = m.code!;
    let pcs = this.patched.get(m);
    if (!pcs) {
      this.patched.set(m, (pcs = new Set()));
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

  // restores the instruction at pc once no breakpoint or watch needs it
  private unpatch(m: JMethod, pc: number) {
    if (this.bps.get(latest(m))?.has(pc) || this.sites.get(m)?.has(pc)) return;
    const pcs = this.patched.get(m);
    if (!pcs?.delete(pc)) return;
    const code = m.code!;
    code.code[pc] = code.original![pc];
    code.breakpoints = pcs.size;
    if (pcs.size > 0) return;
    this.patched.delete(m);
    m.noJit = this.noJit.get(m)!;
    this.noJit.delete(m);
  }

  // ---- breakpoints ----------------------------------------------------------

  // Native and abstract methods have no bytecode, so no breakpoints; the agent
  // refuses such locations with INVALID_LOCATION before it gets here.
  setBreakpoint(m: JMethod, pc: number) {
    const code = m.code;
    if (code === null || pc >= code.code.length) return;
    addPc(this.bps, m, pc);
    this.patch(m, pc);
    // as HotSpot, in the EMCP versions frames still run, where pc starts an instruction there
    for (const v of versions(m)) if (startsInsn(v.code!.original ?? v.code!.code, pc)) this.patch(v, pc);
  }

  clearBreakpoint(m: JMethod, pc: number) {
    const pcs = this.bps.get(m);
    if (!pcs?.delete(pc)) return;
    if (pcs.size === 0) this.bps.delete(m);
    this.unpatch(m, pc);
    for (const v of versions(m)) this.unpatch(v, pc);
  }

  clearAllBreakpoints() {
    for (const [m, pcs] of [...this.bps]) for (const pc of [...pcs]) this.clearBreakpoint(m, pc);
  }

  // The interpreter met a patched instruction at f.pc. Reports a breakpoint
  // there, then a field event, each unless this frame reported it at this pc
  // last, then runs the original instruction. Returns what is left of budget.
  atBreakpoint(t: JThread, f: Frame, budget: number): number {
    const m = f.m, pc = f.pc;
    if (this.stopped.get(f) !== pc) {
      this.stopped.set(f, pc);
      if (this.bps.get(latest(m))?.has(pc) && this.events.breakpoint(t, f)) return 0;
    }
    if (this.watched.get(f) !== pc && this.sites.get(m)?.has(pc)) {
      const r = this.fieldEvent(t, f);
      // the field is resolved or its class initialized first; the instruction comes again
      if (r === null) return budget;
      this.watched.set(f, pc);
      if (r) return 0;
    }
    const patched = f.code;
    f.code = m.code!.original!;
    try {
      hooks.interpret(t, f, 1);
    } finally {
      f.code = patched;
    }
    // kept while the instruction waits to run again: a monitor, or class loading or
    // initialization. A branch back to the same pc ran, so it stops there again.
    const top = t.top;
    const waits = top === f && f.pc === pc && t.state !== RUNNABLE;
    if (!waits && !(top instanceof NativeFrame && top.reexec)) {
      this.stopped.delete(f);
      this.watched.delete(f);
    }
    return budget - 1;
  }

  // Marks f at its pc as reported, so a breakpoint there does not report again.
  reported(f: Frame) {
    this.stopped.set(f, f.pc);
  }

  hasBreakpoint(m: JMethod, pc: number): boolean {
    return this.bps.get(latest(m))?.has(pc) ?? false;
  }

  // ---- field watches ----------------------------------------------------------

  // Adds a watch on reads or writes of field, or removes one. classes are the loaded classes, whose
  // field instructions are patched again when the set of watched fields changes.
  watchField(field: JField, write: boolean, on: boolean, classes: Iterable<JClass>) {
    const counts = write ? this.modify : this.access;
    const had = counts.has(field);
    const n = (counts.get(field) ?? 0) + (on ? 1 : -1);
    if (n > 0) counts.set(field, n);
    else counts.delete(field);
    if (counts.has(field) === had) return;
    this.keys = new Map();
    for (const [fields, bit] of [[this.access, 1], [this.modify, 2]] as const) {
      for (const f of fields.keys()) {
        const k = `${f.name}:${f.desc}`;
        this.keys.set(k, (this.keys.get(k) ?? 0) | bit);
      }
    }
    const old = this.sites;
    this.sites = new Map();
    this.scan(this.methodsOf(classes));
    for (const [m, pcs] of old) for (const pc of pcs) this.unpatch(m, pc);
  }

  // c is defined: patches its watch sites
  prepared(c: JClass) {
    if (this.keys.size > 0) this.scan(c.methods);
  }

  // the methods of classes, and the versions of their redefined methods that frames run
  private *methodsOf(classes: Iterable<JClass>): Iterable<JMethod> {
    const of = new Set<JClass>();
    for (const c of classes) {
      of.add(c);
      yield* c.methods;
    }
    for (const t of this.vm.threads) {
      for (const f of t.frames) if (f instanceof Frame && f.m.cls.viewOf && of.has(f.m.cls.viewOf)) yield f.m;
    }
  }

  // Patches the field instructions whose constant names a field with the name and type of a watched one.
  private scan(methods: Iterable<JMethod>) {
    const refsOf = new Map<ClassFile, Map<number, number>>();
    for (const m of methods) {
      const code = m.code, cf = m.cls.cf;
      if (!code || !cf) continue;
      let refs = refsOf.get(cf);
      if (!refs) refsOf.set(cf, (refs = this.fieldRefs(cf)));
      if (refs.size === 0) continue;
      const b = code.original ?? code.code;
      for (let pc = 0; pc < b.length; pc += insnLength(b, pc)) {
        const op = b[pc];
        if (op < 0xb2 || op > 0xb5) continue;
        const bits = refs.get((b[pc + 1] << 8) | b[pc + 2]) ?? 0;
        if ((bits & (op === 0xb3 || op === 0xb5 ? 2 : 1)) === 0) continue;
        addPc(this.sites, m, pc);
        this.patch(m, pc);
      }
    }
  }

  // the field constants of cf that name a field with a watched name and type, with the watch bits
  private fieldRefs(cf: ClassFile): Map<number, number> {
    const cp = cf.cp;
    const refs = new Map<number, number>();
    for (let i = 1; i < cp.length; i++) {
      if (cpTag(cp, i) !== Tag.Fieldref) continue;
      const nat = cpB(cp, i);
      const bits = this.keys.get(`${utf8(cp, cpA(cp, nat))}:${utf8(cp, cpB(cp, nat))}`);
      if (bits) refs.set(i, bits);
    }
    return refs;
  }

  // The field instruction at f.pc is about to run: reports it when the field it resolves to is watched,
  // as the interpreter would, after resolution and the class's initialization. Null when those
  // must run first, true when the agent stopped t.
  private fieldEvent(t: JThread, f: Frame): boolean | null {
    const b = f.m.code!.original!, op = b[f.pc];
    const cls = f.m.cls, idx = (b[f.pc + 1] << 8) | b[f.pc + 2];
    const field: JField | undefined = cls.rcp[idx] ?? this.vm.fieldRef(t, cls, idx);
    if (field === undefined) return null;
    const write = op === 0xb3 || op === 0xb5, isStatic = op === 0xb2 || op === 0xb3;
    if (!(write ? this.modify : this.access).has(field)) return false;
    if (isStatic && field.cls.state !== INITIALIZED && !this.vm.initialize(t, field.cls)) return null;
    // the value to write, after the object for a putfield
    const at = f.sp - (write ? (field.wide ? 2 : 1) : 0);
    const obj = isStatic ? null : f.stack[at - 1];
    return write ? this.events.fieldModification(t, f, field, obj, f.stack[at]) : this.events.fieldAccess(t, f, field, obj);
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
    this.rethrows.set(t, t.top!);
    return true;
  }

  // ---- redefinition ---------------------------------------------------------

  // Gives c a new class file that checkRedefinition passed; classes are the loaded classes. The agent
  // has cleared c's breakpoints. Watch sites in the old code, and in versions no frame runs any more,
  // go; they are patched again in the new code and in the versions frames keep running.
  redefine(c: JClass, cf: ClassFile, bytes: Uint8Array, classes: Iterable<JClass>) {
    const live = new Set<JMethod>();
    for (const t of this.vm.threads) for (const f of t.frames) if (f instanceof Frame) live.add(f.m);
    for (const [m, pcs] of [...this.sites]) {
      if (m.cls !== c && !(m.cls.viewOf === c && !live.has(m))) continue;
      this.sites.delete(m);
      for (const pc of pcs) this.unpatch(m, pc);
    }
    redefineClass(this.vm, c, cf, bytes, classes);
    if (this.keys.size > 0) this.scan(this.methodsOf([c]));
  }

  // ---- popping frames ---------------------------------------------------------

  // Pops t's top Java frame as JVMTI's PopFrame does. Its caller stands at the invoke again with
  // the arguments the popped frame holds now, the locks the popped frame took are released, and
  // an exception it was throwing is dropped. Returns the frame, or the JDWP error when HotSpot
  // would refuse: a native frame on either side, a VM frame between, or a thread blocked on a monitor.
  popFrame(t: JThread): Frame | number {
    if (t.state !== RUNNABLE) return OPAQUE_FRAME;
    const frames = t.frames;
    let k = frames.length - 1;
    const rethrowing = k >= 0 && frames[k] === this.rethrows.get(t);
    if (rethrowing) k--;
    const f = frames[k], caller = frames[k - 1];
    if (!(f instanceof Frame) || f.locals === null) return OPAQUE_FRAME;
    if (!(caller instanceof Frame)) {
      for (let i = k - 1; i >= 0; i--) {
        const x = frames[i];
        if (x instanceof Frame || (x.m !== null && x.entry === null)) return OPAQUE_FRAME;
      }
      return NO_MORE_FRAMES;
    }
    const n = argSlots(caller);
    // an invokedynamic passes its call site's appendix after the arguments
    const fits = n >= 0 && (f.m.argSlots === n || (f.m.argSlots === n + 1 && invokeOp(caller) === 0xba));
    if (!fits || caller.locals === null) return OPAQUE_FRAME;
    if (f.lock !== null && !f.needLock) this.vm.monitorExit(t, f.lock);
    for (const o of blockLocks(t, f)) this.vm.monitorExit(t, o);
    t.truncate(k);
    for (let i = 0; i < n; i++) caller.stack[caller.sp++] = f.locals[i];
    if (rethrowing) {
      this.rethrows.delete(t);
      t.excReported = null;
    }
    return f;
  }

  // ---- frames ---------------------------------------------------------------

  // t's frames from the top: Java frames and those of native methods, as
  // JVMTI shows them. VM work (class initialization and the like) is left out.
  frames(t: JThread): (Frame | NativeFrame)[] {
    const out: (Frame | NativeFrame)[] = [];
    const stack = t.stack;
    for (let i = t.depth - 1; i >= 0; i--) {
      const f = stack[i]!;
      if (f instanceof Frame || (f.m !== null && f.entry === null)) out.push(f);
    }
    return out;
  }

  // Where exc thrown in t is caught: the first Java frame from the top with
  // a handler for it, and the handler's pc; null when nothing catches it.
  catchLocation(t: JThread, exc: JObject): { f: Frame; pc: number } | null {
    const stack = t.stack;
    for (let i = t.depth - 1; i >= 0; i--) {
      const f = stack[i];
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

// the operand stack slots the invoke at f.pc takes, or -1 when it is not an invoke
function argSlots(f: Frame): number {
  const op = invokeOp(f);
  if (op < 0) return -1;
  const b = f.m.code!.original ?? f.m.code!.code;
  const cp = f.m.cls.cf!.cp;
  const nat = cpB(cp, (b[f.pc + 1] << 8) | b[f.pc + 2]);
  let n = op === 0xb8 || op === 0xba ? 0 : 1;
  for (const p of parseMethodDesc(utf8(cp, cpB(cp, nat))).params) n += isWide(p) ? 2 : 1;
  return n;
}

function invokeOp(f: Frame): number {
  const op = (f.m.code!.original ?? f.m.code!.code)[f.pc];
  return op >= 0xb6 && op <= 0xba ? op : -1;
}

// the objects of the synchronized blocks f is in that t holds
function blockLocks(t: JThread, f: Frame): JObject[] {
  const slots = new Set(syncBlocks(f.m).filter((b) => b.start <= f.pc && f.pc < b.end).map((b) => b.slot));
  const held: JObject[] = [];
  for (const slot of slots) {
    const o = f.locals[slot];
    if (o instanceof JObject && monitorOf(o)?.owner === t) held.push(o);
  }
  return held;
}

function startsInsn(b: Uint8Array, at: number): boolean {
  let pc = 0;
  while (pc < at) pc += insnLength(b, pc);
  return pc === at;
}

function addPc(map: Map<JMethod, Set<number>>, m: JMethod, pc: number) {
  let pcs = map.get(m);
  if (!pcs) map.set(m, (pcs = new Set()));
  pcs.add(pc);
}

function isNamed(c: JClass | null, name: string): boolean {
  for (; c; c = c.superclass) if (c.name === name) return true;
  return false;
}
