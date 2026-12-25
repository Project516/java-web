// Baseline JIT: compiles a hot method's bytecode to a JS function.
//
// Compiled code keeps the interpreter's frame model. Locals and operand
// stack slots become JS variables; at any point where the thread may have to
// wait (calls into interpreted code, class initialization, contention,
// natives that call back into Java) the code spills them into its Frame and
// leaves, and the run loop carries on. Re-entry is by pc: branch and handler
// targets and the pcs the code leaves at are cases of the dispatch switch; a
// frame the interpreter left anywhere else steps to the next one. Loops are JS
// loops inside the switch (markWriter).
//
// A compiled function is f(t, f, d, a0, ...), d its index in the frame stack.
// Compiled code calls another with f null and no Frame: the arguments are the
// parameters and the result is the return value. Before a call the caller
// stores its call site in SITES[d], from which a stack walk makes the frames
// it needs. A callee that does not finish returns E: with t.thrown set, the
// exception left it; else it built its Frame and the caller builds one too,
// each at its own index, and later delivers results through the frame like an
// interpreted call. With a Frame (from the run loop or callNested), the
// function returns a number and the result goes where the frame says.

import { cpB, cpTag, cpValue, Tag, utf8 } from "./classfile.ts";
import { ACC_FINAL, ARRAY_BASE_OFFSET, INITIALIZED, JArray, JClass, JField, JMethod, JObject, isWide, longToFloat, newArrayData, parseMethodDesc, pin, dataOf, evalBlocked } from "./runtime.ts";
import { invokerFor } from "./natives/accessors.ts";
import { memberTarget } from "./natives/invoke.ts";
import { WIDTH, unalignedGet, unalignedPut, unsafeAdd, unsafeCas, unsafeGet, unsafePut, unsafeSwap } from "./natives/misc.ts";
import { concatJoin, concatStrings, isConcatJoin } from "./natives/strings.ts";
import { fma, fmaFloat, rint } from "./natives/math.ts";
import { putBefore } from "./natives/numbers.ts";
import { arraycopy, nanoTime } from "./natives/lang.ts";
import { referent } from "./natives/ref.ts";
import { Frame, JavaThrow, LIMIT, LOCKS, NativeFrame, PendingThrow, SITES, fromNative, siteAt, siteBase, siteMethod, sitePc } from "./thread.ts";
import type { JThread } from "./thread.ts";
import type { JVM } from "./jvm.ts";
import type { FieldKey } from "./runtime.ts";

export const SUSPEND = 1;
export type Compiled = (t: JThread, f: Frame | null, d: number, ...args: any[]) => any;

const THRESHOLD = 500;
// the count a method that an earlier run compiled starts from, so it compiles
// after 150 calls; with far fewer it deopts more, as call sites have seen less
export const PROFILED_HOT = THRESHOLD - 150;
const BACKEDGE_THRESHOLD = 2000;
const MAX_CODE = 6000;
const MAX_FALLBACKS = 5000;
// callees inlined as regions: bytecode outside throw-only blocks (HotSpot's
// MaxInlineSize, and a larger size for callees that ran THRESHOLD / 2 times, as
// FreqInlineSize is for hot call sites), nesting, and bytecode inlined into
// one compiled method
const MAX_INLINE_BYTES = 35;
const HOT_INLINE_BYTES = 100;
const MAX_INLINE_DEPTH = 5;
const MAX_INLINED = 500;
// deopts after which a callee is no longer inlined, as HotSpot recompiles
// after repeated uncommon traps
const MAX_DEOPTS = 20;

// filled in by interp.ts to avoid a module cycle
export const hooks = {
  interpret: null as unknown as (t: JThread, f: Frame, budget: number) => number,
  deliver: null as unknown as (t: JThread, v: any, ret: string, reexec: boolean) => void,
  raise: null as unknown as (t: JThread, exc: JObject) => void,
  handleError: null as unknown as (t: JThread, e: unknown) => void,
  popFrame: null as unknown as (t: JThread, f: Frame) => void,
  findHandler: null as unknown as (t: JThread, f: Frame, pc: number, exc: JObject) => number,
  checkStack: null as unknown as (t: JThread) => void,
  callNested: null as unknown as (t: JThread, m: JMethod, args: any[]) => any,
};

let disabled = typeof process !== "undefined" && !!process.env?.JW_NOJIT;
const noInline = typeof process !== "undefined" && !!process.env?.JW_NOINLINE;
const dump = typeof process !== "undefined" ? process.env?.JW_JIT_DUMP : undefined;

export function compileIfHot(t: JThread, m: JMethod) {
  if (++m.hot >= THRESHOLD) compile(t, m);
}

export function noteBackedge(t: JThread, m: JMethod) {
  m.hot += 4;
  if (m.hot >= BACKEDGE_THRESHOLD && m.jit === null && !m.noJit) compile(t, m);
}

export interface SavedJit { src: string; consts: any[] }

// a method with saved code (src/savedcode.ts) compiles after 50 calls: on its
// second, a short program would compile many it hardly runs
export const SAVED_HOT = THRESHOLD - 50;
// calls before a method tries its saved code again, for the classes it names to be ready
const RETRY_HOT = THRESHOLD - 60;

// Gives m the code saved with a warm snapshot, compiled on its first call.
export function restoreJit(vm: JVM, m: JMethod, code: SavedJit) {
  if (disabled || noInline || stats) return;
  vm.jitCode.set(m, code);
  m.hot = THRESHOLD - 1;
}

// A constant of compiled code that holds a class another loader can drop.
function namesUnloadable(v: unknown, caller: JClass): boolean {
  const c = v instanceof JClass ? v : v instanceof JMethod || v instanceof JField ? v.cls : v instanceof JObject ? (dataOf(v) instanceof JClass ? dataOf(v) : v.cls) : null;
  return c !== null && c !== caller && c.unloadable && (c.hidden || c.loader !== caller.loader);
}

// While a debugger is attached: the methods inlined into the one being
// compiled, and compiled methods by the methods inlined into them, so a
// breakpoint can drop the code that skips it.
let inlining: Set<JMethod> | null = null;
// the methods inlined into the code being generated, for saved code to depend on
let inlined: JMethod[] | null = null;
const inlinedInto = new WeakMap<JMethod, Set<JMethod>>();

export function dropInlined(m: JMethod) {
  for (const c of inlinedInto.get(m) ?? []) c.jit = null;
  inlinedInto.delete(m);
}

// m's bytecode changed (class redefinition): its compiled code, code that inlined it and what was learned from it go
export function forgetCode(m: JMethod) {
  m.jit = null;
  dropInlined(m);
  analyses.delete(m);
  regionInfos.delete(m);
  deopts.delete(m);
  keepsThis.delete(m);
  stores.delete(m);
}

function inlinable(callee: JMethod): boolean {
  inlined?.push(callee);
  if (inlining === null) return true;
  if ((callee.code?.breakpoints ?? 0) > 0) return false;
  inlining.add(callee);
  return true;
}

const build = ({ src, consts }: SavedJit) => new Function("rt", "K", src)(runtime, consts) as Compiled;

// The function of saved code, or null when the code is damaged.
function buildSaved(code: SavedJit): Compiled | null {
  try {
    const jit: unknown = build(code);
    return typeof jit === "function" ? jit as Compiled : null;
  } catch {
    return null;
  }
}

function compile(t: JThread, m: JMethod) {
  if (disabled || m.noJit || !m.code || m.name === "<clinit>" || m.code.code.length > MAX_CODE) return;
  const vm = t.vm;
  inlining = vm.debugger !== null ? new Set() : null;
  try {
    // saved code does not say what it inlined
    let code = vm.keepJit || inlining ? undefined : vm.jitCode.get(m);
    let generated = false, jit: Compiled | null = null;
    if (code) vm.jitCode.delete(m);
    else {
      // code generated for stats or without inlining is for this process only
      const reusable = !stats && !noInline;
      const saved = reusable && !inlining ? vm.codes?.take(m) : undefined;
      if (saved === null) {
        m.hot = RETRY_HOT;
        return;
      }
      if (saved) {
        jit = buildSaved(saved);
        if (jit === null) vm.codes!.drop(m);
      }
      generated = reusable && jit === null;
      inlined = generated && vm.codes !== null ? [] : null;
      code = jit === null ? generate(t, m) : saved!;
      if (vm.keepJit && reusable) vm.jitCode.set(m, code);
    }
    const { src, consts } = code;
    if (consts.some((v) => namesUnloadable(v, m.cls))) pin(m);
    if (dump && m.toString().includes(dump)) console.error(`// ${m}\n${src}`);
    m.jit = jit ?? build(code);
    if (generated) vm.codes?.keep(m, code, inlined!);
    inlined = null;
    vm.profile?.note(m);
    for (const c of inlining ?? []) {
      let callers = inlinedInto.get(c);
      if (!callers) inlinedInto.set(c, (callers = new Set()));
      callers.add(m);
    }
    if (stats) stats.set(`compiled ${m}`, src.length);
    m.fallbacks = 0;
  } catch (e) {
    inlined = null;
    if (evalBlocked(e)) disabled = true;
    if (!(e instanceof Unsupported)) t.vm.debug("jit failed for", m.toString(), e);
    if (stats) stats.set(`nojit ${m}: ${e instanceof Error ? e.message : e}`, 1e9);
    m.noJit = true;
  }
}

// Called by compiled code each time it falls back to the interpreter for an
// instruction; methods that keep doing it are recompiled later, once their
// constant pool entries are resolved.
const ARRAYCOPY = "java/lang/System.arraycopy(Ljava/lang/Object;ILjava/lang/Object;II)V";
const f64 = new Float64Array(1), i64 = new BigInt64Array(f64.buffer), h32 = new Int32Array(f64.buffer);
const f32 = new Float32Array(1), i32 = new Int32Array(f32.buffer);
// Compiled code converts between int, long and double through this cell:
// V8 keeps those steps in registers, where BigInt(i) and Number(l) allocate.
const w64 = new BigInt64Array(1), w32 = new Int32Array(w64.buffer);
// A long that lives through the turns of a loop is allocated on each turn, as
// V8 boxes a BigInt that a loop carries. Loops that call nothing keep the longs
// they store in these cells, by local, and copy them back on each way out.
const c64 = new BigInt64Array(256);
// the low half of w64: index 0 on little-endian hosts
const HI = new Uint8Array(new Uint16Array([1]).buffer)[0], LO = 1 - HI;
const i2l = (a: string) => `(W32[${LO}]=${a},W32[${HI}]=W32[${LO}]>>31,W[0])`;
const l2i = (a: string) => `(W[0]=${a},W32[${LO}])`;
const l2d = (a: string) => `(W[0]=${a},W32[${HI}]*4294967296+(W32[${LO}]>>>0))`;
const stats = typeof process !== "undefined" && process.env?.JW_JIT_STATS ? new Map<string, number>() : null;
let regionCount = 0, deoptCount = 0, loopCount = 0;
if (stats) process.on("exit", () => {
  const compiled = [...stats.keys()].filter((k) => k.startsWith("compiled "));
  console.error(`-- ${compiled.length} methods compiled, ${compiled.reduce((n, k) => n + stats.get(k)!, 0)} bytes of JS, ${regionCount} regions inlined, ${loopCount} loops, ${deoptCount} deopts`);
  for (const [k, v] of [...stats].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.error(String(v).padStart(8), k);
});

function fallback(t: JThread, f: Frame) {
  const m = f.m;
  if (stats) {
    const k = `${m} @${f.pc} op=${f.code[f.pc].toString(16)}`;
    stats.set(k, (stats.get(k) ?? 0) + 1);
  }
  if (++m.fallbacks > MAX_FALLBACKS || (m.fallbacks > 50 && m.fallbacks > m.hot)) {
    m.jit = null;
    m.hot = 0;
    m.recompiles++;
    if (m.recompiles > 3) {
      m.noJit = true;
      if (stats) stats.set(`nojit churn ${m} @${f.pc} op=${f.code[f.pc].toString(16)}`, 1e9);
    }
  }
  hooks.interpret(t, f, 1);
  return SUSPEND;
}

// Unwinds a compiled method for the exception t.thrown: the pc of the handler
// (>= 0); an exit code to take, as -x - 2; or -1 when the method is done with
// and its code returns. A compiled caller then gets E and goes on from there:
// a JS throw would cost microseconds in each frame.
function unwind(t: JThread, f: Frame | null, d: number, site: number, pc: number, lock: JObject | null = null): number {
  const exc = t.thrown!;
  t.depth = d + 1;
  // a debugger sees the throw from the frame it happens in, through raise
  const h = t.vm.debugger !== null ? -2 : hooks.findHandler(t, f ?? { m: siteMethod(site), pc } as Frame, pc, exc);
  if (h >= 0) return h;
  if (h < -1) return errorExit(pc);
  if (f === null) {
    if (lock !== null) {
      LOCKS[d] = null;
      t.vm.monitorExit(t, lock);
    }
    return -1;
  }
  hooks.popFrame(t, f);
  if (!f.direct) hooks.raise(t, exc);
  return -1;
}

function errorExit(pc: number): number {
  return -(pc * exitCode(1, 0, 0) + EXIT_ERROR) - 2;
}

// A JS exception in compiled code, with results as for unwind.
function caught(t: JThread, f: Frame | null, d: number, site: number, pc: number, e: unknown, lock: JObject | null = null): number {
  let at = pc;
  if (e instanceof PendingThrow && e.pc !== undefined) at = e.pc;
  const exc = e instanceof JavaThrow ? e.obj : e instanceof PendingThrow ? construct(t, f, d, site, at, e) : null;
  if (exc === null) return errorExit(at);
  t.thrown = exc;
  return unwind(t, f, d, site, at, lock);
}

// More than any constructor of the VM's own exceptions needs.
const CONSTRUCTOR_FRAMES = 50;

// The exception for a throw by compiled code itself, constructed in place, or
// null when the run loop has to do it.
function construct(t: JThread, f: Frame | null, d: number, site: number, pc: number, e: PendingThrow): JObject | null {
  const vm = t.vm;
  if (e.native || e.ctor || vm.debugger !== null || e.cls === "java/lang/OutOfMemoryError" || e.cls === "java/lang/StackOverflowError") return null;
  const c = vm.loadBoot(e.cls);
  if (!c || c.state !== INITIALIZED) return null;
  const init = c.methodMap.get(e.msg === null ? "<init>()V" : "<init>(Ljava/lang/String;)V");
  if (!init) return null;
  // the constructor must not be what overflows the stack: that raises the limit
  t.depth = d + 1;
  if (t.depth + CONSTRUCTOR_FRAMES >= t.stackLimit) return null;
  SITES[d] = siteAt(site, pc);
  if (f !== null) f.pc = pc;
  const o = vm.newObject(c), depth = t.depth, slice = t.slice;
  // a constructor cut short by the end of the turn would need the run loop
  t.slice = Math.max(slice, 1 << 20);
  try {
    const r = hooks.callNested(t, init, e.msg === null ? [o] : [o, vm.str(e.msg)]);
    if (r !== PUSHED && r !== INTERPRET && r !== THROWN) return o;
  } catch {
    // the run loop constructs it again and reports what went wrong
  } finally {
    t.slice = slice;
  }
  while (t.depth > depth) {
    const top = t.top;
    if (top instanceof Frame) hooks.popFrame(t, top);
    else t.pop();
  }
  return null;
}

// Leaves compiled code through an exit once its frame is spilled.
function leave(t: JThread, f: Frame, x: number, xe: any): object {
  // so that a compiled caller sees no exception left this method
  t.thrown = null;
  switch (x & 7) {
    case EXIT_FALLBACK:
      fallback(t, f);
      break;
    case EXIT_INTERPRET:
      viaInterpreter(t, f);
      break;
    case EXIT_RETHROW:
      t.pushNative(runtime.rethrow(xe.obj), null, "V", false);
      break;
    case EXIT_ERROR:
      hooks.handleError(t, xe);
      break;
  }
  return runtime.E;
}

// A call compiled code cannot make directly; not a reason to recompile.
function viaInterpreter(t: JThread, f: Frame) {
  hooks.interpret(t, f, 1);
  return SUSPEND;
}

class Unsupported extends Error {}
// a callee that cannot be inlined at this call site; one shared object, as
// it is thrown often and its stack is never read
class NoInline {}
const NO_INLINE = new NoInline();

function npeAt(pc: number): never {
  throw at(new PendingThrow("java/lang/NullPointerException"), pc);
}

function at(e: PendingThrow, pc: number | undefined): PendingThrow {
  if (pc !== undefined) e.pc = pc;
  return e;
}

// results of runtime.slowCall
export const PUSHED = Object.freeze({ pushed: true }), INTERPRET = Object.freeze({ interpret: true });
export const THROWN = Object.freeze({ thrown: true });
// what compiled code with a Frame returns when it is gone and its caller has
// t.thrown to handle, as against 0 for a result delivered
export const UNWIND = 2;

const STRING_BUILDER = "java/lang/StringBuilder";

const LONG_MIN = -(1n << 63n), LONG_MAX = (1n << 63n) - 1n;

// the fields basicTarget reads, in the VM that called it last
let formVm: JVM | null = null, formKey: FieldKey = "f0", entryKey: FieldKey = "f0";

const SESSION = "jdk/internal/foreign/MemorySessionImpl";
let sessionVm: JVM | null = null, ownerKey: FieldKey = "f0", stateKey: FieldKey = "f0";

const VH = "java/lang/invoke/VarHandle";
const VH_AD = "java/lang/invoke/VarHandle$AccessDescriptor";
const VF = "java/lang/invoke/VarForm";
const VH_CHECK = "checkAccessModeThenIsDirect(Ljava/lang/invoke/VarHandle$AccessDescriptor;)Z";

const runtime = {
  JObject, JArray, Frame, NativeFrame, JavaThrow, PendingThrow, newArrayData,
  SITES, LOCKS, LIMIT, siteBase,
  hooks,
  concat: concatStrings,
  putBefore,
  referent,
  fma, fmaFloat, rint,
  fallback,
  viaInterpreter,
  caught,
  unwind,
  leave,
  // a compiled method with a Frame returns v
  done(t: JThread, f: Frame, d: number, v: any): number {
    t.depth = d + 1;
    hooks.popFrame(t, f);
    if (f.direct) t.ret = v;
    else hooks.deliver(t, v, f.m.ret, false);
    return 0;
  },
  // The Frame of a compiled method that is about to leave compiled code, at
  // its index d: the one it has, or one made now for it to spill into.
  own(t: JThread, d: number, site: number, f: Frame | null): Frame {
    SITES[d] = 0;
    // frames a callee left above are on the stack already; else depth may be stale
    const above = t.slots[d + 1] as Frame | null | undefined;
    if (above == null || above.mat) t.depth = d + 1;
    if (f !== null) return f;
    const g = new Frame(siteMethod(site));
    g.direct = true;
    t.put(d, g);
    return g;
  },
  // after a compiled call returned E: whether an exception left the callee,
  // and else gives the callee's frame to the run loop
  left(t: JThread, d: number): boolean {
    if (t.thrown !== null) return true;
    const g = t.slots[d + 1] as Frame | null | undefined;
    if (g) g.direct = false;
    return false;
  },
  // monitorenter that has to wait, or unmount
  contend(t: JThread, d: number, site: number, o: JObject): boolean {
    SITES[d] = site;
    t.depth = d + 1;
    return t.vm.monitorEnter(t, o);
  },
  basicTarget(t: JThread, mh: JObject | null, pc: number): JMethod {
    if (mh === null) npeAt(pc);
    if (formVm !== t.vm) {
      formKey = t.vm.keyOf("java/lang/invoke/MethodHandle", "form");
      entryKey = t.vm.keyOf("java/lang/invoke/LambdaForm", "vmentry");
      formVm = t.vm;
    }
    return memberTarget(t, mh[formKey][entryKey]);
  },
  memberTarget,
  // Fills a VarHandle call site's cache [handle, implementation] when the
  // guard would link straight to the implementation: it decides from the
  // handle's final and stable fields and the site's AccessDescriptor, so the
  // same handle always takes the same path. Indirect handles, and exact ones
  // whose type check has not passed yet, are left uncached.
  vhTarget(t: JThread, cell: any[], h: JObject | null, ad: JObject) {
    const vm = t.vm;
    // IndirectVarHandle overrides the check and is never direct
    if (h === null || h.cls.selectMethod(VH_CHECK)?.cls.name !== VH) return;
    if (vm.getField(h, VH, "exact")) {
      const exact = (vm.getField(h, VH, "methodTypeTable") as JArray | null)?.a[vm.getField(ad, VH_AD, "type")];
      if (!exact || exact !== vm.getField(ad, VH_AD, "symbolicMethodTypeExact")) return;
    }
    const vform = vm.getField(h, VH, "vform") as JObject;
    const types = vm.getField(vform, VF, "methodType_table") as JArray;
    const type = vm.getField(ad, VH_AD, "type"), erased = vm.getField(ad, VH_AD, "symbolicMethodTypeErased");
    // a site that drops the result has its own table of types, made by the first call
    if (types.a[type] !== erased && (vm.getField(vform, VF, "methodType_V_table") as JArray | null)?.a[type] !== erased) return;
    const mn = (vm.getField(vform, VF, "memberName_table") as JArray | null)?.a[vm.getField(ad, VH_AD, "mode")] as JObject | null;
    if (!mn) return;
    cell[1] = memberTarget(t, mn);
    cell[0] = h;
  },
  virtualTarget(t: JThread, mn: JObject, recv: JObject | null, pc: number): JMethod {
    const m = memberTarget(t, mn);
    if (recv === null) npeAt(pc);
    const sel = m.isPrivate ? m : recv.cls.selectMethod(m.key);
    if (!sel) throw new PendingThrow("java/lang/AbstractMethodError", `${recv.cls.javaName}.${m.name}${m.desc}`);
    return sel;
  },
  // an interpreter frame of m rebuilt from a deoptimized inlined region
  frame(m: JMethod, locals: any[], stack: any[], pc: number, sp: number): Frame {
    const f = new Frame(m);
    for (let i = 0; i < locals.length; i++) f.locals[i] = locals[i];
    for (let i = 0; i < stack.length; i++) f.stack[i] = stack[i];
    f.pc = pc;
    f.sp = sp;
    return f;
  },
  // A call that is not direct: the result of a native or an interpreted
  // method, made by the method at index d. When the callee's frames must finish in the run loop (xp) or the
  // run loop must make the call (xi), returns E with the exit code in xc. For
  // an exception, xc is negative.
  slowCall(t: JThread, d: number, m: JMethod, args: any[], xp: number, xi: number): any {
    t.depth = d + 1;
    let r;
    if (m.isAbstract) r = INTERPRET;
    else if (m.native === null) r = m.code ? hooks.callNested(t, m, args) : INTERPRET;
    else {
      try {
        r = m.native(t, args);
      } catch (e) {
        throw fromNative(e, m);
      }
      if (runtime.isGen(r)) {
        t.push(new NativeFrame(r, m, m.ret, false));
        r = PUSHED;
      } else if (m.ret === "Z" && typeof r === "boolean") r = r ? 1 : 0;
    }
    if (r === THROWN) runtime.xc = -1;
    else if (r === PUSHED) runtime.xc = xp;
    else if (r === INTERPRET) runtime.xc = xi;
    else return r;
    return runtime.E;
  },
  E: Object.freeze({ exit: true }),
  xc: 0,
  // slowCall's counterpart for a virtual call that missed its inlining guard:
  // dispatches through the site's cache and calls a compiled target directly.
  // Up to four argument slots come as parameters, more in an array.
  callv(t: JThread, d: number, site: number, ic: any[], xp: number, xi: number, a0: any, a1?: any, a2?: any, a3?: any): any {
    SITES[d] = site;
    const tm: JMethod = a0 !== null && a0.cls === ic[0] ? ic[1] : runtime.select(a0, ic, sitePc(site));
    let jit: Compiled | null;
    if ((jit = tm.jit) !== null && d < LIMIT.at) {
      const v = jit(t, null, d + 1 | 0, a0, a1, a2, a3);
      return v === runtime.E ? runtime.missed(t, d, xp) : v;
    }
    return runtime.callvSlow(t, d, tm, [a0, a1, a2, a3], xp, xi);
  },
  callvMany(t: JThread, d: number, site: number, ic: any[], args: any[], xp: number, xi: number): any {
    SITES[d] = site;
    const recv = args[0] as JObject | null;
    const tm: JMethod = recv !== null && recv.cls === ic[0] ? ic[1] : runtime.select(recv, ic, sitePc(site));
    let jit: Compiled | null;
    if ((jit = tm.jit) !== null && d < LIMIT.at) {
      const v = jit(t, null, d + 1 | 0, ...args);
      return v === runtime.E ? runtime.missed(t, d, xp) : v;
    }
    return runtime.callvSlow(t, d, tm, args, xp, xi);
  },
  // a callv callee returned E: the exit code as for slowCall
  missed(t: JThread, d: number, xp: number) {
    runtime.xc = runtime.left(t, d) ? -1 : xp;
    return runtime.E;
  },
  // a native or interpreted target: slots are argument slots, natives take values
  callvSlow(t: JThread, d: number, tm: JMethod, slots: any[], xp: number, xi: number): any {
    const native: any[] = [slots[0]];
    for (let i = 1, p = 0; p < tm.params.length; p++) {
      native.push(slots[i]);
      i += isWide(tm.params[p]) ? 2 : 1;
    }
    return runtime.slowCall(t, d, tm, native, xp, xi);
  },
  longToFloat,
  w64, w32, c64,
  npe: npeAt,
  arr(o: JArray | null, i: number, pc?: number): any {
    if (o === null) throw at(new PendingThrow("java/lang/NullPointerException"), pc);
    const a = o.a;
    if (i >>> 0 >= a.length) {
      throw at(new PendingThrow("java/lang/ArrayIndexOutOfBoundsException", `Index ${i} out of bounds for length ${a.length}`), pc);
    }
    return a;
  },
  aioobe(i: number, length: number, pc: number): never {
    throw at(new PendingThrow("java/lang/ArrayIndexOutOfBoundsException", `Index ${i} out of bounds for length ${length}`), pc);
  },
  div0(pc?: number): never { throw at(new PendingThrow("java/lang/ArithmeticException", "/ by zero"), pc); },
  storable(o: JArray, v: JObject, cell: any[], pc: number) {
    if (!v.cls.isAssignableTo(o.cls.component!)) throw at(new PendingThrow("java/lang/ArrayStoreException", v.cls.javaName), pc);
    cell[0] = o.cls;
    cell[1] = v.cls;
  },
  newarray(c: JClass, elem: string, n: number, pc?: number) {
    if (n < 0) throw at(new PendingThrow("java/lang/NegativeArraySizeException", String(n)), pc);
    return new JArray(c, newArrayData(elem, n));
  },
  // cell: the last class that passed, for interface and array targets
  cast(t: JThread, from: JClass, to: JClass, cell: any[] | null, pc: number) {
    if (!from.isAssignableTo(to)) throw at(new PendingThrow("java/lang/ClassCastException", t.vm.castMessage(from, to)), pc);
    if (cell) cell[0] = from;
  },
  instance(from: JClass, of: JClass, cell: any[]): boolean {
    const is = from.isAssignableTo(of);
    cell[is ? 0 : 1] = from;
    return is;
  },
  f2i(v: number) {
    if (v !== v) return 0;
    if (v >= 2147483647) return 2147483647;
    if (v <= -2147483648) return -2147483648;
    return v | 0;
  },
  f2l(v: number) {
    if (v !== v) return 0n;
    if (v >= 9223372036854775807) return LONG_MAX;
    if (v <= -9223372036854775808) return LONG_MIN;
    return BigInt(Math.trunc(v));
  },
  memGet: unalignedGet,
  memPut: unalignedPut,
  // whether the running thread may access memory of an arena's session now
  sessionOpen(t: JThread, s: JObject): boolean {
    if (sessionVm !== t.vm) {
      ownerKey = t.vm.keyOf(SESSION, "owner");
      stateKey = t.vm.keyOf(SESSION, "state");
      sessionVm = t.vm;
    }
    const owner = s[ownerKey];
    return (owner === null || owner === (t.mounted ?? t.obj)) && s[stateKey] >= 0;
  },
  uget: unsafeGet,
  uput: unsafePut,
  ucas: unsafeCas,
  uswap: unsafeSwap,
  uadd: unsafeAdd,
  nanoTime,
  // a string concatenation's join: an OutOfMemoryError reports at the call
  join(t: JThread, args: any[], pc: number): JObject {
    try {
      return concatJoin(t, args);
    } catch (e) {
      if (e instanceof PendingThrow) e.pc = pc;
      throw e;
    }
  },
  arraycopy(t: JThread, s: JObject | null, sp: number, d: JObject | null, dp: number, n: number, pc: number) {
    try {
      arraycopy(t, s, sp, d, dp, n);
    } catch (e) {
      if (e instanceof PendingThrow) {
        e.native ??= t.vm.findLoaded(null, "java/lang/System")!.methodMap.get(ARRAYCOPY.slice(17))!;
        e.pc = pc;
      }
      throw e;
    }
  },
  dbits(v: number) { f64[0] = v; return i64[0]; },
  bitsd(v: bigint) { i64[0] = v; return f64[0]; },
  // the halves of a double, as natives/math.ts has them
  hi(v: number) { f64[0] = v; return h32[1]; },
  lo(v: number) { f64[0] = v; return h32[0]; },
  withHi(v: number, hi: number) { f64[0] = v; h32[1] = hi; return f64[0]; },
  withLo(v: number, lo: number) { f64[0] = v; h32[0] = lo; return f64[0]; },
  hilo(hi: number, lo: number) { h32[1] = hi; h32[0] = lo; return f64[0]; },
  fbits(v: number) { f32[0] = v; return i32[0]; },
  bitsf(v: number) { i32[0] = v; return f32[0]; },
  fcmp(a: number, b: number, nan: number) { return a > b ? 1 : a < b ? -1 : a === b ? 0 : nan; },
  lcmp(a: bigint, b: bigint) { return a > b ? 1 : a < b ? -1 : 0; },
  // cell: the inline cache, [receiver class, method, method key, registered by pin]
  select(o: JObject | null, cell: any[], pc: number): JMethod {
    if (o === null) return runtime.npe(pc);
    if (cell[0] === o.cls) return cell[1];
    const key = cell[2] as string;
    const m = o.cls.selectMethod(key);
    if (!m) throw new PendingThrow("java/lang/AbstractMethodError", `${o.cls.javaName}.${key}`);
    cell[0] = o.cls;
    cell[1] = m;
    if (o.cls.unloadable && !cell[3]) {
      cell[3] = true;
      pin(cell);
    }
    return m;
  },
  isGen(r: any) { return r !== null && typeof r === "object" && typeof r.next === "function" && typeof r.throw === "function"; },
  // thrown inside an inlined region to continue in the interpreter
  DEOPT: Object.freeze({ deopt: true }),
  // a callee that keeps deoptimizing is not inlined again; its caller
  // recompiles without it later
  deopted(callee: JMethod, caller: JMethod) {
    const n = (deopts.get(callee) ?? 0) + 1;
    deopts.set(callee, n);
    if (n >= MAX_DEOPTS && caller.jit !== null) {
      caller.jit = null;
      caller.hot = 0;
    }
  },
  // counts a deopt in JW_JIT_STATS, by the inlined callee it happened in
  noteDeopt(m: JMethod, e: unknown) {
    deoptCount++;
    const why = e === runtime.DEOPT ? "cold block" : e instanceof JavaThrow ? "throw" : e instanceof PendingThrow ? e.cls : "error";
    const k = `deopt ${m} (${why})`;
    stats!.set(k, (stats!.get(k) ?? 0) + 1);
  },
  // raises exc from the run loop, once every compiled caller has spilled
  *rethrow(exc: JObject): Generator<never, void, unknown> { throw new JavaThrow(exc); },
};

// ---- analysis ----------------------------------------------------------------

function s16(c: Uint8Array, p: number) { return (((c[p] << 8) | c[p + 1]) << 16) >> 16; }
function s32(c: Uint8Array, p: number) { return (c[p] << 24) | (c[p + 1] << 16) | (c[p + 2] << 8) | c[p + 3]; }
function u16(c: Uint8Array, p: number) { return (c[p] << 8) | c[p + 1]; }

export function insnLength(c: Uint8Array, pc: number): number {
  const op = c[pc];
  if (op === 0xaa) {
    const p = (pc + 4) & ~3;
    return p + 12 + (s32(c, p + 8) - s32(c, p + 4) + 1) * 4 - pc;
  }
  if (op === 0xab) {
    const p = (pc + 4) & ~3;
    return p + 8 + s32(c, p + 4) * 8 - pc;
  }
  if (op === 0xc4) return c[pc + 1] === 0x84 ? 6 : 4;
  return LEN[op];
}

// lengths of fixed-size instructions; 0 marks variable or invalid ones
const LEN = new Uint8Array(256).fill(1);
for (const op of [0x10, 0x12, 0x15, 0x16, 0x17, 0x18, 0x19, 0x36, 0x37, 0x38, 0x39, 0x3a, 0xa9, 0xbc]) LEN[op] = 2;
for (const op of [0x11, 0x13, 0x14, 0x84, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xbb, 0xbd, 0xc0, 0xc1, 0xc6, 0xc7]) LEN[op] = 3;
for (let op = 0x99; op <= 0xa8; op++) LEN[op] = 3;
LEN[0xb9] = 5; LEN[0xba] = 5; LEN[0xc5] = 4; LEN[0xc8] = 5; LEN[0xc9] = 5;

interface Analysis {
  pcs: number[];
  leaders: Set<number>;
  // where control can arrive other than by falling through: entry, branch and handler targets
  targets: Set<number>;
  depth: Map<number, number>;
}

const analyses = new WeakMap<JMethod, Analysis>();

// Instruction starts, block leaders (entry, branch targets, handler bounds,
// line starts, and the instruction after anything that may leave the
// compiled code) and the operand stack depth at every reachable instruction.
function analyze(m: JMethod): Analysis {
  const known = analyses.get(m);
  if (known) return known;
  const cls = m.cls;
  const code = m.code!;
  const c = code.code;
  const leaders = new Set<number>([0]);
  const targets = new Set<number>([0]);
  for (const h of code.handlers) { leaders.add(h.start); leaders.add(h.end); leaders.add(h.handler); targets.add(h.handler); }
  if (code.lines) for (let i = 0; i < code.lines.length; i += 2) leaders.add(code.lines[i]);
  const pcs: number[] = [];
  for (let pc = 0; pc < c.length;) {
    pcs.push(pc);
    const op = c[pc];
    const len = insnLength(c, pc);
    if (op === 0xa8 || op === 0xa9 || op === 0xc9 || len === 0) throw new Unsupported("jsr/ret");
    const next = pc + len;
    if ((op >= 0x99 && op <= 0xa7) || op === 0xc6 || op === 0xc7) { targets.add(pc + s16(c, pc + 1)); leaders.add(next); }
    else if (op === 0xc8) { targets.add(pc + s32(c, pc + 1)); leaders.add(next); }
    else if (op === 0xaa || op === 0xab) {
      for (const x of switchTargets(c, pc)) targets.add(x);
      leaders.add(next);
    } else if (MAY_LEAVE.has(op)) {
      leaders.add(pc);
      leaders.add(next);
    } else if (op >= 0xac && op <= 0xb1 || op === 0xbf) leaders.add(next);
    pc = next;
  }
  for (const x of targets) leaders.add(x);

  const depth = new Map<number, number>();
  const work: [number, number][] = [[0, 0]];
  for (const h of code.handlers) work.push([h.handler, 1]);
  const indexOf = new Map(pcs.map((p, i) => [p, i]));
  while (work.length) {
    let [pc, d] = work.pop()!;
    for (;;) {
      const seen = depth.get(pc);
      if (seen !== undefined) {
        if (seen !== d) throw new Unsupported("inconsistent stack");
        break;
      }
      if (!indexOf.has(pc)) throw new Unsupported("bad pc");
      depth.set(pc, d);
      const op = c[pc];
      d += stackDelta(cls, c, pc);
      const next = pc + insnLength(c, pc);
      if ((op >= 0x99 && op <= 0xa6) || op === 0xc6 || op === 0xc7) { work.push([pc + s16(c, pc + 1), d]); pc = next; continue; }
      if (op === 0xa7) { pc += s16(c, pc + 1); continue; }
      if (op === 0xc8) { pc += s32(c, pc + 1); continue; }
      if (op === 0xaa || op === 0xab) {
        for (const x of switchTargets(c, pc)) work.push([x, d]);
        break;
      }
      if ((op >= 0xac && op <= 0xb1) || op === 0xbf) break;
      pc = next;
    }
  }
  const a = { pcs, leaders, targets, depth };
  analyses.set(m, a);
  return a;
}

// Targets of a tableswitch or lookupswitch, default first.
function switchTargets(c: Uint8Array, pc: number): number[] {
  const p = (pc + 4) & ~3;
  const out = [pc + s32(c, p)];
  if (c[pc] === 0xaa) for (let i = 0, n = s32(c, p + 8) - s32(c, p + 4) + 1; i < n; i++) out.push(pc + s32(c, p + 12 + i * 4));
  else for (let i = 0, n = s32(c, p + 4); i < n; i++) out.push(pc + s32(c, p + 12 + i * 8));
  return out;
}

// Targets of the branch or switch at pc, or none.
function branchTargets(c: Uint8Array, pc: number): number[] {
  const op = c[pc];
  if ((op >= 0x99 && op <= 0xa7) || op === 0xc6 || op === 0xc7) return [pc + s16(c, pc + 1)];
  if (op === 0xc8) return [pc + s32(c, pc + 1)];
  if (op === 0xaa || op === 0xab) return switchTargets(c, pc);
  return [];
}

// A loop of the bytecode range [h, e]: h is the target of back edges and e the
// last of them. It is emitted as a JS loop, so control enters its body only at
// h, in the order of its code, or through the dispatch at its start.
interface Loop {
  h: number;
  e: number;
  parent: Loop | null;
  // forward branch targets in the body, each closing a labeled block
  forward: Set<number>;
  // pcs in the body where a frame can resume or a handler starts
  ent: number[];
}

interface LoopPlan {
  loops: Loop[];
  // the method's body around the loops, which takes forward branches as a loop
  // does; null when a branch goes back to a place that is no loop's header
  body: Loop | null;
  byHeader: Map<number, Loop>;
  // back edges of loops that need not count every turn, with the loop's counter
  counted: Map<number, number>;
  // the innermost loop whose body holds pc: its header is before pc, its last back edge at or after; or body
  owner: (pc: number) => Loop | null;
  endingAt: Map<number, Loop[]>;
}

// Blocks nest in each other, and the engine's parser recurses for each.
const MAX_BLOCKS = 250;

// Picks the loops that become JS loops: no branch from outside lands in a
// body, every back edge in a body goes to the header of a loop around it, and
// loops nest. A loop that breaks these stays in the dispatch switch.
function planLoops(c: Uint8Array, a: Analysis): LoopPlan {
  const jumps: [number, number][] = [];
  const ends = new Map<number, number>();
  for (const pc of a.pcs) {
    if (!a.depth.has(pc)) continue;
    for (const t of branchTargets(c, pc)) {
      jumps.push([pc, t]);
      if (t <= pc && (ends.get(t) ?? -1) < pc) ends.set(t, pc);
    }
  }
  const ownerOf = (t: number) => {
    let h = -1;
    for (const [x, e] of ends) if (x < t && t <= e && x > h) h = x;
    return h;
  };
  // the header of a loop to drop, or -1
  const violation = (): number => {
    const hs = [...ends.keys()].sort((x, y) => x - y);
    for (let i = 0; i < hs.length; i++) {
      for (let j = i + 1; j < hs.length; j++) if (hs[j] <= ends.get(hs[i])! && ends.get(hs[j])! > ends.get(hs[i])!) return hs[j];
    }
    for (const [p, t] of jumps) {
      const h = ownerOf(t);
      if (h < 0) continue;
      if (p < h || p > ends.get(h)! || (t <= p && !ends.has(t))) return h;
    }
    return -1;
  };
  for (let h = violation(); h >= 0; h = violation()) ends.delete(h);

  const loops: Loop[] = [...ends].sort((x, y) => x[0] - y[0]).map(([h, e]) => ({ h, e, parent: null, forward: new Set(), ent: [] }));
  const byHeader = new Map(loops.map((l) => [l.h, l]));
  const forward = new Set(jumps.filter(([p, t]) => t > p).map(([, t]) => t));
  const flat = forward.size <= MAX_BLOCKS && jumps.every(([p, t]) => t > p || ends.has(t));
  const body: Loop | null = flat ? { h: -1, e: c.length, parent: null, forward: new Set(), ent: [] } : null;
  const owner = (pc: number) => {
    const h = ownerOf(pc);
    return h < 0 ? body : byHeader.get(h)!;
  };
  for (const l of loops) l.parent = owner(l.h);
  for (const [p, t] of jumps) if (t > p) owner(t)?.forward.add(t);
  const endingAt = new Map<number, Loop[]>();
  for (const l of [...loops].reverse()) {
    const list = endingAt.get(l.e);
    if (list) list.push(l);
    else endingAt.set(l.e, [l]);
  }
  const counted = new Map<number, number>();
  for (const l of loops) {
    const i = countedBy(c, a, l);
    if (i >= 0) counted.set(l.e, i);
  }
  return { loops, body, byHeader, owner, endingAt, counted };
}

// The local that l steps by one right before its only back edge, and changes
// nowhere else, or -1. Such a loop passes a multiple of COUNT_STEP often
// enough to spend its thread's slice only there, which leaves the engine a
// loop without a store of its own. One with a call or a monitor counts every
// turn, as another thread may be waiting for what it does.
const COUNT_STEP = 64;
function countedBy(c: Uint8Array, a: Analysis, l: Loop): number {
  let last = -1, i = -1;
  for (const pc of a.pcs) {
    if (pc < l.h || pc >= l.e) continue;
    const op = c[pc];
    if ((op >= 0xb6 && op <= 0xba) || op === 0xc2 || op === 0xc3) return -1;
    if (branchTargets(c, pc).includes(l.h)) return -1;
    last = pc;
  }
  const step = last < 0 || c[last] !== 0x84 ? 0 : (c[last + 2] << 24) >> 24;
  if (c[l.e] !== 0xa7 || (step !== 1 && step !== -1) || a.targets.has(l.e)) return -1;
  i = c[last + 1];
  for (const pc of a.pcs) if (pc >= l.h && pc < last && storesTo(c, pc, i)) return -1;
  return i;
}

function storesTo(c: Uint8Array, pc: number, i: number): boolean {
  const op = c[pc];
  let at = -1, wide = false;
  if (op >= 0x36 && op <= 0x3a) { at = c[pc + 1]; wide = op === 0x37 || op === 0x39; }
  else if (op >= 0x3b && op <= 0x4e) { at = (op - 0x3b) % 4; wide = (op >= 0x3f && op <= 0x42) || (op >= 0x47 && op <= 0x4a); }
  else if (op === 0x84) at = c[pc + 1];
  else if (op === 0xc4) { at = u16(c, pc + 2); wide = true; }
  return at === i || (wide && at + 1 === i);
}

// The JS that makes a local's value the one number type it holds for the whole
// method, "|0" or "+", by local, or "n" for a long in cells. A frame's values
// come from arrays, where the engine cannot tell their type; without this it
// checks them on every turn of a loop. Locals that hold references, other
// longs or several types have none.
function localTypes(m: JMethod, pcs: number[], cells: Set<number>): (string | undefined)[] {
  const types: (string | undefined)[] = [];
  const mixed = new Set<number>();
  const use = (i: number, type: string | null) => {
    if (type === null || (types[i] !== undefined && types[i] !== type)) mixed.add(i);
    else types[i] = type;
  };
  const byKind = ["|0", "n", "+", "+", null];
  let slot = 0;
  if (!m.isStatic) use(slot++, null);
  for (const p of m.params) {
    use(slot, "ZBCSI".includes(p[0]) ? "|0" : p[0] === "F" || p[0] === "D" ? "+" : p[0] === "J" ? "n" : null);
    slot += isWide(p) ? 2 : 1;
  }
  const c = m.code!.code;
  for (const pc of pcs) {
    const wide = c[pc] === 0xc4, op = wide ? c[pc + 1] : c[pc], i = wide ? u16(c, pc + 2) : c[pc + 1];
    if (op >= 0x15 && op <= 0x19) use(i, byKind[op - 0x15]);
    else if (op >= 0x36 && op <= 0x3a) use(i, byKind[op - 0x36]);
    else if (op >= 0x1a && op <= 0x2d) use((op - 0x1a) % 4, byKind[(op - 0x1a) >> 2]);
    else if (op >= 0x3b && op <= 0x4e) use((op - 0x3b) % 4, byKind[(op - 0x3b) >> 2]);
    else if (op === 0x84) use(i, "|0");
  }
  for (let i = 0; i < types.length; i++) if (mixed.has(i) || (types[i] === "n" && !cells.has(i))) types[i] = undefined;
  return types;
}

interface RegionInfo {
  a: Analysis;
  // basic block starts, and those of blocks that cannot reach a return
  starts: Set<number>;
  cold: Set<number>;
  // bytecode outside the cold blocks
  bytes: number;
}

const regionInfos = new WeakMap<JMethod, RegionInfo | null>();
const deopts = new WeakMap<JMethod, number>();

// Small loop-free callees without handlers can be inlined. Their cold blocks,
// which can only end in a throw, run in the interpreter after a deopt.
function regionInfo(m: JMethod): RegionInfo | null {
  let r = regionInfos.get(m);
  if (r !== undefined) return r;
  r = null;
  const code = m.code;
  if (code && !m.isSynchronized && !m.isAbstract && !m.polymorphic && m.name !== "<clinit>" && code.handlers.length === 0 && code.code.length <= 400) {
    try {
      r = basicBlocks(m, analyze(m));
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
    }
    // a method that cannot be a region is analyzed again if it is ever compiled
    if (r === null && m !== generating) analyses.delete(m);
  }
  regionInfos.set(m, r);
  return r;
}

function basicBlocks(m: JMethod, a: Analysis): RegionInfo | null {
  const c = m.code!.code;
  const starts = new Set<number>([0]);
  for (const pc of a.pcs) {
    const op = c[pc];
    const next = pc + insnLength(c, pc);
    let targets: number[] | null = null;
    if ((op >= 0x99 && op <= 0xa7) || op === 0xc6 || op === 0xc7) targets = [pc + s16(c, pc + 1)];
    else if (op === 0xc8) targets = [pc + s32(c, pc + 1)];
    else if (op === 0xaa || op === 0xab) targets = switchTargets(c, pc);
    if (targets) {
      for (const x of targets) {
        if (x <= pc) return null;
        starts.add(x);
      }
      starts.add(next);
    } else if ((op >= 0xac && op <= 0xb1) || op === 0xbf) starts.add(next);
  }
  starts.delete(c.length);
  // branches only go forward, so successors are decided before their predecessors
  const order = [...starts].sort((x, y) => y - x);
  const warm = new Set<number>();
  let bytes = 0;
  let end = c.length;
  for (const s of order) {
    let last = s;
    for (let pc = s; pc < end; pc += insnLength(c, pc)) last = pc;
    const op = c[last];
    const next = last + insnLength(c, last);
    let succ: number[];
    if ((op >= 0x99 && op <= 0xa6) || op === 0xc6 || op === 0xc7) succ = [last + s16(c, last + 1), next];
    else if (op === 0xa7) succ = [last + s16(c, last + 1)];
    else if (op === 0xc8) succ = [last + s32(c, last + 1)];
    else if (op === 0xaa || op === 0xab) succ = switchTargets(c, last);
    else if (op === 0xbf || (op >= 0xac && op <= 0xb1)) succ = [];
    else succ = [next];
    if (a.depth.has(s) && ((op >= 0xac && op <= 0xb1) || succ.some((x) => warm.has(x)))) {
      warm.add(s);
      bytes += end - s;
    }
    end = s;
  }
  if (!warm.has(0) || bytes > HOT_INLINE_BYTES) return null;
  const cold = new Set([...starts].filter((s) => !warm.has(s)));
  return { a, starts, cold, bytes };
}

// ---- code generation ---------------------------------------------------------

// A value of the operand stack that no statement has put in its variable yet:
// a JS expression without side effects that cannot throw, parenthesized unless
// it binds as tight as a name.
interface Val {
  x: string;
  // the locals and stack variables it reads, and whether it reads the heap
  locals?: number[];
  vars?: number[];
  mem?: boolean;
  // for a comparison's -1, 0 or 1: its operands and the result for NaN
  cmp?: [string, string, number];
  // for a 0 or 1: the JS condition that says which
  bool?: string;
}

// a name or literal, which costs nothing to read twice
const ATOM = /^(?:[A-Za-z_]\w*|\d[\d.]*(?:e[+-]?\d+)?n?|\(-[\w.+-]+\))$/;
// the engine's parser recurses for each level of an expression
const MAX_EXPRESSION = 120;

// x computed from the values of
function derived(x: string, ...of: Val[]): Val {
  let locals: number[] | undefined, vars: number[] | undefined, mem = false;
  for (const v of of) {
    if (v.locals) locals = locals ? locals.concat(v.locals) : v.locals;
    if (v.vars) vars = vars ? vars.concat(v.vars) : v.vars;
    mem ||= v.mem === true;
  }
  return { x, locals, vars, mem };
}

// The operand stack of a body while its code is generated. A slot without a
// pending value has it in its variable.
class Operands {
  private vals: (Val | undefined)[] = [];
  // the values pending at a label that a frame can resume at go into their
  // variables ahead of it, as a resumed frame has them there already
  private held: Set<Val | undefined> | null = null;
  private before: string[] = [];
  // names and constants known not to hold null
  nn = new Set<string>();

  private S: (i: number) => string;
  // where a value's assignment to its variable goes
  out: string[];

  constructor(S: (i: number) => string, out: string[]) {
    this.S = S;
    this.out = out;
  }

  get(i: number): Val {
    return this.vals[i] ?? { x: this.S(i), vars: [i] };
  }

  x(i: number): string {
    return this.vals[i]?.x ?? this.S(i);
  }

  set(i: number, v: Val) {
    this.vals[i] = v;
    if (v.x.length > MAX_EXPRESSION) this.materialize(i);
  }

  // a statement is about to assign the variable of slot i
  write(i: number) {
    this.vals[i] = undefined;
    for (let j = 0; j < this.vals.length; j++) if (this.vals[j]?.vars?.includes(i)) this.materialize(j);
    this.nn.delete(this.S(i));
  }

  label(before: string[] | null) {
    this.held = before && new Set(this.vals);
    if (before) this.before = before;
  }

  materialize(i: number) {
    const v = this.vals[i];
    if (!v) return;
    this.write(i);
    (this.held?.has(v) ? this.before : this.out).push(`${this.S(i)}=${v.x};`);
    if (this.nn.has(v.x)) this.nn.add(this.S(i));
  }

  // slot i as a name or literal
  atom(i: number): Val {
    const v = this.vals[i];
    if (v && !ATOM.test(v.x)) this.materialize(i);
    return this.get(i);
  }

  // every slot below depth goes into its variable
  flush(depth: number) {
    for (let i = 0; i < depth; i++) this.materialize(i);
  }

  // the assignments that flush would make, for a path that leaves the code
  spill(depth: number): string {
    const vals = this.vals.slice(), nn = new Set(this.nn), out = this.out, held = this.held;
    this.out = [];
    this.held = null;
    this.flush(depth);
    const text = this.out.join("");
    this.vals = vals;
    this.nn = nn;
    this.out = out;
    this.held = held;
    return text;
  }

  // Before a call with its arguments from base on. What is still pending then,
  // below them or as an argument of an inlined callee, reads only locals,
  // constants and lower slots, so any path can spill it and compute it again.
  beforeCall(base: number, depth: number) {
    for (let i = 0; i < depth; i++) {
      const v = this.vals[i];
      if (v && (v.mem || (i < base ? v.vars : !ATOM.test(v.x) || v.vars?.some((j) => j >= base)))) this.materialize(i);
    }
  }

  // the values that read local i, or the heap, are taken before it changes
  beforeStore(i: number) {
    for (let j = 0; j < this.vals.length; j++) if (this.vals[j]?.locals?.includes(i)) this.materialize(j);
  }

  beforeHeapWrite() {
    for (let j = 0; j < this.vals.length; j++) if (this.vals[j]?.mem) this.materialize(j);
  }

  // A frame can resume at a label with every slot in its variable, where a
  // value that reads one would be computed again from its own result.
  beforeResume() {
    for (let i = 0; i < this.vals.length; i++) {
      const v = this.vals[i];
      if (v?.vars && !ATOM.test(v.x)) this.materialize(i);
    }
  }

  // drops the slots from depth on
  truncate(depth: number) {
    if (this.vals.length > depth) this.vals.length = depth;
  }
}

// A method body being emitted: the compiled method, or a callee inlined into
// it as a region.
interface Body {
  m: JMethod;
  a: Analysis;
  L: (i: number) => string;
  S: (i: number) => string;
  out: string[];
  ops: Operands;
  // parameters of an inlined callee that are its caller's names and literals
  sub: (string | undefined)[];
  region: Region | null;
  // instructions before this pc were emitted already, as part of a fused sequence
  skip: number;
}

interface Region {
  // value of ifs while the region runs
  id: number;
  level: number;
  // variable that takes the return value
  result: string | null;
  parent: Body;
  // the invoke in parent, and parent's operand stack below its arguments
  callPc: number;
  base: number;
  // puts parent's pending values below the arguments in their variables
  below: string;
  // whether its code can throw or deoptimize, and so needs a frame rebuilt then
  throws: boolean;
}

// How the shared exit leaves compiled code.
const EXIT_SUSPEND = 0, EXIT_FALLBACK = 1, EXIT_INTERPRET = 2, EXIT_RETHROW = 3, EXIT_ERROR = 4;

// where the shared exit leaves the frame (pc and stack depth) and how, as one number
function exitCode(pc: number, sp: number, kind: number): number {
  if (sp > 1023) throw new Unsupported("operand stack too deep");
  return pc * 8192 + sp * 8 + kind;
}

// State of one compilation.
interface Gen {
  // the innermost loop around the instruction being emitted, in a method with loops that carry longs
  loop: Loop | null;
  // the text to leave the loops around the instruction with, on a jump to target
  leave: (target: number) => string;
  t: JThread;
  K: (v: any) => string;
  regions: Body[];
  inlined: number;
  top: Body;
  plan: LoopPlan;
  // pcs the shared exit leaves at: the frame resumes there or at the next instruction
  resume: Set<number>;
  // leave through the shared exit, which spills the frame's state; kind is an EXIT_* value
  exit: (pc: number, sp: number, kind: number) => string;
  // the code of such an exit, for a helper that picks it at run time
  xcode: (pc: number, sp: number, kind: number) => number;
  // run this one instruction in the interpreter
  slow: (pc: number, sp: number) => string;
  call: (pc: number, sp: number) => string;
  // the constant for the call site at pc
  site: (pc: number) => string;
  // makes f the method's Frame, before it leaves compiled code
  own: () => string;
}

// the method being compiled
let generating: JMethod | null = null;

// Runs use the code of earlier ones (src/savedcode.ts). What the code assumes of
// a class of the program must come from a constant, an inlined method or a class
// that the instructions name, which are what CodeStore.keep looks at.
function generate(t: JThread, m: JMethod): { src: string; consts: any[] } {
  generating = m;
  try {
    return generateCode(t, m);
  } finally {
    generating = null;
    // inlinable methods keep it in their region info
    analyses.delete(m);
  }
}

function generateCode(t: JThread, m: JMethod, useCells = true): { src: string; consts: any[] } {
  const code = m.code!;
  const a = analyze(m);
  const consts: any[] = [];
  const index = new Map<any, number>();
  // a constant used again shares its slot; inline caches pass fresh arrays, so they stay apart
  const K = (v: any) => {
    let i = index.get(v);
    if (i === undefined) {
      i = consts.push(v) - 1;
      index.set(v, i);
    }
    return `k${i}`;
  };
  const nl = code.maxLocals, ns = code.maxStack + 2;
  // the long locals each loop stores, for loops that carry one: that read it before they store it
  const stored = new Map<Loop, Set<number>>();
  const plan = planLoops(code.code, a);
  for (const l of useCells ? plan.loops : []) {
    const c = code.code, list = new Set<number>(), read = new Set<number>();
    let carries = false;
    for (const pc of a.pcs) {
      if (pc < l.h || pc > l.e) continue;
      const op = c[pc];
      if (op === 0x16) read.add(c[pc + 1]);
      else if (op >= 0x1e && op <= 0x21) read.add(op - 0x1e);
      const i = op === 0x37 ? c[pc + 1] : op >= 0x3f && op <= 0x42 ? op - 0x3f : -1;
      if (i < 0) continue;
      if (read.has(i) && !list.has(i)) carries = true;
      list.add(i);
    }
    if (carries) stored.set(l, list);
  }
  const types = plan.loops.length ? localTypes(m, a.pcs, new Set([...stored.values()].flatMap((list) => [...list]))) : [];
  for (const list of stored.values()) for (const i of list) if (types[i] !== "n") list.delete(i);
  // Which loops keep cells is known once their code is: until then a use of a
  // long is a mark of the innermost loop around it.
  const L = (i: number) => (g.loop !== null && types[i] === "n" ? `§V${g.loop.h},${i}§` : `l${i}`);
  const leave = (target: number) => (g.loop !== null ? `§J${g.loop.h},${target}§` : "");
  const calling = new Set<Loop>();
  const S = (i: number) => `s${i}`;
  const spillLocals = () => Array.from({ length: nl }, (_, i) => `L[${i}]=l${i};`).join("");
  const code0: string[] = [];
  const top: Body = { m, a, L, S, out: code0, ops: new Operands(S, code0), sub: [], region: null, skip: 0 };
  const resume = new Set<number>();
  const xcode = (pc: number, sp: number, kind: number) => {
    resume.add(pc);
    return exitCode(pc, sp, kind);
  };
  const exit = (pc: number, sp: number, kind: number) => `{x=${xcode(pc, sp, kind)};break X;}`;
  // call sites by pc; T is the one at pc 0, for where the pc does not matter
  const self = K(m);
  const sites = new Map<number, string>();
  const site = (pc: number) => {
    let name = sites.get(pc);
    if (name === undefined) sites.set(pc, (name = `T${pc}`));
    return name;
  };
  const sync = m.isSynchronized;
  const own = sync
    ? `{const o=rt.own(t,d,T,f);if(f===null){o.lock=lk;o.needLock=nl;LK[d]=null;}f=o;}`
    : "f=rt.own(t,d,T,f);";
  const g: Gen = {
    site, own: () => own,
    loop: null, leave, t, K, regions: [], inlined: 0, top, plan, resume, exit, xcode,
    slow: (pc, sp) => exit(pc, sp, EXIT_FALLBACK),
    call: (pc, sp) => exit(pc, sp, EXIT_INTERPRET),
  };

  // where each leader's code starts in top.out; its label is known once all exits are
  const marks: { pc: number; at: number; before: string[] }[] = [];
  for (const pc of a.pcs) {
    if (pc < top.skip) continue;
    if (a.leaders.has(pc)) {
      top.ops.label(null);
      top.ops.beforeResume();
      // other paths reach a jump target with their values in the variables
      if (a.targets.has(pc) && a.depth.has(pc)) top.ops.flush(a.depth.get(pc)!);
      const before: string[] = [];
      marks.push({ pc, at: top.out.push("") - 1, before });
      // an instruction that may leave the code is one a frame can resume at
      top.ops.label(MAY_LEAVE.has(code.code[pc]) ? before : null);
    }
    if (stored.size) {
      // a header's owner is the loop around its own
      const l = plan.byHeader.get(pc) ?? plan.owner(pc);
      g.loop = l === null || l.h < 0 ? null : l;
    }
    const from = top.out.length;
    if (a.depth.has(pc)) insn(g, top, pc);
    if (g.loop !== null && RUNS_JAVA.test(top.out.slice(from).join(""))) for (let l: Loop | null = g.loop; l; l = l.parent) calling.add(l);
    // falling out of the last instruction leaves the loop
    for (const l of plan.endingAt.get(pc) ?? []) top.out.push(code.code[pc] === 0xa7 || code.code[pc] === 0xc8 ? "}" : `break L${l.h};}${g.loop ? `§E${l.h}§` : ""}`);
  }
  g.loop = null;
  // A frame resumes at an exit's pc or, once the call there returns, the next
  // one. Other leaders only keep pc right for handlers and line numbers.
  for (const r of g.regions) {
    if (!r.region!.throws) continue;
    let q: Body = r;
    while (q.region!.parent.region) q = q.region!.parent;
    resume.add(q.region!.callPc);
  }
  const resumes = new Set<number>();
  a.pcs.forEach((pc, i) => {
    if (!resume.has(pc)) return;
    resumes.add(pc);
    if (i + 1 < a.pcs.length) resumes.add(a.pcs[i + 1]);
  });
  const entries = new Set([...a.targets, ...resumes]);
  // The exits read every stack slot, so a value left in one would live, boxed,
  // through each turn of a loop. A loop that starts on an empty stack drops them.
  // So does one in a variable of an inlined callee.
  const deopt = g.regions.length ? deoptCatch(g) : "";
  // the variables of the operand stack and of inlined callees that the code
  // names; the catch of an exception names s0
  const named = new Set((S(0) + " " + top.out.join(" ") + marks.map((x) => x.before.join("")).join(" ") + deopt).match(/\b(?:i\d+_[ls]|s)\d+\b/g));
  const slots = Array.from({ length: ns }, (_, i) => i).filter((i) => named.has(S(i)));
  const held = [...named].filter((v) => v[0] === "s" || stored.size > 0);
  const drop = held.length ? `${held.map((v) => `${v}=`).join("")}0;` : "";
  const dropAt = (pc: number) => (a.depth.get(pc) === 0 ? drop : "");
  const enterAt = (pc: number) => (stored.size ? `§O${pc}§` : "");
  const landAt = (pc: number) => (stored.size ? `§R${pc}§` : "");
  const { mark, start } = markWriter(plan, marks.map((x) => x.pc), entries, resumes, new Set(code.handlers.map((h) => h.handler)), dropAt, enterAt, landAt);
  marks.forEach(({ pc, at, before }, i) => {
    let code0 = top.out.slice(at + 1, marks[i + 1]?.at).join("");
    // only a synchronized method can throw as it returns
    if (!m.isSynchronized) code0 = code0.replaceAll("rt.done(t,f,", "");
    const label = mark(pc);
    top.out[at] = before.join("") + (READS_PC.test(code0) ? label : label.slice(0, -`pc=${pc};`.length));
  });

  const params = Array.from({ length: m.argSlots }, (_, i) => `a${i}`);
  const fname = `${m.cls.name}_${m.name}`.replace(/[^A-Za-z0-9_$]/g, "_");
  const out: string[] = [];
  // direct calls pass arguments as parameters and a frame without arrays
  out.push("", `return (function ${fname}(t,f,d${params.map((p) => "," + p).join("")}){`);
  const vars = [...Array.from({ length: nl }, (_, i) => `l${i}`), ...named];
  const declarations = out.push("") - 1;
  // a long the frame has not set yet is no BigInt
  const typed = (i: number, v: string) => `${L(i)}=${types[i] === "|0" ? `${v}|0` : types[i] === "+" ? `+${v}` : types[i] === "n" ? `typeof ${v}==="bigint"?${v}:0n` : v};`;
  const unset = types.map((type, i) => (type && i >= params.length ? `${L(i)}=0${type === "n" ? "n" : ""};` : "")).join("");
  // a compiled caller leaves the monitor to the callee
  const lock = sync ? `lk=${m.isStatic ? `t.vm.mirror(${K(m.cls)})` : "a0"};if(t.vm.tryMonitorEnter(t,lk))LK[d]=lk;else nl=true;` : "";
  out.push(`if(f===null){${params.map((p, i) => typed(i, p)).join("")}${unset}${lock}}else{L=f.locals;S=f.stack;pc=f.pc;${sync ? "lk=f.lock;" : ""}${Array.from({ length: nl }, (_, i) => typed(i, `L[${i}]`)).join("")}${slots.map((i) => `${S(i)}=S[${i}];`).join("")}}`);
  // a frame the interpreter left elsewhere steps to the next entry
  const elsewhere = "default:return rt.viaInterpreter(t,f);}";
  // U holds the code, which breaks out of it with t.thrown set
  const gone = `return f===null?E:f.direct?${UNWIND}:1;`;
  const locked = sync ? ",lk" : "";
  const unwound = `if(xs>=0){${S(0)}=t.thrown;t.thrown=null;pc=xs;continue;}if(xs<-1){x=-xs-2;xe=new rt.JavaThrow(t.thrown);break X;}${gone}`;
  // a contended synchronized method leaves, and the run loop takes the monitor
  out.push(`X:{${sync ? `if(nl){x=${xcode(0, 0, EXIT_SUSPEND)};break X;}` : ""}D:for(;;){try{U:{${plan.body ? `${start}${elsewhere}}` : "switch(pc){"}`);
  const cells = new Map<number, number[]>();
  const body = stored.size ? settle(top.out.join("\n"), plan, stored, calling, cells) : null;
  // every loop calls something: the code made for cells only costs there
  if (body !== null && cells.size === 0) return generateCode(t, m, false);
  regionCount += g.regions.length;
  loopCount += plan.loops.length;
  const back = cells.size ? `if(cz!==0){switch(cz-1){${[...cells].map(([h, list]) => `case ${h}:${list.map((i) => `l${i}=C[${i}];`).join("")}break;`).join("")}}cz=0;}` : "";
  if (body === null) out.push(...top.out);
  else out.push(body);
  out.push(`${plan.body ? "" : elsewhere}}}catch(e){${back}`);
  out.push(deopt);
  out.push(`xs=rt.caught(t,f,d,T,pc,e${locked});if(xs>=0){${S(0)}=t.thrown;t.thrown=null;pc=xs;continue;}if(xs<-1){x=-xs-2;xe=e;break X;}${gone}}`);
  // outside the try, since unwind throws when the frames below belong to a nested run of the interpreter
  out.push(`${back}xs=rt.unwind(t,f,d,T,pc${locked});${unwound}}}`);
  // the shared exit: spill into the frame's arrays, then leave as x says
  const stack = Array.from({ length: ns }, (_, i) => `case ${ns - i}:${named.has(S(ns - i - 1)) ? `S[${ns - i - 1}]=${S(ns - i - 1)};` : ""}`).join("");
  out.push(`${back}${own}L=f.locals;S=f.stack;f.pc=x>>>13;xs=x>>>3&1023;${spillLocals()}switch(xs){${stack}}f.sp=xs;return rt.leave(t,f,x,xe);})`);
  const body1 = out.join("\n");
  const temps = ["tm", "r", "a", "v", "ic", "ifs=0", "dpc=0", "dsp=0", "rp=0", "x=0", "xs=0", "xe=null", "cz=0"]
    .filter((d) => new RegExp(`(?<![.\\w$])${d.split("=")[0]}(?![\\w$])`).test(body1));
  out[declarations] = `${/(?<![.\w$])vm\./.test(body1) ? "const vm=t.vm;" : ""}let ${["L", "S", "pc=0", ...(sync ? ["lk", "nl=false"] : []), ...temps, ...vars].join(",")};`;
  // constants and the runtime functions that hot code calls are read from the
  // closure: K[i] and rt.x would go through an inline cache until the engine
  // optimizes the code
  const used = new Set<string>();
  const src = out.join("\n").replace(COLD_OR_MUTABLE, (_, name: string) => {
    used.add(name);
    return `rt_${name}`;
  });
  const shared = [["SP", "SITES"], ["LK", "LOCKS"], ["Q", "LIMIT"]].filter(([n]) => new RegExp(`\\b${n}[.[]`).test(src)).map(([n, member]) => `,${n}=rt.${member}`).join("");
  const header = `const W=rt.w64,W32=rt.w32,C=rt.c64,E=rt.E${shared}${[...used].map((n) => `,rt_${n}=rt.${n}`).join("")}${consts.map((_, i) => `,k${i}=K[${i}]`).join("")},T=rt.siteBase(${self})${[...sites].map(([pc, name]) => `,${name}=T+${pc}`).join("")};`;
  return { src: header + src, consts };
}

// Code that reads pc if it throws, for the handler and the line number: what
// else throws names its pc itself.
const READS_PC = /break U|\(t,null,|\bnew |\bvm\.|\brt\.(?!(?:lcmp|fcmp|f2i|f2l|hi|lo|withHi|withLo|hilo|aioobe|npe|div0|cast|instance|storable|DEOPT)\b)/;

// The runtime's members that compiled code reads through rt: those only cold
// paths call, which a constant would not speed up, and the one that changes.
const COLD_OR_MUTABLE = /\brt\.(?!(?:xc|w64|w32|c64|viaInterpreter|caught|unwind|leave|own|left|contend|done|deopted|noteDeopt|frame|JavaThrow|PendingThrow|DEOPT|cast|storable|aioobe|div0|vhTarget)\b)(\w+)/g;

// Code of an inlined region that may throw or deoptimize, or that holds a region that may.
const CAN_THROW = /\bthrow\b|\bnew |\bvm\.|\brt\.|\bifs=|\bnp\(/;

// Code that may run other Java code, which uses the cells too.
const RUNS_JAVA = /\(t,null,|rt\.(slowCall|callv|callvMany|concat|vhTarget|basicTarget|memberTarget|virtualTarget|contend)\(|vm\.monitor/;

// Replaces the marks generateCode left: the outermost loops that run no other
// Java code keep the longs they store in cells.
function settle(src: string, plan: LoopPlan, stored: Map<Loop, Set<number>>, calling: Set<Loop>, cells: Map<number, number[]>): string {
  const keeper = new Map<number, Loop | null>();
  for (const l of plan.loops) {
    let k: Loop | null = null;
    for (let o: Loop | null = l; o; o = o.parent) if (o.h >= 0 && !calling.has(o) && stored.get(o)?.size) k = o;
    keeper.set(l.h, k);
    if (k) cells.set(k.h, [...stored.get(k)!]);
  }
  // The loops that jump to each pc after them: the longs are copied back there,
  // as V8 drops the optimized code of a loop when code in it runs for the first time.
  const landing = new Map<number, Set<number>>();
  const load = (h: number) => `${cells.get(h)!.map((i) => `l${i}=C[${i}];`).join("")}cz=0;`;
  return src.replace(/§([VJREO])(\d+)(?:,(\d+))?§/g, (_, kind: string, header: string, arg: string) => {
    const k = keeper.get(+header) ?? null, n = +arg;
    if (kind === "V") return k && cells.get(k.h)!.includes(n) ? `C[${n}]` : `l${n}`;
    if (kind === "R") return [...landing.get(+header) ?? []].map((h) => `if(cz===${h + 1}){${load(h)}}`).join("");
    if (k === null) return "";
    if (kind === "J") {
      if (n < k.h) return load(k.h);
      if (n > k.e) landing.set(n, (landing.get(n) ?? new Set()).add(k.h));
      return "";
    }
    if (k.h !== +header) return "";
    return kind === "E" ? load(k.h) : `${cells.get(k.h)!.map((i) => `C[${i}]=l${i};`).join("")}cz=${k.h + 1};`;
  });
}

// The text that starts the code of the leader at pc: it closes the block that
// ends there and opens the loop that starts there. Without plan.body it also
// labels pc as an entry of the dispatch switch, outside loops. With it, start
// opens the body's blocks and the switch to the ones where a frame resumes.
//
// A loop body has no case labels, so a frame that resumes in one (after a call,
// at a handler, at the header of an inner loop) enters at the case of the
// outermost loop, which saves pc in rp.
// Each loop starts with its own switch on rp, which breaks to the block that
// ends at the resume pc, or at the header of the loop around it.
function markWriter(plan: LoopPlan, marked: number[], entries: Set<number>, resumes: Set<number>, handlers: Set<number>, dropAt: (header: number) => string, enterAt: (header: number) => string, landAt: (pc: number) => string): { mark: (pc: number) => string; start: string } {
  // the block of l that ends at or around entry p
  const blockOf = (l: Loop, p: number) => {
    let o = plan.owner(p)!;
    if (o === l) return p;
    while (o.parent !== l) o = o.parent!;
    return o.h;
  };
  const blocks = new Map<Loop, Set<number>>();
  for (const l of plan.body ? [...plan.loops, plan.body] : plan.loops) {
    // the run loop also enters at a header that the interpreter jumps back to
    l.ent = marked.filter((p) => p > Math.max(l.h, 0) && p <= l.e && (resumes.has(p) || handlers.has(p) || plan.byHeader.has(p) || (l === plan.body && l.forward.has(p))));
    blocks.set(l, new Set([...l.forward, ...l.ent.map((p) => blockOf(l, p))]));
  }
  const openBlocks = (l: Loop) => [...blocks.get(l)!].sort((x, y) => y - x).map((b) => `B${b}:{`).join("");
  // the cases of l's switch, those that share a block together: a resume pc in
  // an inner loop leaves rp for that loop's own switch
  const cases = (l: Loop, from: string) => l.ent.map((p, i) => {
    const b = blockOf(l, p);
    if (b === p) return `case ${p}:break B${b};`;
    const next = l.ent[i + 1];
    return `case ${p}:${next !== undefined && blockOf(l, next) === b ? "" : `rp=${from};break B${b};`}`;
  }).join("");
  const open = (l: Loop) => `${enterAt(l.h)}L${l.h}:for(;;){${openBlocks(l)}${l.ent.length ? `if(rp){xs=rp;rp=0;switch(xs){${cases(l, "xs")}}}` : ""}${dropAt(l.h)}`;
  const { body } = plan;
  const start = body === null ? "" : `${openBlocks(body)}if(pc!==0){switch(pc){${cases(body, "pc")}`;
  const mark = (pc: number) => {
    const o = plan.owner(pc);
    const l = plan.byHeader.get(pc);
    let s = o && blocks.get(o)!.has(pc) ? "}" : "";
    if (!o) {
      if (l?.ent.length) s += `${l.ent.map((p) => `case ${p}:`).join("")}rp=pc;`;
      if (entries.has(pc)) s += `case ${pc}:`;
    }
    return `${s}${landAt(pc)}${l ? open(l) : ""}pc=${pc};`;
  };
  return { mark, start };
}

// An exception or deopt inside a region: give each inlined callee a real
// frame, so stack traces and handlers see them, then continue from the
// innermost one in the run loop.
function deoptCatch(g: Gen): string {
  // regions that rebuild the same frames share a case; the exit comes from a table
  const cases = new Map<string, number[]>();
  const exits = [0];
  for (const r of g.regions) {
    if (!r.region!.throws) continue;
    const chain: Body[] = [];
    for (let q: Body = r; q.region; q = q.region.parent) chain.unshift(q);
    const outer = chain[0].region!;
    let s = chain.map((q) => q.region!.below.replace(/§V\d+,(\d+)§/g, "l$1")).join("");
    chain.forEach((q, k) => {
      const code = q.m.code!;
      const inner = chain[k + 1]?.region;
      const locals = Array.from({ length: code.maxLocals }, (_, i) => q.L(i));
      const stack = Array.from({ length: inner ? inner.base : code.maxStack }, (_, i) => q.S(i));
      const at = inner ? `${inner.callPc},${inner.base}` : "dpc,dsp";
      s += `t.push(rt.frame(${g.K(q.m)},[${locals}],[${stack}],${at}));`;
    });
    exits[r.region!.id] = exitCode(outer.callPc, outer.base, 0);
    const ids = cases.get(s);
    if (ids) ids.push(r.region!.id);
    else cases.set(s, [r.region!.id]);
  }
  if (!cases.size) return "";
  const body = [...cases].map(([s, ids]) => `${ids.map((id) => `case ${id}:`).join("")}${s}break;`).join("");
  const callee = `${g.K(g.regions.map((r) => r.m))}[ifs-1]`;
  return `if(ifs!==0){if(e!==rt.DEOPT){dpc=e instanceof rt.PendingThrow&&e.pc!==undefined?e.pc:0;dsp=0;}` +
    `rt.deopted(${callee},${g.K(g.top.m)});${stats ? `rt.noteDeopt(${callee},e);` : ""}${g.own()}switch(ifs){${body}}x=${g.K(exits)}[ifs];ifs=0;if(f.direct)f.direct=false;` +
    `x+=e===rt.DEOPT?${EXIT_SUSPEND}:e instanceof rt.JavaThrow?${EXIT_RETHROW}:${EXIT_ERROR};xe=e;break X;}`;
}

// Inlines callee at an invoke in parent on variables of its own. Its branches
// only go forward, so each block start closes a labeled block that the
// branches to it break out of. Throws NoInline when it cannot be inlined.
function genRegion(g: Gen, parent: Body, callee: JMethod, args: string[], result: string | null, callPc: number, base: number): string {
  const level = (parent.region?.level ?? 0) + 1;
  // inlinable() first: a method with breakpoints has patched bytecode to analyze
  const info = !noInline && level <= MAX_INLINE_DEPTH && (deopts.get(callee) ?? 0) < MAX_DEOPTS && inlinable(callee) ? regionInfo(callee) : null;
  // a caller and its callee reach THRESHOLD together, so half of it counts as hot
  const limit = callee.hot >= THRESHOLD / 2 || callee.jit !== null ? HOT_INLINE_BYTES : MAX_INLINE_BYTES;
  if (!info || info.bytes > limit || g.inlined + info.bytes > MAX_INLINED) throw NO_INLINE;
  for (let q: Body | null = parent; q; q = q.region?.parent ?? null) if (q.m === callee) throw NO_INLINE;
  const id = g.regions.length + 1;
  const p = `i${level}_`;
  const label = `R${id}`;
  const sub: (string | undefined)[] = [], out: string[] = [], S = (i: number) => `${p}s${i}`;
  const b: Body = {
    m: callee, a: info.a, L: (i) => sub[i] ?? `${p}l${i}`, S, out, ops: new Operands(S, out), sub,
    region: { id, level, result, parent, callPc, base, below: parent.ops.spill(base), throws: true }, skip: 0,
  };
  const mark = g.regions.length, inlined = g.inlined;
  g.regions.push(b);
  g.inlined += info.bytes;
  try {
    const written = storedLocals(callee);
    for (let i = 0; i < args.length; i++) {
      if (!written.has(i)) sub[i] = args[i];
      else b.out.push(`${b.L(i)}=${args[i]};`);
      if (nonNull(parent, args[i])) b.ops.nn.add(b.L(i));
    }
    const starts = [...info.starts].filter((s) => s !== 0).sort((x, y) => y - x);
    const from = b.out.push(`${label}:{`, ...starts.map((s) => `${label}_${s}:{`)) - starts.length - 1;
    let cold = false;
    for (const pc of info.a.pcs) {
      if (pc < b.skip) continue;
      if (info.starts.has(pc)) {
        if (info.a.depth.has(pc) && !cold) b.ops.flush(info.a.depth.get(pc)!);
        if (pc !== 0) b.out.push("}");
        cold = info.cold.has(pc);
        if (cold) b.out.push(`dpc=${pc};dsp=${info.a.depth.get(pc) ?? 0};throw rt.DEOPT;`);
      }
      if (cold || !info.a.depth.has(pc)) continue;
      insn(g, b, pc);
    }
    b.out.push("}");
    const head = b.out.slice(0, from).join("");
    let body = b.out.slice(from).join("");
    if (CAN_THROW.test(body)) return `${head}ifs=${id};${body}ifs=${parent.region?.id ?? 0};`;
    b.region!.throws = false;
    // a block that only its last statement leaves needs no label
    const end = `break ${label};}`;
    if (starts.length === 0 && body.indexOf(end.slice(0, -1)) === body.length - end.length) body = body.slice(label.length + 2, -end.length);
    return head + body;
  } catch (e) {
    g.regions.length = mark;
    g.inlined = inlined;
    throw e;
  }
}

// Whether `this` of m is never overwritten, so aload_0 is never null.
const keepsThis = new WeakMap<JMethod, boolean>();
function thisKept(m: JMethod): boolean {
  let k = keepsThis.get(m);
  if (k === undefined) {
    const c = m.code!.code;
    k = !m.isStatic;
    for (const pc of analyze(m).pcs) {
      const op = c[pc];
      if (op === 0x4b || (op === 0x3a && c[pc + 1] === 0) || (op === 0xc4 && c[pc + 1] === 0x3a && u16(c, pc + 2) === 0)) k = false;
    }
    keepsThis.set(m, k);
  }
  return k;
}

// a negative literal in parentheses, so "a- -5" cannot become "a--5"
const literal = (x: string) => (x.startsWith("-") ? `(${x})` : x);

// whether x, a name or a value of body b, cannot be null
function nonNull(b: Body, x: string): boolean {
  return b.ops.nn.has(x) || (x === b.L(0) && thisKept(b.m));
}

// The name x was checked for null, or was just made: it needs no check until it
// is assigned or a jump arrives. A debugger may set a local of a suspended frame.
function checked(g: Gen, b: Body, x: string) {
  if (g.t.vm.debugger === null && x !== "null" && /^[A-Za-z_]\w*$/.test(x)) b.ops.nn.add(x);
}

// The statement that throws for a null x, or "" when it cannot be null.
function npCheck(g: Gen, b: Body, x: string, pc: number): string {
  if (nonNull(b, x)) return "";
  checked(g, b, x);
  return `if(${x}===null)rt.npe(${pc});`;
}

// The JS condition for `v rel 0`.
function compare(v: Val, rel: string): string {
  if (v.cmp) {
    const [a, b, nan] = v.cmp;
    // NaN makes the result nan, which may satisfy a relation that NaN fails in JS
    if (rel[0] === "<" && nan < 0) return `!(${a}${rel === "<" ? ">=" : ">"}${b})`;
    if (rel[0] === ">" && nan > 0) return `!(${a}${rel === ">" ? "<=" : "<"}${b})`;
    return `${a}${rel}${b}`;
  }
  if (v.bool !== undefined && rel === "===") return `!(${v.bool})`;
  if (v.bool !== undefined && rel === "!==") return v.bool;
  return `${v.x}${rel}0`;
}

// Emits the instruction at pc of body b.
function insn(g: Gen, b: Body, pc: number) {
  const d = b.a.depth.get(pc)!;
  if (b.a.targets.has(pc)) {
    b.ops.truncate(0);
    b.ops.nn.clear();
  }
  insnCode(g, b, pc);
  b.ops.truncate(d + stackDelta(b.m.cls, b.m.code!.code, pc));
}

function insnCode(g: Gen, b: Body, pc: number) {
  const { m, L, S, ops, region } = b;
  const t = g.t, vm = t.vm, K = g.K;
  const cls = m.cls;
  const cp = cls.cf!.cp;
  const c = m.code!.code;
  const emit = (s: string) => b.out.push(s);
  let d = b.a.depth.get(pc)!;
  const op = c[pc];
  const next = pc + insnLength(c, pc);
  // in an inlined region, an instruction that leaves compiled code (most often
  // one that never ran, so its constant is unresolved) deoptimizes; else its
  // frame may resume at it, with every slot in its variable
  const slow = (pc: number, sp: number) => {
    if (region) return `${ops.spill(sp)}dpc=${pc};dsp=${sp};throw rt.DEOPT;`;
    ops.flush(sp);
    // the interpreter's result can be null in a slot that held a checked value
    ops.nn.clear();
    return g.slow(pc, sp);
  };
  // the value k slots below the top, to read once, and its name to read twice
  const val = (k = 0) => ops.x(d - 1 - k);
  const atom = (k = 0) => ops.atom(d - 1 - k).x;
  const push = (x: string) => ops.set(d, { x });
  // a statement assigns the variable of slot i
  const assign = (i: number, x: string) => {
    ops.write(i);
    emit(`${S(i)}=${x};`);
  };
  const unary = (i: number, f: (a: string) => string) => {
    const v = ops.get(i);
    ops.set(i, derived(f(v.x), v));
  };
  const binary = (i: number, j: number, f: (a: string, b: string) => string) => {
    const x = ops.get(i), y = ops.get(j);
    ops.set(i, derived(f(x.x, y.x), x, y));
  };
  const load = (i: number) => ops.set(d, b.sub[i] !== undefined ? { x: b.sub[i]! } : { x: L(i), locals: [i] });
  const store = (i: number, from: number) => {
    const v = ops.get(from), known = nonNull(b, v.x);
    ops.truncate(from);
    ops.beforeStore(i);
    const name = L(i);
    if (v.x !== name) emit(`${name}=${v.x};`);
    ops.nn.delete(name);
    if (known) ops.nn.add(name);
  };
  const increment = (i: number, by: number) => {
    ops.beforeStore(i);
    emit(`${L(i)}=(${L(i)}+${by})|0;`);
  };
  // the int division or remainder, or with long the long one, after its check
  const divide = (long: boolean, f: (a: string, b: string) => string) => {
    const at = d - (long ? 2 : 1), y = ops.atom(at).x;
    if (!/^[1-9]/.test(y)) emit(`if(${y}===${long ? "0n" : "0"})rt.div0(${pc});`);
    binary(at - (long ? 2 : 1), at, f);
  };
  const jump = (target: number) => {
    if (region) return `break R${region.id}_${target};`;
    const { plan } = g;
    // loops spend the thread's slice wherever they are on the stack, so a loop
    // calling others' loops still yields
    // a branch target is an entry already, and the frame resumes right there
    const counter = plan.counted.get(pc);
    const spend = counter === undefined ? "--t.slice<=0" : `(${L(counter)}&${COUNT_STEP - 1})===0&&(t.slice-=${COUNT_STEP})<=0`;
    if (target <= pc) return `{if(${spend}){x=${exitCode(target, b.a.depth.get(target)!, EXIT_SUSPEND)};break X;}${g.leave(target)}${plan.byHeader.has(target) ? `continue L${target};` : `pc=${target};continue D;`}}`;
    const leave = g.leave(target);
    return plan.owner(target) ? (leave ? `{${leave}break B${target};}` : `break B${target};`) : `{${leave}pc=${target};continue D;}`;
  };
  // jumps if cond holds, taking the top pops slots; the rest go on in variables
  const branch = (pops: number, cond: () => string, target = pc + s16(c, pc + 1)) => {
    ops.flush(d - pops);
    emit(`if(${cond()})${jump(target)}`);
  };
  // leaves the elements of the array in slot at in a, the index above it checked
  const elements = (at: number) => {
    const i = ops.atom(at + 1).x, array = ops.x(at);
    if (nonNull(b, array)) emit(`a=${array}.a;`);
    else if (ATOM.test(array)) emit(`${npCheck(g, b, array, pc)}a=${array}.a;`);
    else emit(`a=${array};if(a===null)rt.npe(${pc});a=a.a;`);
    emit(`if(${i}>>>0>=a.length)rt.aioobe(${i},a.length,${pc});`);
    return i;
  };
  const idx2 = u16(c, pc + 1);
  switch (op) {
    case 0x00: break;
    case 0x01: push("null"); break;
    case 0x02: push("(-1)"); break;
    case 0x03: case 0x04: case 0x05: case 0x06: case 0x07: case 0x08: push(`${op - 3}`); break;
    case 0x09: case 0x0a: push(`${op - 9}n`); break;
    case 0x0b: case 0x0c: case 0x0d: push(`${op - 0x0b}`); break;
    case 0x0e: case 0x0f: push(`${op - 0x0e}`); break;
    case 0x10: push(literal(`${(c[pc + 1] << 24) >> 24}`)); break;
    case 0x11: push(literal(`${s16(c, pc + 1)}`)); break;
    case 0x12: case 0x13: case 0x14: {
      const i = op === 0x12 ? c[pc + 1] : idx2;
      const tag = cpTag(cp, i), value = cpValue(cp, i);
      if (tag === Tag.Integer || tag === Tag.Float || tag === Tag.Double) push(literal(numLit(value as number)));
      else if (tag === Tag.Long) push(literal(`${value}n`));
      else {
        const v = cls.ldc[i];
        if (v === undefined) { emit(slow(pc, d)); break; }
        const k = K(v);
        push(k);
        // a dynamic constant can be null
        if (v !== null) checked(g, b, k);
      }
      break;
    }
    case 0x15: case 0x16: case 0x17: case 0x18: case 0x19: load(c[pc + 1]); break;
    case 0x1a: case 0x1b: case 0x1c: case 0x1d: load(op - 0x1a); break;
    case 0x1e: case 0x1f: case 0x20: case 0x21: load(op - 0x1e); break;
    case 0x22: case 0x23: case 0x24: case 0x25: load(op - 0x22); break;
    case 0x26: case 0x27: case 0x28: case 0x29: load(op - 0x26); break;
    case 0x2a: case 0x2b: case 0x2c: case 0x2d: load(op - 0x2a); break;
    case 0x2e: case 0x2f: case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: {
      const i = elements(d - 2);
      assign(d - 2, `a[${i}]`);
      break;
    }
    case 0x36: case 0x38: case 0x3a: store(c[pc + 1], d - 1); break;
    case 0x37: case 0x39: store(c[pc + 1], d - 2); break;
    case 0x3b: case 0x3c: case 0x3d: case 0x3e: store(op - 0x3b, d - 1); break;
    case 0x3f: case 0x40: case 0x41: case 0x42: store(op - 0x3f, d - 2); break;
    case 0x43: case 0x44: case 0x45: case 0x46: store(op - 0x43, d - 1); break;
    case 0x47: case 0x48: case 0x49: case 0x4a: store(op - 0x47, d - 2); break;
    case 0x4b: case 0x4c: case 0x4d: case 0x4e: store(op - 0x4b, d - 1); break;
    case 0x4f: case 0x50: case 0x51: case 0x52: case 0x55: case 0x56: {
      const at = d - (op === 0x50 || op === 0x52 ? 4 : 3);
      const v = ops.x(at + 2);
      ops.truncate(at + 2);
      ops.beforeHeapWrite();
      const i = elements(at);
      emit(`a[${i}]=${v};`);
      break;
    }
    case 0x54: {
      const array = atom(2), v = atom(0);
      ops.truncate(d - 1);
      ops.beforeHeapWrite();
      const i = elements(d - 3);
      emit(`a[${i}]=${array}.cls===${K(vm.primArrayClass("Z"))}?${v}&1:${v};`);
      break;
    }
    case 0x53: {
      // [array class, value class] of the store checked last here
      const cell = K([null, null]);
      const array = atom(2), v = atom(0);
      ops.truncate(d - 1);
      ops.beforeHeapWrite();
      const i = elements(d - 3);
      emit(`if(${v}!==null&&(${v}.cls!==${cell}[1]||${array}.cls!==${cell}[0]))rt.storable(${array},${v},${cell},${pc});a[${i}]=${v};`);
      break;
    }
    case 0x57: case 0x58: break;
    case 0x59: {
      const v = ops.get(d - 1);
      if (ATOM.test(v.x)) ops.set(d, v);
      else {
        ops.materialize(d - 1);
        ops.set(d, ops.get(d - 1));
      }
      break;
    }
    case 0x5a: case 0x5b: case 0x5c: case 0x5d: case 0x5e: case 0x5f:
      ops.flush(d);
      if (op === 0x5a) emit(`${S(d)}=${S(d - 1)};${S(d - 1)}=${S(d - 2)};${S(d - 2)}=${S(d)};`);
      else if (op === 0x5b) emit(`${S(d)}=${S(d - 1)};${S(d - 1)}=${S(d - 2)};${S(d - 2)}=${S(d - 3)};${S(d - 3)}=${S(d)};`);
      else if (op === 0x5c) emit(`${S(d)}=${S(d - 2)};${S(d + 1)}=${S(d - 1)};`);
      else if (op === 0x5d) emit(`${S(d + 1)}=${S(d - 1)};${S(d)}=${S(d - 2)};${S(d - 1)}=${S(d - 3)};${S(d - 2)}=${S(d + 1)};${S(d - 3)}=${S(d)};`);
      else if (op === 0x5e) emit(`${S(d + 1)}=${S(d - 1)};${S(d)}=${S(d - 2)};${S(d - 1)}=${S(d - 3)};${S(d - 2)}=${S(d - 4)};${S(d - 3)}=${S(d + 1)};${S(d - 4)}=${S(d)};`);
      else emit(`v=${S(d - 1)};${S(d - 1)}=${S(d - 2)};${S(d - 2)}=v;`);
      ops.nn.clear();
      break;
    case 0x60: case 0x62: case 0x64: case 0x66: case 0x68: case 0x6a: case 0x6e: binary(d - 2, d - 1, BINARY[op]); break;
    case 0x61: case 0x63: case 0x65: case 0x67: case 0x69: case 0x6b: case 0x6f: binary(d - 4, d - 2, BINARY[op]); break;
    case 0x6c: divide(false, (x, y) => `((${x}/${y})|0)`); break;
    case 0x6d: divide(true, (x, y) => `BigInt.asIntN(64,${x}/${y})`); break;
    case 0x70: divide(false, (x, y) => `((${x}%${y})|0)`); break;
    // V8 keeps a long in a register between operations when each result is known to fit
    case 0x71: divide(true, (x, y) => (g.loop ? `BigInt.asIntN(64,${x}%${y})` : `(${x}%${y})`)); break;
    case 0x72: binary(d - 2, d - 1, (x, y) => `Math.fround(${x}%${y})`); break;
    case 0x73: binary(d - 4, d - 2, (x, y) => `(${x}%${y})`); break;
    case 0x74: case 0x76: unary(d - 1, UNARY[op]); break;
    case 0x75: case 0x77: unary(d - 2, UNARY[op]); break;
    case 0x78: case 0x7a: case 0x7c: case 0x7e: case 0x80: case 0x82: binary(d - 2, d - 1, BINARY[op]); break;
    case 0x79: case 0x7b: case 0x7d: {
      binary(d - 3, d - 1, BINARY[op]);
      break;
    }
    case 0x7f: case 0x81: case 0x83:
      binary(d - 4, d - 2, (x, y) => (g.loop ? `BigInt.asIntN(64,${BINARY[op](x, y)})` : BINARY[op](x, y)));
      break;
    case 0x84: increment(c[pc + 1], (c[pc + 2] << 24) >> 24); break;
    case 0x85: {
      const then = g.loop === null || b.a.targets.has(next) ? 0 : c[next];
      // in a loop V8 optimizes BigInt(int) well, and a long read back from the
      // shared cell is one more boxed value for the loop to carry
      if (then === 0x94) {
        // an int compares with a long as a double does: rounding keeps the order, and an int is exact
        const x = ops.get(d - 3), y = ops.get(d - 1), wide = l2d(x.x);
        ops.truncate(d - 3);
        ops.set(d - 3, { ...derived(`rt.lcmp(${wide},${y.x})`, x, y), cmp: [wide, y.x, 0] });
        b.skip = next + 1;
      } else if (g.loop !== null) unary(d - 1, (x) => `BigInt(${x})`);
      else unary(d - 1, i2l);
      break;
    }
    case 0x86: case 0x8b: case 0x8c: case 0x91: case 0x92: case 0x93: unary(d - 1, UNARY[op]); break;
    case 0x87: case 0x8d: break;
    case 0x88: case 0x89: case 0x8a: case 0x8e: case 0x8f: case 0x90: unary(d - 2, UNARY[op]); break;
    case 0x94: {
      const x = ops.get(d - 4), y = ops.get(d - 2);
      ops.truncate(d - 4);
      ops.set(d - 4, { ...derived(`rt.lcmp(${x.x},${y.x})`, x, y), cmp: [x.x, y.x, 0] });
      break;
    }
    case 0x95: case 0x96: case 0x97: case 0x98: {
      const wide = op >= 0x97 ? 2 : 1, nan = op & 1 ? -1 : 1;
      const x = ops.get(d - 2 * wide), y = ops.get(d - wide);
      ops.truncate(d - 2 * wide);
      ops.set(d - 2 * wide, { ...derived(`rt.fcmp(${x.x},${y.x},${nan})`, x, y), cmp: [x.x, y.x, nan] });
      break;
    }
    case 0x99: case 0x9a: case 0x9b: case 0x9c: case 0x9d: case 0x9e: {
      const rel = ["===", "!==", "<", ">=", ">", "<="][op - 0x99];
      branch(1, () => compare(ops.get(d - 1), rel));
      break;
    }
    case 0x9f: case 0xa0: case 0xa1: case 0xa2: case 0xa3: case 0xa4: {
      const rel = ["===", "!==", "<", ">=", ">", "<="][op - 0x9f];
      branch(2, () => `${val(1)}${rel}${val(0)}`);
      break;
    }
    case 0xa5: branch(2, () => `${val(1)}===${val(0)}`); break;
    case 0xa6: branch(2, () => `${val(1)}!==${val(0)}`); break;
    case 0xa7: ops.flush(d); emit(jump(pc + s16(c, pc + 1))); break;
    case 0xc8: ops.flush(d); emit(jump(pc + s32(c, pc + 1))); break;
    case 0xc6: {
      const x = val();
      branch(1, () => `${x}===null`);
      checked(g, b, x);
      break;
    }
    case 0xc7: branch(1, () => `${val()}!==null`); break;
    case 0xaa: case 0xab: {
      const p = (pc + 4) & ~3;
      ops.flush(d - 1);
      emit(`switch(${val()}){`);
      if (op === 0xaa) {
        const lo = s32(c, p + 4), hi = s32(c, p + 8);
        for (let k = lo; k <= hi; k++) emit(`case ${k}:${jump(pc + s32(c, p + 12 + (k - lo) * 4))}`);
      } else {
        for (let i = 0, n = s32(c, p + 4); i < n; i++) emit(`case ${s32(c, p + 8 + i * 8)}:${jump(pc + s32(c, p + 12 + i * 8))}`);
      }
      emit(`default:${jump(pc + s32(c, p))}}`);
      break;
    }
    case 0xac: case 0xad: case 0xae: case 0xaf: case 0xb0: case 0xb1: {
      const v = op === 0xb1 ? "undefined" : op === 0xad || op === 0xaf ? val(1) : val();
      if (region) {
        emit(`${region.result !== null && op !== 0xb1 ? `${region.result}=${v};` : ""}break R${region.id};`);
        break;
      }
      // read before the monitor goes, and written out once
      const named = op === 0xb1 || ATOM.test(v), res = named ? v : "v";
      emit((named ? "" : `v=${v};`) + (m.isSynchronized
        ? `if(f===null){LK[d]=null;t.vm.monitorExit(t,lk);return ${res};}return rt.done(t,f,d,${res});`
        : `return f===null?${res}:rt.done(t,f,d,${res});`));
      break;
    }
    case 0xb2: case 0xb3: {
      const fld = cls.rcp[idx2] as JField | undefined;
      if (!fld || fld.cls.state !== INITIALIZED) { emit(slow(pc, d)); break; }
      const st = `${K(fld.cls)}.statics[${fld.slot}]`;
      if (op === 0xb2) ops.set(d, { x: st, mem: true });
      else {
        const at = d - (fld.wide ? 2 : 1), v = ops.x(at);
        ops.truncate(at);
        ops.beforeHeapWrite();
        emit(`${st}=${v};`);
      }
      break;
    }
    case 0xb4: {
      const fld = cls.rcp[idx2] as JField | undefined;
      if (!fld) { emit(slow(pc, d)); break; }
      if (!nonNull(b, val())) emit(npCheck(g, b, atom(), pc));
      const o = ops.get(d - 1);
      ops.set(d - 1, { ...derived(`${o.x}.${fld.key}`, o), mem: true });
      break;
    }
    case 0xb5: {
      const fld = cls.rcp[idx2] as JField | undefined;
      if (!fld) { emit(slow(pc, d)); break; }
      const at = d - (fld.wide ? 3 : 2);
      const o = nonNull(b, ops.x(at)) ? ops.x(at) : ops.atom(at).x;
      const v = ops.x(at + 1);
      ops.truncate(at);
      ops.beforeHeapWrite();
      emit(`${npCheck(g, b, o, pc)}${o}.${fld.key}=${v};`);
      break;
    }
    case 0xb6: case 0xb7: case 0xb8: case 0xb9: {
      const target = cls.rcp[idx2] as JMethod | undefined;
      const known = !!target && op !== 0xb8 && nonNull(b, ops.x(d - target.argSlots));
      if (region) {
        emit(regionInvoke(g, b, op, pc, d, target, known));
        // the result is in the variable of its slot
        if (target) ops.write(d - target.argSlots);
        break;
      }
      if (!target || (op === 0xb8 && target.cls.state !== INITIALIZED)) { emit(slow(pc, d)); break; }
      if (target.polymorphic) {
        ops.flush(d);
        ops.write(d - target.argSlots);
        emit(genPolymorphic(g, pc, next, d, target));
      } else {
        ops.beforeCall(d - target.argSlots, d);
        emit(genInvoke(g, op, pc, next, d, target, cls, d, true, known));
      }
      // the result is in the variable of its slot
      ops.write(d - target.argSlots);
      break;
    }
    case 0xba: {
      const site = m.cache?.[pc];
      if (!site || site instanceof PendingThrow || region) { emit(slow(pc, d)); break; }
      let dd = d;
      ops.flush(d);
      if (site.appendix !== undefined) { assign(dd, K(site.appendix)); dd++; }
      emit(genInvoke(g, 0xb8, pc, next, dd, site.m, cls, d));
      ops.write(dd - site.m.argSlots);
      break;
    }
    case 0xbb: {
      const fused = fuseConcat(g, b, pc);
      if (fused) {
        ops.flush(d);
        assign(d, `rt.concat(t,${pc},[${fused.pieces}])`);
        checked(g, b, S(d));
        b.skip = fused.end;
        break;
      }
      const k = cls.rcp[idx2] as JClass | undefined;
      if (!k || k.state !== INITIALIZED || k.access & 0x0600 || k.finalizable) { emit(slow(pc, d)); break; }
      assign(d, `new ${K(k)}.ctor(${K(k)})`);
      checked(g, b, S(d));
      break;
    }
    case 0xbc: case 0xbd: {
      let array: string;
      if (op === 0xbc) {
        const elem = "?ZCFDBSIJ"[c[pc + 1] - 3];
        array = `${K(vm.primArrayClass(elem))},"${elem}"`;
      } else {
        const k = cls.rcp[idx2] as JClass | undefined;
        if (!k) { emit(slow(pc, d)); break; }
        array = `${K(vm.arrayOf(k))},"L"`;
      }
      assign(d - 1, `rt.newarray(${array},${val()},${pc})`);
      checked(g, b, S(d - 1));
      break;
    }
    case 0xbe: {
      if (!nonNull(b, val())) emit(npCheck(g, b, atom(), pc));
      unary(d - 1, (x) => `${x}.a.length`);
      break;
    }
    case 0xbf: {
      if (region) throw NO_INLINE;
      const x = atom();
      emit(`${npCheck(g, b, x, pc)}t.thrown=${x};break U;`);
      break;
    }
    case 0xc0: case 0xc1: {
      const k = cls.rcp[idx2] as JClass | undefined;
      // unresolved: the interpreter resolves it only for a non-null value
      if (!k) {
        // first, as it may move the value slow writes out
        const x = atom(), leave = slow(pc, d);
        if (op === 0xc1) ops.write(d - 1);
        emit(`if(${x}===null){${op === 0xc1 ? `${S(d - 1)}=0;` : ""}}else{${leave}}`);
        break;
      }
      const kc = K(k), x = atom();
      const instance = (is: string) => {
        is = `${x}!==null&&(${is})`;
        ops.set(d - 1, { ...derived(`(${is}?1:0)`, ops.get(d - 1)), bool: is });
      };
      // a class is found in the superclass chain of its subclasses
      if (!k.isInterface && !k.component) {
        const at = k.display.length - 1;
        if (op === 0xc0) emit(`if(${x}!==null&&(v=${x}.cls)!==${kc}&&v.display[${at}]!==${kc})rt.cast(t,v,${kc},null,${pc});`);
        else instance(`(v=${x}.cls)===${kc}||v.display[${at}]===${kc}`);
        break;
      }
      // the subclass that passed last here, and for instanceof the class that did not
      const cell = K([null, null]);
      if (op === 0xc0) emit(`if(${x}!==null&&(v=${x}.cls)!==${kc}&&v!==${cell}[0])rt.cast(t,v,${kc},${cell},${pc});`);
      else instance(`(v=${x}.cls)===${kc}||v===${cell}[0]||v!==${cell}[1]&&rt.instance(v,${kc},${cell})`);
      break;
    }
    case 0xc2: {
      if (region) throw NO_INLINE;
      // the frame resumes here or after with every slot in its variable
      ops.flush(d);
      const x = S(d - 1);
      // an idle or own monitor is taken inline, so the object's shape is seen by this site alone
      emit(`${npCheck(g, b, x, pc)}{const mo=${x}.s;if(mo!==null&&typeof mo==="object"&&mo.owner===null&&t.mounted===null&&!t.blockedOnMonitor){mo.owner=t;mo.count=1}else if(mo!==null&&typeof mo==="object"&&mo.owner===t)mo.count++;else if(!rt.contend(t,d,${g.site(pc)},${x}))${g.exit(pc, d, EXIT_SUSPEND)}}`);
      ops.beforeHeapWrite();
      break;
    }
    case 0xc3: {
      if (region) throw NO_INLINE;
      const x = atom();
      ops.beforeHeapWrite();
      emit(`${npCheck(g, b, x, pc)}{const mo=${x}.s;if(mo!==null&&typeof mo==="object"&&mo.owner===t){if(mo.count>1)mo.count--;else if(mo.entry===null&&t.mounted===null){mo.owner=null;mo.count=0}else vm.monitorExit(t,${x})}else vm.monitorExit(t,${x})}`);
      break;
    }
    case 0xc4: {
      const wop = c[pc + 1], i = u16(c, pc + 2);
      if (wop === 0x84) increment(i, s16(c, pc + 4));
      else if (wop >= 0x15 && wop <= 0x19) load(i);
      else store(i, d - (wop === 0x37 || wop === 0x39 ? 2 : 1));
      break;
    }
    case 0xc5: emit(slow(pc, d)); break;
    default: throw new Unsupported(`opcode ${op}`);
  }
}

// A javac -XDstringConcat=inline chain at pc, which HotSpot's
// OptimizeStringConcat collapses:
//   new StringBuilder; dup; <init>()V; (aload|ldc String; append(String))+; toString()
// Returns the JS for each pushed value and the pc after the chain, or null
// when the chain differs or control can enter or be caught inside it.
function fuseConcat(g: Gen, b: Body, pc: number): { pieces: string[]; end: number } | null {
  const { m } = b;
  const cls = m.cls;
  const c = m.code!.code;
  const sbMethod = (p: number, op: number, name: string, desc: string) => {
    const t = cls.rcp[u16(c, p + 1)] as JMethod | undefined;
    return c[p] === op && !!t && t.cls.name === STRING_BUILDER && t.cls.loader === null && t.name === name && t.desc === desc;
  };
  const k = cls.rcp[u16(c, pc + 1)] as JClass | undefined;
  if (!k || k.name !== STRING_BUILDER || k.loader !== null || k.state !== INITIALIZED) return null;
  let p = pc + 3;
  if (c[p] !== 0x59 || !sbMethod(p + 1, 0xb7, "<init>", "()V")) return null;
  p += 4;
  const pieces: (() => string)[] = [];
  for (;;) {
    const op = c[p];
    if (op >= 0x2a && op <= 0x2d) { const i = op - 0x2a; pieces.push(() => b.L(i)); p += 1; }
    else if (op === 0x19) { const i = c[p + 1]; pieces.push(() => b.L(i)); p += 2; }
    else if (op === 0x12 || op === 0x13) {
      const i = op === 0x12 ? c[p + 1] : u16(c, p + 1);
      const v = cls.ldc[i];
      if (cpTag(cls.cf!.cp, i) !== Tag.String || v === undefined) return null;
      pieces.push(() => g.K(v));
      p += op === 0x12 ? 2 : 3;
    } else return null;
    if (!sbMethod(p, 0xb6, "append", "(Ljava/lang/String;)Ljava/lang/StringBuilder;")) return null;
    p += 3;
    if (sbMethod(p, 0xb6, "toString", "()Ljava/lang/String;")) break;
  }
  const last = p;
  for (const q of b.a.pcs) if (q > pc && q <= last && b.a.targets.has(q)) return null;
  for (const h of m.code!.handlers) {
    if ((h.start > pc && h.start <= last) || (h.end > pc && h.end <= last)) return null;
  }
  return { pieces: pieces.map((f) => f()), end: last + 3 };
}

// An invoke inside a region: the target must be fixed and inlinable itself, or a
// virtual call to the receiver class seen last here, which deoptimizes on any other.
// A call that cannot be inlined and has never run deoptimizes, as HotSpot's
// uncommon trap does, so a slow path such as AQS.acquire leaves the fast path
// inlined. A callee whose calls keep deoptimizing stops being inlined after MAX_DEOPTS.
function regionInvoke(g: Gen, b: Body, op: number, pc: number, d: number, target: JMethod | undefined, known: boolean): string {
  try {
    return regionInline(g, b, op, pc, d, target, known);
  } catch (e) {
    if (!(e instanceof NoInline) || !neverRan(b.m, pc)) throw e;
    return `${b.ops.spill(d)}dpc=${pc};dsp=${d};throw rt.DEOPT;`;
  }
}

// The interpreter fills m.cache at a call site the first time it runs it: an
// inline cache, or a mark where there is none.
function neverRan(m: JMethod, pc: number): boolean {
  return m.cache?.[pc] === undefined;
}

function regionInline(g: Gen, b: Body, op: number, pc: number, d: number, target: JMethod | undefined, known: boolean): string {
  if (!target || target.polymorphic || (op === 0xb8 && target.cls.state !== INITIALIZED)) throw NO_INLINE;
  // as in genInvoke
  if (op === 0xb8) g.K(target.cls);
  let callee = op === 0xb7 ? g.t.vm.specialTarget(b.m.cls, target) : target;
  let guard: JClass | null = null;
  if (op === 0xb9 || !isFixed(op, callee)) {
    const site = b.m.cache?.[pc];
    if (!site?.m?.code || site.m.isAbstract || site.m.polymorphic) throw NO_INLINE;
    callee = site.m;
    guard = site.c;
  }
  const n = target.argSlots;
  const base = d - n;
  b.ops.beforeCall(base, d);
  const args = Array.from({ length: n }, (_, i) => b.ops.x(base + i));
  const result = target.ret === "V" ? null : b.S(base);
  const deopt = `{${b.ops.spill(d)}dpc=${pc};dsp=${d};throw rt.DEOPT;}`;
  const scoped = guard === null ? scopedAccess(callee, args) : null;
  if (scoped !== null) return `if(!(${scoped.ok}))${deopt}${scoped.access(result)}`;
  const trivial = trivialBody(callee);
  if (!trivial && (!callee.code || callee.isAbstract)) throw NO_INLINE;
  const check = guard === null ? "" : `if(${known ? "" : `${args[0]}!==null&&`}${args[0]}.cls!==${g.K(guard)})${deopt}`;
  const needNull = !callee.isStatic && !known;
  if (trivial) return check + genInline(trivial, result ?? "v", args, pc, needNull);
  return check + (needNull ? `if(${args[0]}===null)rt.npe(${pc});` : "") + genRegion(g, b, callee, args, result, pc, base);
}

// The callee of an invoke does not depend on the receiver's class.
function isFixed(op: number, callee: JMethod): boolean {
  return op !== 0xb6 || callee.isPrivate || (callee.access & ACC_FINAL) !== 0 || (callee.cls.access & ACC_FINAL) !== 0;
}

// Opcodes that may leave compiled code mid-method.
const MAY_LEAVE = new Set([0x12, 0x13, 0x14, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xbb, 0xbd, 0xc0, 0xc1, 0xc2, 0xc5]);

function numLit(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (!Number.isFinite(v)) return v > 0 ? "Infinity" : "-Infinity";
  if (Object.is(v, -0)) return "-0";
  return String(v);
}

// Bodies that can be inlined at a call site: they neither call nor throw.
type Trivial =
  | { kind: "empty" } | { kind: "get"; key: string } | { kind: "set"; key: string } | { kind: "const"; value: string }
  | { kind: "expr"; build: (args: string[], pc: number) => string };

// Pure arithmetic on parameters, as one JS expression, or null. Only
// operations that cannot throw, so the missing frame is never observable.
const BINARY: Record<number, (a: string, b: string) => string> = {
  0x60: (a, b) => `((${a}+${b})|0)`, 0x61: (a, b) => `BigInt.asIntN(64,${a}+${b})`, 0x62: (a, b) => `Math.fround(${a}+${b})`, 0x63: (a, b) => `(${a}+${b})`,
  0x64: (a, b) => `((${a}-${b})|0)`, 0x65: (a, b) => `BigInt.asIntN(64,${a}-${b})`, 0x66: (a, b) => `Math.fround(${a}-${b})`, 0x67: (a, b) => `(${a}-${b})`,
  0x68: (a, b) => `Math.imul(${a},${b})`, 0x69: (a, b) => `BigInt.asIntN(64,${a}*${b})`, 0x6a: (a, b) => `Math.fround(${a}*${b})`, 0x6b: (a, b) => `(${a}*${b})`,
  0x6e: (a, b) => `Math.fround(${a}/${b})`, 0x6f: (a, b) => `(${a}/${b})`,
  0x78: (a, b) => `(${a}<<${b})`, 0x79: (a, b) => `BigInt.asIntN(64,${a}<<${shift(b)})`,
  0x7a: (a, b) => `(${a}>>${b})`, 0x7b: (a, b) => `BigInt.asIntN(64,BigInt.asIntN(64,${a})>>${shift(b)})`,
  0x7c: (a, b) => `((${a}>>>${b})|0)`, 0x7d: (a, b) => `BigInt.asIntN(64,BigInt.asUintN(64,${a})>>${shift(b)})`,
  0x7e: (a, b) => `(${a}&${b})`, 0x7f: (a, b) => `(${a}&${b})`, 0x80: (a, b) => `(${a}|${b})`, 0x81: (a, b) => `(${a}|${b})`,
  0x82: (a, b) => `(${a}^${b})`, 0x83: (a, b) => `(${a}^${b})`,
};
const UNARY: Record<number, (a: string) => string> = {
  0x74: (a) => `((-${a})|0)`, 0x75: (a) => `BigInt.asIntN(64,-${a})`, 0x76: (a) => `(-${a})`, 0x77: (a) => `(-${a})`,
  0x85: i2l, 0x86: (a) => `Math.fround(${a})`, 0x87: (a) => a, 0x88: l2i,
  0x89: (a) => `rt.longToFloat(${a})`, 0x8a: l2d, 0x8b: (a) => `rt.f2i(${a})`, 0x8c: (a) => `rt.f2l(${a})`,
  0x8d: (a) => a, 0x8e: (a) => `rt.f2i(${a})`, 0x8f: (a) => `rt.f2l(${a})`, 0x90: (a) => `Math.fround(${a})`,
  0x91: (a) => `((${a}<<24)>>24)`, 0x92: (a) => `(${a}&65535)`, 0x93: (a) => `((${a}<<16)>>16)`,
};

// V8 compiles a BigInt shift to a 64-bit machine shift only when the amount
// is a literal, so an amount known at compile time becomes one.
function shift(e: string): string {
  if (/^[-\d()|&+ ]+$/.test(e)) return `${(new Function(`return ${e}`)() as number) & 63}n`;
  return `BigInt(${e}&63)`;
}

// Locals that some instruction of m stores to.
const stores = new WeakMap<JMethod, Set<number>>();
function storedLocals(m: JMethod): Set<number> {
  let set = stores.get(m);
  if (set === undefined) {
    set = new Set();
    const c = m.code!.code;
    for (const pc of analyze(m).pcs) {
      const op = c[pc];
      if (op >= 0x36 && op <= 0x3a) set.add(c[pc + 1]).add(c[pc + 1] + 1);
      else if (op >= 0x3b && op <= 0x4e) set.add((op - 0x3b) % 4).add((op - 0x3b) % 4 + 1);
      else if (op === 0x84) set.add(c[pc + 1]);
      else if (op === 0xc4) set.add(u16(c, pc + 2)).add(u16(c, pc + 2) + 1);
    }
    stores.set(m, set);
  }
  return set;
}

function leafExpr(m: JMethod): ((args: string[]) => string) | null {
  const code = m.code!;
  const c = code.code;
  if (c.length > 32 || code.handlers.length > 0) return null;
  // the expression is built from tokens: ["arg", slot] refers to a parameter
  type Tok = string | ["arg", number] | ["field", number, string];
  const stack: Tok[][] = [];
  const lit = (s: string): Tok[] => [literal(s)];
  const load = (i: number): Tok[] | null => (i < m.argSlots ? [["arg", i]] : null);
  for (let pc = 0; pc < c.length;) {
    const op = c[pc];
    let len = 1;
    let push: Tok[] | null = null;
    if (op === 0x01) push = lit("null");
    else if (op >= 0x02 && op <= 0x08) push = lit(String(op - 3));
    else if (op === 0x09 || op === 0x0a) push = lit(`${op - 9}n`);
    else if (op >= 0x0b && op <= 0x0f) push = lit(String(op >= 0x0e ? op - 0x0e : op - 0x0b));
    else if (op === 0x10) { push = lit(String((c[pc + 1] << 24) >> 24)); len = 2; }
    else if (op === 0x11) { push = lit(String((((c[pc + 1] << 8) | c[pc + 2]) << 16) >> 16)); len = 3; }
    else if (op >= 0x15 && op <= 0x19) { push = load(c[pc + 1]); len = 2; if (!push) return null; }
    else if (op >= 0x1a && op <= 0x2d) { push = load((op - 0x1a) % 4); if (!push) return null; }
    else if (BINARY[op]) {
      const b = stack.pop(), a = stack.pop();
      if (!a || !b) return null;
      const f = BINARY[op];
      push = [{ op: f, a, b } as any];
    } else if (UNARY[op]) {
      const a = stack.pop();
      if (!a) return null;
      push = [{ op1: UNARY[op], a } as any];
    } else if (op === 0xb4 && !m.isStatic) {
      const a = stack.pop();
      const fld = m.cls.rcp[(c[pc + 1] << 8) | c[pc + 2]] as JField | undefined;
      if (!a || !fld || a.length !== 1 || !Array.isArray(a[0]) || a[0][0] !== "arg" || a[0][1] !== 0) return null;
      push = [["field", 0, fld.key]];
      len = 3;
    } else if (op >= 0xac && op <= 0xb0) {
      if (pc + 1 !== c.length || stack.length !== 1) return null;
      const result = stack[0];
      return (args) => render(result, args);
    } else return null;
    stack.push(push!);
    pc += len;
  }
  return null;

  function render(toks: Tok[], args: string[]): string {
    return toks.map((x: any) => {
      if (typeof x === "string") return x;
      if (Array.isArray(x)) return x[0] === "arg" ? args[x[1]] : `${args[x[1]]}.${x[2]}`;
      if (x.op) return x.op(render(x.a, args), render(x.b, args));
      return x.op1(render(x.a, args));
    }).join("");
  }
}

// Natives HotSpot intrinsifies that cannot throw or call back, as JS
// expressions over their argument values (the receiver first).
const PURE: Record<string, (args: string[], pc: number) => string> = {
  "java/lang/Math.abs(D)D": (a) => `Math.abs(${a[0]})`,
  "java/lang/Math.abs(F)F": (a) => `Math.abs(${a[0]})`,
  "java/lang/Math.fma(DDD)D": (a) => `rt.fma(${a})`,
  "java/lang/Math.fma(FFF)F": (a) => `rt.fmaFloat(${a})`,
  "java/lang/Double.doubleToRawLongBits(D)J": (a) => `rt.dbits(${a[0]})`,
  "java/lang/Double.longBitsToDouble(J)D": (a) => `rt.bitsd(${a[0]})`,
  "java/lang/Float.floatToRawIntBits(F)I": (a) => `rt.fbits(${a[0]})`,
  "java/lang/Float.intBitsToFloat(I)F": (a) => `rt.bitsf(${a[0]})`,
  "java/lang/Math.multiplyHigh(JJ)J": (a) => `((${a[0]}*${a[1]})>>64n)`,
  "java/lang/Math.unsignedMultiplyHigh(JJ)J": (a) => `BigInt.asIntN(64,(BigInt.asUintN(64,${a[0]})*BigInt.asUintN(64,${a[1]}))>>64n)`,
};
for (const c of ["Math", "StrictMath"]) {
  for (const f of ["sqrt", "floor", "ceil"]) PURE[`java/lang/${c}.${f}(D)D`] = (a) => `Math.${f}(${a[0]})`;
  PURE[`java/lang/${c}.rint(D)D`] = (a) => `rt.rint(${a[0]})`;
}
PURE["java/lang/FdLibm.__HI(D)I"] = (a) => `rt.hi(${a[0]})`;
PURE["java/lang/FdLibm.__LO(D)I"] = (a) => `rt.lo(${a[0]})`;
PURE["java/lang/FdLibm.__HI(DI)D"] = (a) => `rt.withHi(${a[0]},${a[1]})`;
PURE["java/lang/FdLibm.__LO(DI)D"] = (a) => `rt.withLo(${a[0]},${a[1]})`;
PURE["java/lang/FdLibm.__HI_LO(II)D"] = (a) => `rt.hilo(${a[0]},${a[1]})`;
// Unsafe's field, array and memory accessors
{
  const U = "jdk/internal/misc/Unsafe.";
  const kinds = [["Int", "I"], ["Reference", "L"], ["Boolean", "Z"], ["Byte", "B"], ["Short", "S"], ["Char", "C"],
    ["Long", "J"], ["Float", "F"], ["Double", "D"]];
  for (const [name, k] of kinds) {
    const desc = k === "L" ? "Ljava/lang/Object;" : k;
    for (const suffix of ["", "Volatile", "Acquire", "Opaque"]) {
      PURE[`${U}get${name}${suffix}(Ljava/lang/Object;J)${desc}`] = (a) => `rt.uget(t,${a[1]},${a[2]},"${k}")`;
    }
    for (const suffix of ["", "Volatile", "Release", "Opaque"]) {
      PURE[`${U}put${name}${suffix}(Ljava/lang/Object;J${desc})V`] = (a) => `rt.uput(t,${a[1]},${a[2]},"${k}",${a[3]})`;
    }
  }
  for (const [name, k, desc] of [["Int", "I", "I"], ["Long", "J", "J"], ["Reference", "L", "Ljava/lang/Object;"]]) {
    const cas = (a: string[]) => `(rt.ucas(t,${a[1]},${a[2]},"${k}",${a[3]},${a[4]})===${a[3]}?1:0)`;
    PURE[`${U}compareAndSet${name}(Ljava/lang/Object;J${desc}${desc})Z`] = cas;
    for (const suffix of ["Plain", "Acquire", "Release", ""]) PURE[`${U}weakCompareAndSet${name}${suffix}(Ljava/lang/Object;J${desc}${desc})Z`] = cas;
    for (const suffix of ["", "Acquire", "Release"]) {
      PURE[`${U}compareAndExchange${name}${suffix}(Ljava/lang/Object;J${desc}${desc})${desc}`] = (a) => `rt.ucas(t,${a[1]},${a[2]},"${k}",${a[3]},${a[4]})`;
      PURE[`${U}getAndSet${name}${suffix}(Ljava/lang/Object;J${desc})${desc}`] = (a) => `rt.uswap(t,${a[1]},${a[2]},"${k}",${a[3]})`;
      if (k !== "L") PURE[`${U}getAndAdd${name}${suffix}(Ljava/lang/Object;J${desc})${desc}`] = (a) => `rt.uadd(t,${a[1]},${a[2]},"${k}",${a[3]})`;
    }
  }
}
PURE["java/lang/Object.getClass()Ljava/lang/Class;"] = (a) => `t.vm.mirror(${a[0]}.cls)`;
PURE["java/lang/Object.hashCode()I"] = (a) => `t.vm.identityHash(${a[0]})`;
PURE["java/lang/System.identityHashCode(Ljava/lang/Object;)I"] = (a) => `(${a[0]}===null?0:t.vm.identityHash(${a[0]}))`;
PURE["java/lang/Thread.currentThread()Ljava/lang/Thread;"] = () => "(t.mounted??t.obj)";
PURE["java/lang/Thread.currentCarrierThread()Ljava/lang/Thread;"] = () => "t.obj";
for (const c of ["Reference", "PhantomReference"]) {
  PURE[`java/lang/ref/${c}.refersTo0(Ljava/lang/Object;)Z`] = (a) => `(rt.referent(t,${a[0]})===${a[1]}?1:0)`;
}
PURE["java/lang/ref/Reference.get()Ljava/lang/Object;"] = (a) => `rt.referent(t,${a[0]})`;
PURE["java/lang/AbstractStringBuilder.needsNewBuffer([BBIB)Z"] = (a) => `(${a[1]}!==${a[3]}||${a[2]}<0||${a[2]}*(1<<${a[3]})>${a[0]}.a.length?1:0)`;
PURE["java/lang/System.nanoTime()J"] = () => "rt.nanoTime()";
PURE["java/lang/System.currentTimeMillis()J"] = () => "BigInt(Date.now())";
// throws as the native does, with its frame on top of the stack trace
PURE[ARRAYCOPY] = (a, pc) => `rt.arraycopy(t,${a.join(",")},${pc})`;
PURE["java/lang/Class.isInstance(Ljava/lang/Object;)Z"] = (a) => `(${a[1]}!==null&&${a[1]}.cls.isAssignableTo(t.vm.classOf(${a[0]}))?1:0)`;
// DecimalDigits as natives/numbers.ts replaces it: the digits of an int or long
{
  const DD = "jdk/internal/util/DecimalDigits.";
  PURE[`${DD}stringSize(I)I`] = (a) => `String(${a[0]}).length`;
  PURE[`${DD}stringSize(J)I`] = (a) => `${a[0]}.toString().length`;
  for (const [desc, text] of [["II", (v: string) => `String(${v})`], ["JI", (v: string) => `${v}.toString()`]] as const) {
    PURE[`${DD}uncheckedGetCharsLatin1(${desc}[B)I`] = (a) => `rt.putBefore(${a[2]}.a,${a[1]},${text(a[0])},false)`;
    PURE[`${DD}uncheckedGetCharsUTF16(${desc}[B)I`] = (a) => `rt.putBefore(${a[2]}.a,${a[1]},${text(a[0])},true)`;
  }
}

function trivialBody(m: JMethod): Trivial | null {
  if (m.isNative) {
    if (isConcatJoin(m)) return { kind: "expr", build: (args, pc) => `rt.join(t,[${nativeArgs(m, args).join(",")}],${pc})` };
    const pure = m.cls.loader === null ? PURE[`${m.cls.name}.${m.key}`] : undefined;
    return pure ? { kind: "expr", build: (args, pc) => pure(nativeArgs(m, args), pc) } : null;
  }
  if (!m.code || m.isSynchronized || m.isAbstract || !inlinable(m)) return null;
  const c = m.code.code;
  const field = () => m.cls.rcp[(c[2] << 8) | c[3]] as JField | undefined;
  if (c.length === 1 && c[0] === 0xb1) return { kind: "empty" };
  if (c.length === 2 && c[0] >= 0x01 && c[0] <= 0x08 && (c[1] === 0xac || c[1] === 0xb0)) {
    return { kind: "const", value: c[0] === 0x01 ? "null" : String(c[0] - 3) };
  }
  if (m.isStatic || c[0] !== 0x2a) {
    const build = leafExpr(m);
    return build ? { kind: "expr", build } : null;
  }
  // aload_0 getfield xreturn
  if (c.length === 5 && c[1] === 0xb4 && c[4] >= 0xac && c[4] <= 0xb0) {
    const f = field();
    return f ? { kind: "get", key: f.key } : null;
  }
  // aload_0 xload_1 putfield return
  if (c.length === 6 && [0x1b, 0x1f, 0x23, 0x27, 0x2b].includes(c[1]) && c[2] === 0xb5 && c[5] === 0xb1) {
    const f = m.cls.rcp[(c[3] << 8) | c[4]] as JField | undefined;
    return f ? { kind: "set", key: f.key } : null;
  }
  const build = leafExpr(m);
  return build ? { kind: "expr", build } : null;
}

function genInline(body: Trivial, res: string, args: string[], pc: number, checkNull: boolean): string {
  const nullCheck = checkNull ? `if(${args[0]}===null)rt.npe(${pc});` : "";
  switch (body.kind) {
    case "empty": return nullCheck;
    case "const": return `${nullCheck}${res}=${body.value};`;
    case "get": return `${nullCheck}${res}=${args[0]}.${body.key};`;
    case "set": return `${nullCheck}${args[0]}.${body.key}=${args[1]};`;
    case "expr": return `${nullCheck}${res}=${body.build(args, pc)};`;
  }
}

function genInvoke(
  g: Gen, op: number, pc: number, next: number, d: number, target: JMethod, cls: JClass,
  slowDepth = d, inline = slowDepth === d, known = false, plain = false,
): string {
  const { t, K, exit } = g;
  const n = target.argSlots;
  const base = d - n;
  const args = Array.from({ length: n }, (_, i) => `s${base + i}`);
  // A static call's code relies on the class being initialized, and inlined it
  // may name nothing of it. As a constant, saved code waits for the class too.
  if (op === 0xb8) K(target.cls);
  const kind = plain ? null : unsafeArrayKind(target);
  // the code around the call reads the arguments from their variables
  if (kind !== null) {
    g.top.ops.flush(d);
    const call = genInvoke(g, op, pc, next, d, target, cls, slowDepth, inline, known, true);
    return genUnsafeArray(g, kind, target, args, call);
  }
  const scoped = plain ? null : scopedAccess(target, args);
  if (scoped !== null) {
    g.top.ops.flush(d);
    return `if(${scoped.ok}){${scoped.access(args[0])}}else{${genInvoke(g, op, pc, next, d, target, cls, slowDepth, inline, known, true)}}`;
  }
  // inline the callee, guarded by the receiver's class unless the target is fixed
  if (inline) {
    const given = args.map((_, i) => g.top.ops.x(base + i));
    let callee = op === 0xb7 ? t.vm.specialTarget(cls, target) : target;
    // the class guarding the inlined body, or null when the callee is fixed
    let guard: JClass | null = isFixed(op, callee) && op !== 0xb9 ? null : callee.cls;
    // a virtual or interface call inlines the method of the receiver class seen last at this site
    let seen = false;
    if (guard !== null && !target.isPrivate) {
      const site = g.top.m.cache?.[pc];
      if (site?.m?.code && !site.m.isAbstract && !site.m.polymorphic) {
        callee = site.m;
        guard = site.c;
        seen = true;
      }
    }
    const res = `s${base}`;
    let code: string | null = null;
    const trivial = trivialBody(callee);
    // a class guard already rules out null
    const needNull = !callee.isStatic && guard === null && !known;
    if (op === 0xb9 && !seen) code = null;
    else if (trivial) code = genInline(trivial, res, given, pc, needNull);
    else if (callee.code && !callee.isAbstract) {
      try {
        const nullCheck = needNull ? `if(${given[0]}===null)rt.npe(${pc});` : "";
        code = nullCheck + genRegion(g, g.top, callee, given, target.ret === "V" ? null : res, pc, base);
      } catch (e) {
        if (!(e instanceof NoInline)) throw e;
      }
    }
    if (code !== null) {
      if (guard === null) return code;
      return `if(${given[0]}!==null&&${given[0]}.cls===${K(guard)}){${code}}else{${g.top.ops.spill(d)}${genGuardMiss(g, pc, next, d, target)}}`;
    }
  }
  g.top.ops.flush(d);
  const parts: string[] = [`SP[d]=${g.site(pc)};`];
  if (op === 0xb6 || op === 0xb9) {
    if (target.isPrivate) parts.push(`tm=${K(target)};${known ? "" : `if(${args[0]}===null)rt.npe(${pc});`}`);
    else {
      const cell = K([null, null, target.key, false]);
      parts.push(`ic=${cell};tm=${args[0]}!==null&&${args[0]}.cls===ic[0]?ic[1]:rt.select(${args[0]},ic,${pc});`);
    }
  } else if (op === 0xb7) {
    const special = t.vm.specialTarget(cls, target);
    parts.push(`tm=${K(special)};${known ? "" : `if(${args[0]}===null)rt.npe(${pc});`}`);
  } else parts.push(`tm=${K(target)};`);
  const invoker = invokerFor(target);
  if (invoker !== null) parts.push(`tm=${K(invoker)}(t,tm,${args.join(",")});`);
  const ret = target.ret;
  const res = ret === "V" ? "" : `s${base}=v;`;
  parts.push(`if((r=tm.jit)!==null&&d<Q.at){v=r(t,null,d+1|0${args.map((x) => "," + x).join("")});`);
  parts.push(`if(v===E){if(rt.left(t,d))break U;${exit(pc, base, EXIT_SUSPEND)}}`);
  parts.push(`${res}}`);
  // a native callee runs here; anything else goes through the interpreter
  const xp = g.xcode(pc, base, EXIT_SUSPEND), xi = g.xcode(pc, slowDepth, EXIT_INTERPRET);
  parts.push(`else{v=rt.slowCall(t,d,tm,[${nativeArgs(target, args).join(",")}],${xp},${xi});if(v===E){if((x=rt.xc)<0)break U;break X;}`);
  parts.push(`${res}if(t.state!==0)${exit(next, ret === "V" ? base : base + (isWide(ret) ? 2 : 1), EXIT_SUSPEND)}}`);
  return parts.join("");
}

// A virtual or interface call after its inlining guard failed: the same
// call as genInvoke makes, out of line to keep the code small.
function genGuardMiss(g: Gen, pc: number, next: number, d: number, target: JMethod): string {
  const n = target.argSlots;
  const base = d - n;
  const args = Array.from({ length: n }, (_, i) => `s${base + i}`);
  const ret = target.ret;
  const xp = g.xcode(pc, base, EXIT_SUSPEND), xi = g.xcode(pc, d, EXIT_INTERPRET);
  const cell = g.K([null, null, target.key, false]);
  const at = `t,d,${g.site(pc)},${cell}`;
  const call = n <= 4 ? `rt.callv(${at},${xp},${xi},${args})` : `rt.callvMany(${at},[${args}],${xp},${xi})`;
  return `v=${call};if(v===E){if((x=rt.xc)<0)break U;break X;}${ret === "V" ? "" : `s${base}=v;`}` +
    `if(t.state!==0)${g.exit(next, ret === "V" ? base : base + (isWide(ret) ? 2 : 1), EXIT_SUSPEND)}`;
}

// Signature-polymorphic calls, dispatched as the interpreter does: invokeBasic
// to the handle's LambdaForm entry, linkTo* to the trailing MemberName, and
// the rest (MethodHandle.invoke, VarHandle.get, ...) to the invoker linked for
// their descriptor. Targets that cannot be called directly go through the
// interpreter.
function genPolymorphic(g: Gen, pc: number, next: number, d: number, target: JMethod): string {
  const { K, exit, call } = g;
  const n = target.argSlots;
  const base = d - n;
  const args = Array.from({ length: n }, (_, i) => `s${base + i}`);
  let select: string;
  let callArgs = args;
  switch (target.name) {
    case "invokeBasic":
      select = `tm=rt.basicTarget(t,${args[0]},${pc});`;
      break;
    case "linkToStatic": case "linkToSpecial":
      callArgs = args.slice(0, -1);
      select = `tm=rt.memberTarget(t,${args[n - 1]});`;
      break;
    case "linkToVirtual": case "linkToInterface":
      callArgs = args.slice(0, -1);
      select = `tm=rt.virtualTarget(t,${args[n - 1]},${callArgs[0]},${pc});`;
      break;
    default: {
      const link = target.link;
      if (!link || link.m.cls.state !== INITIALIZED) return call(pc, d);
      let dd = d;
      let code = "";
      if (link.m.argSlots === n + 1) { code = `s${dd}=${K(link.appendix)};`; dd++; }
      code += genInvoke(g, 0xb8, pc, next, dd, link.m, g.top.m.cls, d, false);
      if (link.m.cls.name !== "java/lang/invoke/VarHandleGuards" || !link.appendix) return code;
      // the handle seen last here: call its implementation directly
      const cell = K([null, null]);
      return `if(${args[0]}!==null&&${args[0]}===${cell}[0]){SP[d]=${g.site(pc)};tm=${cell}[1];${direct(args)}}` +
        `else{rt.vhTarget(t,${cell},${args[0]},${K(link.appendix)});${code}}`;
    }
  }
  return `SP[d]=${g.site(pc)};${select}${direct(callArgs)}`;

  // calls tm if it is compiled; else the interpreter makes the call
  function direct(passed: string[]): string {
    return `if((r=tm.jit)!==null&&tm.cls.state===${INITIALIZED}&&d<Q.at){v=r(t,null,d+1|0${passed.map((x) => "," + x).join("")});` +
      `if(v===E){if(rt.left(t,d))break U;${exit(pc, base, EXIT_SUSPEND)}}` +
      `${target.ret === "V" ? "" : `s${base}=v;`}}else{${call(pc, d)}}`;
  }
}

// Unsafe.get<Kind> and put<Kind>, plain or volatile, compile to an element
// access when the base is an array of that kind, as HotSpot's intrinsics do;
// other bases call the native.
const UNSAFE = "jdk/internal/misc/Unsafe";
const UNSAFE_KINDS: Record<string, string> = { Byte: "B", Short: "S", Char: "C", Int: "I", Long: "J", Float: "F", Double: "D" };

function unsafeArrayKind(m: JMethod): string | null {
  if (m.cls.name !== UNSAFE || !m.isNative) return null;
  const match = /^(get|put)(Byte|Short|Char|Int|Long|Float|Double)(Volatile)?$/.exec(m.name);
  if (match === null) return null;
  const k = UNSAFE_KINDS[match[2]];
  return m.desc === (match[1] === "get" ? `(Ljava/lang/Object;J)${k}` : `(Ljava/lang/Object;J${k})V`) ? k : null;
}

function genUnsafeArray(g: Gen, k: string, m: JMethod, args: string[], call: string): string {
  const [u, o, off] = args;
  const index = `(Number(${off})-${ARRAY_BASE_OFFSET})/${WIDTH[k]}`;
  const fast = `${u}!==null&&${o}!==null&&${o}.cls===${g.K(g.t.vm.primArrayClass(k))}`;
  const access = m.ret === "V" ? `${o}.a[${index}]=${args[4]};` : `${u}=${o}.a[${index}];`;
  return `if(${fast}){${access}}else{${call}}`;
}

// ScopedMemoryAccess.get<Kind> and put<Kind>, which buffers and memory
// segments read and write through: ok says when the access goes straight to
// memory. Otherwise the session is closed or another thread's, and the Java
// method throws for it.
const SCOPED = "jdk/internal/misc/ScopedMemoryAccess";
const VIEW_KIND: Record<string, string> = { B: "Int8", S: "Int16", C: "Uint16", I: "Int32", J: "BigInt64", F: "Float32", D: "Float64" };

function scopedAccess(m: JMethod, args: string[]): { ok: string; access: (result: string | null) => string } | null {
  if (m.cls.name !== SCOPED || m.cls.loader !== null) return null;
  const match = /^(get|put)(Byte|Short|Char|Int|Long|Float|Double)(Volatile|Acquire|Release|Opaque|Unaligned)?$/.exec(m.name);
  if (match === null) return null;
  const k = UNSAFE_KINDS[match[2]], put = match[1] === "put", ordered = match[3] === "Unaligned";
  if (m.desc !== `(L${SESSION};Ljava/lang/Object;J${put ? k : ""}${ordered ? "Z" : ""})${put ? "V" : k}`) return null;
  const [self, session, base, off, , value] = args;
  const big = ordered ? `${args[args.length - 1]}!==0` : "false";
  const at = l2d(off), view = `t.vm.mem.dv`;
  return {
    ok: `${self}!==null&&(${session}===null||rt.sessionOpen(t,${session}))`,
    access: (result) => put
      ? `if(${base}===null)${view}.set${VIEW_KIND[k]}(${at},${value},!(${big}));else rt.memPut(t,${base},${off},"${k}",${value},${big});`
      : `${result}=${base}===null?${view}.get${VIEW_KIND[k]}(${at},!(${big})):rt.memGet(t,${base},${off},"${k}",${big});`,
  };
}

function nativeArgs(m: JMethod, args: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  if (!m.isStatic) out.push(args[i++]);
  for (const p of m.params) {
    out.push(args[i]);
    i += isWide(p) ? 2 : 1;
  }
  return out;
}

// Operand stack change of the instruction at pc, in slots.
function stackDelta(cls: JClass, c: Uint8Array, pc: number): number {
  const op = c[pc];
  const cp = cls.cf!.cp;
  const fieldSize = (idx: number) => {
    const nat = cpB(cp, idx);
    return isWide(utf8(cp, cpB(cp, nat))) ? 2 : 1;
  };
  const methodSlots = (idx: number, withReceiver: boolean) => {
    const nat = cpB(cp, idx);
    const { params, ret } = parseMethodDesc(utf8(cp, cpB(cp, nat)));
    let n = withReceiver ? 1 : 0;
    for (const p of params) n += isWide(p) ? 2 : 1;
    return (ret === "V" ? 0 : isWide(ret) ? 2 : 1) - n;
  };
  switch (op) {
    case 0x12: case 0x13: return 1;
    case 0x14: return 2;
    case 0xb2: return fieldSize(u16(c, pc + 1));
    case 0xb3: return -fieldSize(u16(c, pc + 1));
    case 0xb4: return fieldSize(u16(c, pc + 1)) - 1;
    case 0xb5: return -fieldSize(u16(c, pc + 1)) - 1;
    case 0xb6: case 0xb7: case 0xb9: return methodSlots(u16(c, pc + 1), true);
    case 0xb8: case 0xba: return methodSlots(u16(c, pc + 1), false);
    case 0xc5: return 1 - c[pc + 3];
    case 0xc4: {
      const w = c[pc + 1];
      if (w === 0x84 || w === 0xa9) return 0;
      if (w === 0x16 || w === 0x18) return 2;
      if (w >= 0x15 && w <= 0x19) return 1;
      if (w === 0x37 || w === 0x39) return -2;
      return -1;
    }
  }
  const dlt = DELTA[op];
  if (dlt === 99) throw new Unsupported(`opcode ${op}`);
  return dlt;
}

const DELTA = new Int8Array(256).fill(99);
{
  const set = (ops: number[], v: number) => { for (const o of ops) DELTA[o] = v; };
  set([0x00, 0x74, 0x76, 0x84, 0x86, 0x8b, 0x91, 0x92, 0x93, 0xa7, 0xc8, 0xbc, 0xbd, 0xbe, 0xc0, 0xc1], 0);
  DELTA[0x75] = 0; DELTA[0x77] = 0; DELTA[0x8a] = 0; DELTA[0x8f] = 0;
  set([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x0b, 0x0c, 0x0d, 0x10, 0x11, 0x15, 0x17, 0x19,
    0x1a, 0x1b, 0x1c, 0x1d, 0x22, 0x23, 0x24, 0x25, 0x2a, 0x2b, 0x2c, 0x2d, 0x59, 0xbb], 1);
  set([0x09, 0x0a, 0x0e, 0x0f, 0x16, 0x18, 0x1e, 0x1f, 0x20, 0x21, 0x26, 0x27, 0x28, 0x29, 0x5c], 2);
  set([0x5a, 0x5b], 1);
  set([0x5d, 0x5e], 2);
  set([0x2e, 0x30, 0x32, 0x33, 0x34, 0x35], -1);
  set([0x2f, 0x31], 0);
  set([0x36, 0x38, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x43, 0x44, 0x45, 0x46, 0x4b, 0x4c, 0x4d, 0x4e, 0x57,
    0x60, 0x62, 0x64, 0x66, 0x68, 0x6a, 0x6c, 0x6e, 0x70, 0x72, 0x78, 0x7a, 0x7c, 0x7e, 0x80, 0x82,
    0x95, 0x96, 0x99, 0x9a, 0x9b, 0x9c, 0x9d, 0x9e, 0xaa, 0xab, 0xc2, 0xc3, 0xc6, 0xc7, 0x88, 0x89, 0x8e, 0x90,
    0x79, 0x7b, 0x7d, 0xac, 0xae, 0xb0, 0xbf], -1);
  set([0x37, 0x39, 0x3f, 0x40, 0x41, 0x42, 0x47, 0x48, 0x49, 0x4a, 0x58, 0x61, 0x63, 0x65, 0x67, 0x69, 0x6b,
    0x6d, 0x6f, 0x71, 0x73, 0x7f, 0x81, 0x83, 0x9f, 0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xad, 0xaf], -2);
  set([0x4f, 0x51, 0x53, 0x54, 0x55, 0x56], -3);
  set([0x94, 0x97, 0x98], -3);
  set([0x50, 0x52], -4);
  set([0x85, 0x87, 0x8c, 0x8d], 1);
  set([0xb1], 0);
  set([0x5f], 0);
}
