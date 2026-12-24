// Class redefinition, as JVMTI's RedefineClasses does it for HotSpot's JDWP agent (src/jdwp.ts).
// As on HotSpot by default, only method bodies change: the hierarchy, the class's modifiers, its
// nest, record and permitted subclass attributes, its fields, and its methods with their
// modifiers stay. The class keeps its JClass and each method its JMethod, so resolved references,
// inline caches, method handles and reflection reach the new bytecode. Compiled code for the
// methods, and code that inlined them, is dropped.
//
// A frame already running a method keeps running its bytecode, as on HotSpot: the frame gets a
// copy of the method (a version) whose class is a view of the class with the old constant pool.
// A version whose bytecode differs from the new one only in constant pool indices is EMCP, in
// HotSpot's terms: the debugger sees it as the current method, and breakpoints set in the
// current method are set in it too. Otherwise the version is obsolete. Later redefinitions leave
// versions as they are, as HotSpot leaves its previous versions.

import { ClassFormatError, Tag, UnsupportedVersion, className, cpA, cpB, cpTag, cpValue, parseClass, utf8 } from "./classfile.ts";
import type { ClassFile, Code } from "./classfile.ts";
import { forgetCode, insnLength } from "./jit.ts";
import { ACC_NATIVE, ERRONEOUS, JMethod } from "./runtime.ts";
import type { JClass, JObject } from "./runtime.ts";
import { Frame } from "./thread.ts";
import type { JVM } from "./jvm.ts";

// the JDWP errors HotSpot's agent answers with
export const INVALID_CLASS = 21, INVALID_CLASS_FORMAT = 60, ADD_METHOD_NOT_IMPLEMENTED = 63,
  SCHEMA_CHANGE_NOT_IMPLEMENTED = 64, HIERARCHY_CHANGE_NOT_IMPLEMENTED = 66, DELETE_METHOD_NOT_IMPLEMENTED = 67,
  UNSUPPORTED_VERSION = 68, NAMES_DONT_MATCH = 69, CLASS_MODIFIERS_CHANGE_NOT_IMPLEMENTED = 70,
  METHOD_MODIFIERS_CHANGE_NOT_IMPLEMENTED = 71, CLASS_ATTRIBUTE_CHANGE_NOT_IMPLEMENTED = 72, INTERNAL = 113;

// the modifiers HotSpot compares, as it recognizes them in class files
const CLASS_FLAGS = 0x7631, FIELD_FLAGS = 0x50df, METHOD_FLAGS = 0x1dff;

// the EMCP versions of a method that frames run, the method an EMCP version stands for, and the obsolete versions
const versionsOf = new WeakMap<JMethod, JMethod[]>();
const currentOf = new WeakMap<JMethod, JMethod>();
const obsoletes = new WeakSet<JMethod>();

// the method the debugger sees m as
export const latest = (m: JMethod): JMethod => currentOf.get(m) ?? m;
export const isObsolete = (m: JMethod): boolean => obsoletes.has(m);
// the running EMCP versions of m, which breakpoints in m reach too
export const versions = (m: JMethod): readonly JMethod[] => versionsOf.get(m) ?? [];

// Parses a new version of c and checks it as HotSpot does. Returns its class file, or the JDWP error.
export function checkRedefinition(vm: JVM, c: JClass, bytes: Uint8Array): ClassFile | number {
  const old = c.cf;
  // arrays, primitives and hidden classes cannot be redefined: JVMTI's UNMODIFIABLE_CLASS, which libjdwp maps to INTERNAL
  if (!old || c.hidden) return INTERNAL;
  let cf: ClassFile;
  try {
    cf = parseClass(bytes, vm.opts.enablePreview);
  } catch (e) {
    if (e instanceof UnsupportedVersion) return UNSUPPORTED_VERSION;
    if (e instanceof ClassFormatError) return INVALID_CLASS_FORMAT;
    throw e;
  }
  if (cf.name !== c.name) return NAMES_DONT_MATCH;
  if (cf.superName !== old.superName || cf.interfaces.join() !== old.interfaces.join()) return HIERARCHY_CHANGE_NOT_IMPLEMENTED;
  if (c.state === ERRONEOUS) return INVALID_CLASS;
  if (nestHost(old) !== nestHost(cf) || classSet(old, "NestMembers") !== classSet(cf, "NestMembers") ||
    record(old) !== record(cf) || classSet(old, "PermittedSubclasses") !== classSet(cf, "PermittedSubclasses")) {
    return CLASS_ATTRIBUTE_CHANGE_NOT_IMPLEMENTED;
  }
  if ((old.access ^ cf.access) & CLASS_FLAGS) return CLASS_MODIFIERS_CHANGE_NOT_IMPLEMENTED;
  if (cf.fields.length !== c.fields.length) return SCHEMA_CHANGE_NOT_IMPLEMENTED;
  for (const [i, f] of cf.fields.entries()) {
    const was = c.fields[i];
    if (f.name !== was.name || f.desc !== was.desc || (f.access ^ was.access) & FIELD_FLAGS) return SCHEMA_CHANGE_NOT_IMPLEMENTED;
  }
  // AllowRedefinitionToAddDeleteMethods is off by default, so no method comes or goes
  for (const m of cf.methods) {
    const was = c.methodMap.get(m.name + m.desc);
    if (!was) return ADD_METHOD_NOT_IMPLEMENTED;
    // HotSpot lets the native flag change, for agents that wrap natives; a debugger has no use for it
    const flags = was.intrinsic ? METHOD_FLAGS & ~ACC_NATIVE : METHOD_FLAGS;
    if ((was.access ^ m.access) & flags) return METHOD_MODIFIERS_CHANGE_NOT_IMPLEMENTED;
  }
  const keys = new Set(cf.methods.map((m) => m.name + m.desc));
  if (c.methods.some((m) => !keys.has(m.key))) return DELETE_METHOD_NOT_IMPLEMENTED;
  return cf;
}

// Gives c the class file cf (from bytes), which checkRedefinition passed. loaded are the loaded classes.
export function redefineClass(vm: JVM, c: JClass, cf: ClassFile, bytes: Uint8Array, loaded: Iterable<JClass>) {
  const old = c.cf!;
  // saved code may have inlined what changes here
  vm.codes = null;
  // a view reads these through c
  const mirror = vm.mirror(c);
  c.allSupers();
  let view: JClass | null = null;
  const running = new Map<JMethod, Frame[]>();
  const live = new Set<JMethod>();
  for (const t of vm.threads) {
    for (const f of t.frames) {
      if (!(f instanceof Frame)) continue;
      live.add(f.m);
      if (f.m.cls !== c) continue;
      let fs = running.get(f.m);
      if (!fs) running.set(f.m, (fs = []));
      fs.push(f);
    }
  }
  for (const mm of cf.methods) {
    const m = c.methodMap.get(mm.name + mm.desc)!;
    const kept = versions(m).filter((v) => live.has(v));
    const frames = running.get(m);
    if (frames && m.code) {
      view ??= viewOf(c);
      const was = Object.assign(Object.create(JMethod.prototype), m, { cls: view, jit: null, noJit: true }) as JMethod;
      if (mm.code && emcp(old, m.code, cf, mm.code)) {
        currentOf.set(was, m);
        kept.push(was);
      } else obsoletes.add(was);
      for (const f of frames) {
        f.m = was;
        f.code = m.code.original ?? m.code.code;
      }
    }
    if (kept.length > 0) versionsOf.set(m, kept);
    else versionsOf.delete(m);
    m.redefine(mm);
    forgetCode(m);
    vm.jitCode.delete(m);
  }
  for (const [i, f] of cf.fields.entries()) c.fields[i].redefine(f);
  c.redefine(cf, bytes);
  // the class keeps the members as runtime ones, as a class definition does
  cf.fields = [];
  cf.methods = [];
  // invalidates the reflection data and annotations java.lang.Class caches, in subclasses too as HotSpot does
  for (const x of loaded) {
    if (x === c || !x.mirror || !x.isSubclassOf(c)) continue;
    bumpRedefinedCount(vm, x.mirror);
  }
  bumpRedefinedCount(vm, mirror);
}

function bumpRedefinedCount(vm: JVM, mirror: JObject) {
  const count: number = vm.getField(mirror, "java/lang/Class", "classRedefinedCount");
  vm.setField(mirror, "java/lang/Class", "classRedefinedCount", count + 1);
}

// c as versions of its methods see it: with the constant pool, and what it resolved to, from before
function viewOf(c: JClass): JClass {
  const view = Object.create(c) as JClass;
  Object.defineProperties(view, {
    cf: { value: c.cf },
    rcp: { value: c.rcp, writable: true },
    ldc: { value: c.ldc, writable: true },
    viewOf: { value: c },
    // the view stands where c does, so it is not a subclass of c
    display: { value: [...c.display.slice(0, -1), view] },
  });
  return view;
}

// ---- comparing ----------------------------------------------------------------

// HotSpot's MethodComparator: the same instructions, naming the same constants
function emcp(acf: ClassFile, a: Code, bcf: ClassFile, b: Code): boolean {
  const x = a.original ?? a.code, y = b.code;
  if (x.length !== y.length || a.maxStack !== b.maxStack || a.maxLocals !== b.maxLocals) return false;
  for (let pc = 0; pc < x.length;) {
    const op = x[pc], n = insnLength(x, pc);
    if (y[pc] !== op || insnLength(y, pc) !== n) return false;
    // where the operands after a constant pool index start
    let from = pc + 1;
    if (op === 0x12) {
      if (constant(acf, x[pc + 1]) !== constant(bcf, y[pc + 1])) return false;
      from = pc + 2;
    } else if (op === 0x13 || op === 0x14 || (op >= 0xb2 && op <= 0xbb) || op === 0xbd || op === 0xc0 || op === 0xc1 || op === 0xc5) {
      if (constant(acf, (x[pc + 1] << 8) | x[pc + 2]) !== constant(bcf, (y[pc + 1] << 8) | y[pc + 2])) return false;
      from = pc + 3;
    }
    for (let k = from; k < pc + n; k++) if (x[k] !== y[k]) return false;
    pc += n;
  }
  return true;
}

// a constant pool entry as text, the same for entries naming the same thing in any class file
function constant(cf: ClassFile, i: number): string {
  const cp = cf.cp;
  const tag = cpTag(cp, i), a = cpA(cp, i), b = cpB(cp, i);
  switch (tag) {
    case Tag.Utf8: return `u${utf8(cp, i)}`;
    case Tag.Integer: case Tag.Float: case Tag.Long: case Tag.Double: {
      const v = cpValue(cp, i);
      return `${tag}:${Object.is(v, -0) ? "-0" : String(v)}`;
    }
    case Tag.Class: return `C${className(cp, i)}`;
    case Tag.String: case Tag.MethodType: case Tag.Module: case Tag.Package: return `${tag}:${utf8(cp, a)}`;
    case Tag.Fieldref: case Tag.Methodref: case Tag.InterfaceMethodref: case Tag.NameAndType:
      return `${tag}(${constant(cf, a)},${constant(cf, b)})`;
    case Tag.MethodHandle: return `${tag}:${a}(${constant(cf, b)})`;
    case Tag.Dynamic: case Tag.InvokeDynamic: {
      const bsm = cf.bootstrap[a];
      return `${tag}(${constant(cf, bsm.ref)},[${bsm.args.map((x) => constant(cf, x)).join()}],${constant(cf, b)})`;
    }
    default: return `?${tag}`;
  }
}

function nestHost(cf: ClassFile): string | null {
  const raw = cf.attrs.get("NestHost");
  return raw ? className(cf.cp, (raw[0] << 8) | raw[1]) : null;
}

// the classes an attribute lists, in any order
function classSet(cf: ClassFile, attr: string): string | null {
  const raw = cf.attrs.get(attr);
  if (!raw) return null;
  const names: string[] = [];
  for (let k = 0, n = (raw[0] << 8) | raw[1]; k < n; k++) names.push(className(cf.cp, (raw[2 + 2 * k] << 8) | raw[3 + 2 * k]));
  return names.sort().join();
}

// the record components' names, descriptors and generic signatures
function record(cf: ClassFile): string | null {
  const raw = cf.attrs.get("Record");
  if (!raw) return null;
  const u2 = (p: number) => (raw[p] << 8) | raw[p + 1];
  const parts: string[] = [];
  let p = 2;
  for (let k = u2(0); k > 0; k--) {
    const name = utf8(cf.cp, u2(p)), desc = utf8(cf.cp, u2(p + 2));
    let sig = "";
    let n = u2(p + 4);
    p += 6;
    for (; n > 0; n--) {
      const len = ((raw[p + 2] << 24) | (raw[p + 3] << 16) | (raw[p + 4] << 8) | raw[p + 5]) >>> 0;
      if (utf8(cf.cp, u2(p)) === "Signature") sig = utf8(cf.cp, u2(p + 6));
      p += 6 + len;
    }
    parts.push(`${name} ${desc} ${sig}`);
  }
  return parts.join();
}
