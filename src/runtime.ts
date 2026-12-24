// Runtime data structures: classes, fields, methods, objects, arrays.
//
// Value representation: int, short, byte, char and boolean are JS numbers,
// float and double are numbers, long is a bigint, references are JObject or
// null. Long and double take two stack and local slots like in the JVMS; the
// second slot holds undefined.

import { memberAttrs } from "./classfile.ts";
import type { ClassFile, Code, Member } from "./classfile.ts";
import { PendingThrow } from "./thread.ts";
import type { JThread } from "./thread.ts";

export const ACC_PUBLIC = 0x0001;
export const ACC_PRIVATE = 0x0002;
export const ACC_PROTECTED = 0x0004;
export const ACC_STATIC = 0x0008;
export const ACC_FINAL = 0x0010;
const ACC_SYNCHRONIZED = 0x0020;
export const ACC_SUPER = 0x0020;
export const ACC_VARARGS = 0x0080;
export const ACC_NATIVE = 0x0100;
export const ACC_INTERFACE = 0x0200;
export const ACC_ABSTRACT = 0x0400;
export const ACC_SYNTHETIC = 0x1000;

export const LOADED = 0, LINKED = 1, INITIALIZING = 2, INITIALIZED = 3, ERRONEOUS = 4;

// Offsets Unsafe hands out for static fields start here, so they never
// collide with instance field slots of java.lang.Class itself.
export const STATIC_OFFSET_BASE = 1 << 20;
export const ARRAY_BASE_OFFSET = 16;

export function parseMethodDesc(desc: string): { params: string[]; ret: string } {
  const params: string[] = [];
  let i = 1;
  while (desc[i] !== ")") {
    const start = i;
    while (desc[i] === "[") i++;
    if (desc[i] === "L") i = desc.indexOf(";", i);
    i++;
    params.push(desc.slice(start, i));
  }
  return { params, ret: desc.slice(i + 1) };
}

// parsed descriptors, shared by the methods that have them; slots exclude the receiver
const shapes = new Map<string, { params: string[]; ret: string; slots: number }>();
function methodShape(desc: string) {
  let s = shapes.get(desc);
  if (s === undefined) {
    const { params, ret } = parseMethodDesc(desc);
    let slots = 0;
    for (const p of params) slots += isWide(p) ? 2 : 1;
    shapes.set(desc, s = { params, ret, slots });
  }
  return s;
}

export function isWide(desc: string) {
  return desc === "J" || desc === "D";
}

export function defaultValue(desc: string): unknown {
  switch (desc[0]) {
    case "J": return 0n;
    case "L": case "[": return null;
    default: return 0;
  }
}

export class JField {
  readonly cls: JClass;
  readonly name: string;
  readonly desc: string;
  readonly access: number;
  private attrsRaw: Map<string, Uint8Array> | number;
  readonly wide: boolean;
  slot = -1;
  // the property of an instance field's object
  key: FieldKey = "f0";
  index = 0;
  constructor(cls: JClass, m: Member) {
    this.cls = cls;
    this.name = m.name;
    this.desc = m.desc;
    this.access = m.access;
    this.attrsRaw = m.attrs;
    this.wide = isWide(m.desc);
  }
  get attrs(): Map<string, Uint8Array> {
    const a = this.attrsRaw;
    return typeof a === "number" ? this.attrsRaw = memberAttrs(this.cls.cf!.cp, a) : a;
  }
  get isStatic() { return (this.access & ACC_STATIC) !== 0; }
  // takes the attributes of the field in a redefined class (src/redefine.ts)
  redefine(m: Member) {
    this.attrsRaw = m.attrs;
  }
}

export type NativeFn = (t: JThread, args: any[]) => any;

// A linked invokedynamic or polymorphic call: the method to call, and the
// extra trailing argument it takes when it is a Java invoker.
export interface CallSite {
  m: JMethod;
  appendix?: JObject | null;
}

export class JMethod {
  readonly cls: JClass;
  readonly name: string;
  readonly desc: string;
  readonly key: string;
  readonly access: number;
  private attrsRaw: Map<string, Uint8Array> | number;
  readonly code: Code | null;
  readonly params: string[];
  readonly ret: string;
  // slots taken by arguments, including the receiver
  readonly argSlots: number;
  index = 0;
  native: NativeFn | null = null;
  // MethodHandle.invoke and friends: the call site supplies the descriptor
  polymorphic = false;
  // a Java method whose body is a JS native, and that method with its own
  // body, for the calls the native leaves to it
  intrinsic = false;
  original: JMethod | null = null;
  // linked invoker of a polymorphic call site
  link: CallSite | null = null;
  // JIT state: compiled code, hotness counter, fallbacks to the interpreter
  jit: ((t: JThread, f: any, d: number) => any) | null = null;
  hot = 0;
  fallbacks = 0;
  recompiles = 0;
  noJit = false;
  // per-pc inline caches for the interpreter
  cache: any[] | null = null;
  constructor(cls: JClass, m: Member) {
    this.cls = cls;
    this.name = m.name;
    this.desc = m.desc;
    this.key = m.name + m.desc;
    this.access = m.access;
    this.attrsRaw = m.attrs;
    this.code = m.code;
    this.isStatic = (m.access & ACC_STATIC) !== 0;
    this.isNative = (m.access & ACC_NATIVE) !== 0;
    this.isAbstract = (m.access & ACC_ABSTRACT) !== 0;
    this.isPrivate = (m.access & ACC_PRIVATE) !== 0;
    this.isSynchronized = (m.access & ACC_SYNCHRONIZED) !== 0;
    const shape = methodShape(m.desc);
    this.params = shape.params;
    this.ret = shape.ret;
    this.argSlots = shape.slots + (this.isStatic ? 0 : 1);
  }
  // flags as fields: these are read on every call
  readonly isStatic: boolean;
  readonly isNative: boolean;
  readonly isAbstract: boolean;
  readonly isPrivate: boolean;
  readonly isSynchronized: boolean;
  get attrs(): Map<string, Uint8Array> {
    const a = this.attrsRaw;
    return typeof a === "number" ? this.attrsRaw = memberAttrs(this.cls.cf!.cp, a) : a;
  }
  // takes the body of the method in a redefined class (src/redefine.ts), and starts over in the interpreter
  redefine(m: Member) {
    (this as { code: Code | null }).code = m.code;
    this.attrsRaw = m.attrs;
    // an intrinsic gives way to the new bytecode
    if (this.intrinsic) {
      this.intrinsic = false;
      this.native = null;
      (this as { access: number }).access = m.access;
      (this as { isNative: boolean }).isNative = (m.access & ACC_NATIVE) !== 0;
    }
    this.jit = null;
    this.hot = 0;
    this.fallbacks = 0;
    this.recompiles = 0;
    this.noJit = false;
    this.cache = null;
  }
  toString() { return `${this.cls.name}.${this.name}${this.desc}`; }
  lineAt(pc: number): number {
    const lines = this.code?.lines;
    if (!lines) return -1;
    let line = -1;
    for (let i = 0; i < lines.length && lines[i] <= pc; i += 2) line = lines[i + 1];
    return line;
  }
}

// Instance fields are properties f0, f1, ... of the object. Classes whose fields
// have the same kinds share one constructor, and so one engine shape.
export type FieldKey = `f${number}`;
const KEYS: FieldKey[] = [];
export function fieldKey(slot: number): FieldKey {
  return KEYS[slot] ?? (KEYS[slot] = `f${slot}`);
}

export class JObject {
  // declared, not defined: assigning in the constructor is much faster than class fields
  declare cls: JClass;
  // what most objects never need: null, the identity hash once taken, or a
  // Monitor (which also holds the hash and the VM-side data)
  declare s: number | Monitor | null;
  [field: FieldKey]: any;
  constructor(cls: JClass) {
    this.cls = cls;
    this.s = null;
    if (alloc.check?.enabled) allocated(32);
  }
}

// A field by slot number, for offsets that arrive as numbers (Unsafe). Each
// slot has its own functions, so the engine caches the property per slot, not
// per call site, and a read-modify-write touches the object once.
const MAX_FAST_SLOT = 4096;

// Pages that forbid eval throw on the first new Function. Detect it once, then
// build accessors and constructors from closures.
let noEval = false;
export function evalBlocked(e: unknown): boolean {
  return e instanceof EvalError || (e instanceof Error && /unsafe-eval|Content Security/i.test(e.message));
}
function generate<T>(make: () => T, fallback: () => T): T {
  if (!noEval) {
    try {
      return make();
    } catch (e) {
      if (!evalBlocked(e)) throw e;
      noEval = true;
    }
  }
  return fallback();
}
type SlotFns = { read: (o: JObject) => any; write: (o: JObject, v: any) => void; cas: (o: JObject, e: any, v: any) => any; swap: (o: JObject, v: any) => any; add: (o: JObject, d: any) => any; addLong: (o: JObject, d: bigint) => bigint };
const slotFns: SlotFns[] = [];
function fnsFor(slot: number): SlotFns | null {
  if (!(slot >= 0 && slot < MAX_FAST_SLOT && Number.isInteger(slot))) return null;
  return slotFns[slot] ?? generate(() => (slotFns[slot] = {
    read: new Function("o", `return o.f${slot}`) as SlotFns["read"],
    write: new Function("o", "v", `o.f${slot}=v`) as SlotFns["write"],
    cas: new Function("o", "e", "v", `const c=o.f${slot};if(c===e)o.f${slot}=v;return c`) as SlotFns["cas"],
    swap: new Function("o", "v", `const c=o.f${slot};o.f${slot}=v;return c`) as SlotFns["swap"],
    add: new Function("o", "d", `const c=o.f${slot};o.f${slot}=(c+d)|0;return c`) as SlotFns["add"],
    addLong: new Function("o", "d", `const c=o.f${slot};o.f${slot}=BigInt.asIntN(64,c+d);return c`) as SlotFns["addLong"],
  }), () => null);
}
export function readField(o: JObject, slot: number): any {
  const f = fnsFor(slot);
  return f ? f.read(o) : o[fieldKey(slot)];
}
export function writeField(o: JObject, slot: number, v: any) {
  const f = fnsFor(slot);
  if (f) f.write(o, v);
  else o[fieldKey(slot)] = v;
}
// the old value; the field is set to v when it was e
export function casField(o: JObject, slot: number, e: any, v: any): any {
  const f = fnsFor(slot);
  if (f) return f.cas(o, e, v);
  const c = o[fieldKey(slot)];
  if (c === e) o[fieldKey(slot)] = v;
  return c;
}
// the old value; the field is set to v
export function swapField(o: JObject, slot: number, v: any): any {
  const f = fnsFor(slot);
  if (f) return f.swap(o, v);
  const c = o[fieldKey(slot)];
  o[fieldKey(slot)] = v;
  return c;
}
// the old value; an int field gets old + d, a long field the 64-bit sum
export function addField(o: JObject, slot: number, d: any, long: boolean): any {
  const f = fnsFor(slot);
  if (f) return long ? f.addLong(o, d) : f.add(o, d);
  const c = o[fieldKey(slot)];
  o[fieldKey(slot)] = long ? BigInt.asIntN(64, c + d) : (c + d) | 0;
  return c;
}

// dump and load read and write all instance fields at once, by slot.
interface ObjCtor {
  new (cls: JClass): JObject;
  dump(o: JObject): any[];
  load(o: JObject, f: ArrayLike<any>): void;
}
const ctors = new Map<string, ObjCtor>();

// One character per instance field slot: J long, L reference, D float or
// double, I the rest.
function kindOf(desc: string): string {
  const c = desc[0];
  return c === "[" ? "L" : c === "F" ? "D" : c === "B" || c === "C" || c === "S" || c === "Z" ? "I" : c;
}

function kindsOf(c: JClass): string {
  const chain: JClass[] = [];
  for (let k: JClass | null = c; k; k = k.superclass) chain.push(k);
  let kinds = "";
  for (let i = chain.length - 1; i >= 0; i--) for (const f of chain[i].fields) if (!f.isStatic) kinds += kindOf(f.desc);
  return kinds;
}

function withAccess(C: unknown, kinds: string): ObjCtor {
  const T = C as ObjCtor;
  // generated on first use: boot does not need them
  T.dump = (o) => {
    T.dump = generate(() => {
      let body = "return[";
      for (let i = 0; i < kinds.length; i++) body += `o.f${i},`;
      return new Function("o", `${body}]`) as ObjCtor["dump"];
    }, () => (o) => Array.from(kinds, (_, i) => o[fieldKey(i)]));
    return T.dump(o);
  };
  T.load = (o, f) => {
    T.load = generate(() => {
      let body = "";
      for (let i = 0; i < kinds.length; i++) body += `o.f${i}=f[${i}];`;
      return new Function("o", "f", body) as ObjCtor["load"];
    }, () => (o, f) => {
      for (let i = 0; i < kinds.length; i++) o[fieldKey(i)] = f[i];
    });
    T.load(o, f);
  };
  return T;
}

function ctorFor(kinds: string): ObjCtor {
  let C = ctors.get(kinds);
  if (C) return C;
  if (kinds === "") C = withAccess(JObject, kinds);
  else {
    const Obj = generate(() => {
      let body = "this.cls=cls;this.s=null;";
      for (let i = 0; i < kinds.length; i++) body += `this.f${i}=${kinds[i] === "J" ? "0n" : kinds[i] === "L" ? "null" : "0"};`;
      return new Function("A", "T", `return function Obj(cls){${body}if(A.check!==null&&A.check.enabled)T(32);}`)(alloc, allocated);
    }, () => {
      const zeros = Array.from(kinds, (k) => (k === "J" ? 0n : k === "L" ? null : 0));
      return function Obj(this: any, cls: JClass) {
        this.cls = cls;
        this.s = null;
        for (let i = 0; i < zeros.length; i++) this[fieldKey(i)] = zeros[i];
        if (alloc.check !== null && alloc.check.enabled) allocated(32);
      };
    });
    Obj.prototype = JObject.prototype;
    C = withAccess(Obj, kinds);
  }
  ctors.set(kinds, C);
  return C;
}

// An object whose class has a finalizer keeps its fields in a second object,
// st, which the Finalizer holds too: the engine collects the object, and the
// fields live on for finalize(). The fields are accessors over st.
const finalizableCtors = new Map<string, ObjCtor>();
function finalizableCtorFor(kinds: string): ObjCtor {
  let C = finalizableCtors.get(kinds);
  if (C) return C;
  const Storage = ctorFor(kinds);
  const Obj = generate(() => {
    let accessors = "";
    for (let i = 0; i < kinds.length; i++) accessors += `get f${i}(){return this.st.f${i}},set f${i}(v){this.st.f${i}=v},`;
    return new Function("P", "S", "A", "T", `
    const proto = Object.create(P, Object.getOwnPropertyDescriptors({${accessors}}));
    function Obj(cls){this.cls=cls;this.s=null;this.st=new S(cls);if(A.check!==null&&A.check.enabled)T(32);}
    Obj.prototype = proto;
    return Obj;`)(JObject.prototype, Storage, alloc, allocated);
  }, () => {
    const proto = Object.create(JObject.prototype);
    for (let i = 0; i < kinds.length; i++) {
      const k = fieldKey(i);
      Object.defineProperty(proto, k, {
        get(this: any) { return this.st[k]; },
        set(this: any, v: any) { this.st[k] = v; },
        enumerable: true,
        configurable: true,
      });
    }
    function Obj(this: any, cls: JClass) {
      this.cls = cls;
      this.s = null;
      this.st = new Storage(cls);
      if (alloc.check !== null && alloc.check.enabled) allocated(32);
    }
    Obj.prototype = proto;
    return Obj;
  });
  C = withAccess(Obj, kinds);
  finalizableCtors.set(kinds, C);
  return C;
}

// A class's constructor is made the first time one of its objects is.
const lazyCtor = function (cls: JClass): JObject {
  return new (ensureCtor(cls))(cls);
} as unknown as ObjCtor;

function ensureCtor(c: JClass): ObjCtor {
  if (c.ctor !== lazyCtor) return c.ctor;
  const kinds = kindsOf(c);
  return (c.ctor = c.finalizable ? finalizableCtorFor(kinds) : ctorFor(kinds));
}

// The values of an object's instance fields, by slot.
export function fieldsOf(o: JObject): any[] {
  return ensureCtor(o.cls).dump(o);
}

export function setFields(o: JObject, f: ArrayLike<any>) {
  ensureCtor(o.cls).load(o, f);
}

export function monitorOf(o: JObject): Monitor | null {
  const s = o.s;
  return typeof s === "object" ? s : null;
}

export function monitorFor(o: JObject): Monitor {
  const s = o.s;
  if (typeof s === "object" && s !== null) return s;
  const m = new Monitor();
  if (s !== null) m.hash = s;
  o.s = m;
  return m;
}

export function hashOf(o: JObject): number {
  const s = o.s;
  return s === null ? 0 : typeof s === "number" ? s : s.hash;
}

export function setHash(o: JObject, h: number) {
  const s = o.s;
  if (typeof s === "object" && s !== null) s.hash = h;
  else o.s = h === 0 ? null : h;
}

// VM-side data: the JClass of a Class mirror, the JThread of a Thread, ...
export function dataOf(o: JObject): any {
  const s = o.s;
  return typeof s === "object" && s !== null ? s.x : undefined;
}

export function setData(o: JObject, x: any) {
  const s = o.s;
  if (typeof s === "object" && s !== null) s.x = x;
  else if (x !== undefined) monitorFor(o).x = x;
}

export type ArrayData =
  | Int8Array | Uint16Array | Int16Array | Int32Array | Float32Array | Float64Array
  | BigInt64Array | (JObject | null)[];

// Preserve discarded bits as a sticky bit before rounding a long to float.
export function longToFloat(v: bigint): number {
  const negative = v < 0n;
  const magnitude = negative ? -v : v;
  if (magnitude < (1n << 53n)) return Math.fround(Number(v));
  const rounded = (magnitude >> 11n) | ((magnitude & 2047n) === 0n ? 0n : 1n);
  return Math.fround(Number(negative ? -rounded : rounded) * 2048);
}

// Where the engine cannot measure typed-array memory: live bytes of the arrays
// that have a buffer of their own, counted from allocation to finalization.
const TRACK_MIN = 4096;
let tracked = 0;
let trackingArrays = false;
export function trackArrays(): () => number {
  trackingArrays = true;
  return () => tracked;
}

export class JArray extends JObject {
  declare a: ArrayData;
  constructor(cls: JClass, a: ArrayData) {
    super(cls);
    this.a = a;
    if (alloc.check?.enabled) {
      const bytes = ArrayBuffer.isView(a) ? a.byteLength : a.length * 8;
      allocated(bytes);
      if (trackingArrays && bytes >= TRACK_MIN) {
        tracked += bytes;
        finalizers().register(this, bytes);
      }
    }
  }
}

export class Monitor {
  owner: JThread | null = null;
  count = 0;
  // threads blocked entering the monitor; the queues exist while they are used
  entry: (() => void)[] | null = null;
  // threads in wait(), woken by notify, with the entry count they gave up
  waiters: Waiter[] | null = null;
  // the object's identity hash and VM-side data, kept here to cost the other objects nothing
  hash = 0;
  x: any = undefined;

  enqueue(wake: () => void) {
    (this.entry ??= []).push(wake);
  }

  addWaiter(w: Waiter) {
    (this.waiters ??= []).push(w);
  }

  removeWaiter(w: Waiter) {
    const i = this.waiters?.indexOf(w) ?? -1;
    if (i >= 0) this.waiters!.splice(i, 1);
  }
}

export type Waiter = { t: JThread; wake: () => void; count: number };

// Classes of the boot, platform and application loaders are never unloaded.
const BUILTIN_LOADERS = new Set(["jdk/internal/loader/ClassLoaders$AppClassLoader", "jdk/internal/loader/ClassLoaders$PlatformClassLoader"]);
export function dropsWithLoader(loader: JObject | null): boolean {
  return loader !== null && !BUILTIN_LOADERS.has(loader.cls.name);
}

// Inline caches and compiled code that name an unloadable class keep it, and
// its loader, alive. They are registered here and emptied before a collection.
const pins: WeakRef<JMethod | any[] | { c: JClass | null; m: JMethod | null; p: boolean }>[] = [];
export function pin(o: JMethod | any[] | { c: JClass | null; m: JMethod | null; p: boolean }) {
  pins.push(new WeakRef(o));
}
// Returns whether there was anything to empty. With a gap, it does nothing
// within that many ms of the last time: compiled code is dropped, and a
// program that collects in a loop would compile it again each time.
let pinsReleased = -Infinity;
export function releasePins(gapMs = 0): boolean {
  const now = performance.now();
  if (now - pinsReleased < gapMs) return false;
  pinsReleased = now;
  const all = pins.splice(0);
  let any = false;
  for (const r of all) {
    const o = r.deref();
    if (!o) continue;
    any = true;
    if (o instanceof JMethod) {
      o.jit = null;
      o.hot = 0;
    } else if (Array.isArray(o)) {
      o[0] = o[1] = null;
      o[3] = false;
    } else {
      o.c = o.m = null;
      o.p = false;
    }
  }
  return any;
}

export class JClass {
  readonly name: string;
  readonly loader: JObject | null;
  readonly cf: ClassFile | null;
  superclass: JClass | null = null;
  interfaces: JClass[] = [];
  // the superclass chain from Object to this class: a class is a subclass of a
  // class c when the chain holds c at c's own depth
  display: JClass[] = [this];
  access: number;
  fields: JField[] = [];
  methods: JMethod[] = [];
  methodMap = new Map<string, JMethod>();
  instanceSlots = 0;
  ctor: ObjCtor = lazyCtor;
  statics: any[] = [];
  state = LOADED;
  initThread: JThread | null = null;
  initError: JObject | null = null;
  initWaiters: (() => void)[] = [];
  mirror: JObject | null = null;
  component: JClass | null = null;
  arrayClass: JClass | null = null;
  // descriptor char for primitive classes
  prim: string | null = null;
  hidden = false;
  // defined by a loader the VM can drop, or hidden: caches in other code must
  // not keep it alive (see pin)
  unloadable = false;
  // instances are registered for finalization: a non-empty finalize() here or
  // in a superclass
  finalizable = false;
  // members the VM added to a class it spun, which reflection does not show
  vmMembers: Set<JField | JMethod> | null = null;
  nestHost: JClass | null = null;
  // virtual dispatch cache, name+desc -> method
  vcache = new Map<string, JMethod | null>();
  // resolved constant pool entries: classes, fields, methods
  // the bytes of a class defined by a Java class loader or as hidden, kept
  // while recording for a snapshot
  bytes?: Uint8Array;
  rcp: any[] = [];
  // values of ldc constants, by constant pool index
  ldc: any[] = [];
  private supers: Set<JClass> | null = null;
  // set on the view of a class that versions of its redefined methods run with: the class it shows (src/redefine.ts)
  declare viewOf?: JClass;
  constructor(name: string, loader: JObject | null, cf: ClassFile | null, access: number) {
    this.name = name;
    this.loader = loader;
    this.cf = cf;
    this.access = access;
    this.unloadable = dropsWithLoader(loader);
  }

  // takes a new version of the class file, whose constants resolve again (src/redefine.ts)
  redefine(cf: ClassFile, bytes: Uint8Array) {
    (this as { cf: ClassFile | null }).cf = cf;
    this.rcp = [];
    this.ldc = [];
    if (this.bytes) this.bytes = bytes;
  }

  get isInterface() { return (this.access & ACC_INTERFACE) !== 0; }
  get isArray() { return this.name[0] === "["; }
  get javaName() {
    if (this.prim) return primName(this.prim);
    // hidden classes keep the "/0x..." suffix: Foo$$Lambda/0x01
    const base = this.hidden ? this.cf!.name : this.name;
    return base.replace(/\//g, ".") + this.name.slice(base.length);
  }
  get packageName() {
    const n = this.cf?.name ?? this.name;
    const i = n.lastIndexOf("/");
    return i < 0 ? "" : n.slice(0, i);
  }
  // descriptor of this class as a field type
  get desc() { return this.prim ?? (this.isArray ? this.name : `L${this.name};`); }

  toString() { return this.name; }

  // all superclasses and superinterfaces, including this class
  allSupers(): Set<JClass> {
    if (this.supers) return this.supers;
    const s = new Set<JClass>([this]);
    if (this.superclass) for (const c of this.superclass.allSupers()) s.add(c);
    for (const i of this.interfaces) for (const c of i.allSupers()) s.add(c);
    this.supers = s;
    return s;
  }

  setSuperclass(s: JClass | null) {
    this.superclass = s;
    if (s) this.display = [...s.display, this];
  }

  isSubclassOf(other: JClass): boolean {
    return this.display[other.display.length - 1] === other;
  }

  // JVMS checkcast / instanceof semantics
  isAssignableTo(t: JClass): boolean {
    if (this === t) return true;
    if (t.component === null && !t.isInterface) return this.isSubclassOf(t);
    if (this.prim || t.prim) return false;
    if (this.component) {
      if (t.component) {
        const a = this.component, b = t.component;
        if (a.prim || b.prim) return a === b;
        return a.isAssignableTo(b);
      }
      return t.name === "java/lang/Cloneable" || t.name === "java/io/Serializable";
    }
    return this.allSupers().has(t);
  }

  findField(name: string, desc?: string): JField | null {
    for (const f of this.fields) if (f.name === name && (desc === undefined || f.desc === desc)) return f;
    for (const i of this.interfaces) {
      const f = i.findField(name, desc);
      if (f) return f;
    }
    return this.superclass ? this.superclass.findField(name, desc) : null;
  }

  // JVMS 5.4.3.3 method resolution: class chain first, then interfaces
  findMethod(key: string): JMethod | null {
    for (let c: JClass | null = this; c; c = c.superclass) {
      const m = c.methodMap.get(key);
      if (m) return m;
    }
    return this.findInterfaceMethod(key);
  }

  findInterfaceMethod(key: string): JMethod | null {
    let fallback: JMethod | null = null;
    for (const c of this.allSupers()) {
      if (!c.isInterface) continue;
      const m = c.methodMap.get(key);
      if (!m || m.isPrivate || m.isStatic) continue;
      if (!m.isAbstract) return m;
      fallback ??= m;
    }
    if (this.isInterface) {
      const m = this.methodMap.get(key);
      if (m) return m;
    }
    return fallback;
  }

  // JVMS 5.4.6 method selection for invokevirtual / invokeinterface
  selectMethod(key: string): JMethod | null {
    let m = this.vcache.get(key);
    if (m !== undefined) return m;
    m = null;
    for (let c: JClass | null = this; c; c = c.superclass) {
      const d = c.methodMap.get(key);
      if (d && !d.isStatic && !d.isPrivate) { m = d; break; }
    }
    if (!m || m.isAbstract) {
      const d = this.maximallySpecific(key);
      if (d) m = d;
    }
    this.vcache.set(key, m);
    return m;
  }

  private maximallySpecific(key: string): JMethod | null {
    const found: JMethod[] = [];
    for (const c of this.allSupers()) {
      if (!c.isInterface) continue;
      const m = c.methodMap.get(key);
      if (m && !m.isAbstract && !m.isStatic && !m.isPrivate) found.push(m);
    }
    const best = found.filter((m) => !found.some((o) => o !== m && o.cls.allSupers().has(m.cls)));
    return best[0] ?? null;
  }
}

function primName(c: string) {
  switch (c) {
    case "Z": return "boolean";
    case "B": return "byte";
    case "C": return "char";
    case "S": return "short";
    case "I": return "int";
    case "J": return "long";
    case "F": return "float";
    case "D": return "double";
    case "V": return "void";
  }
  throw new Error(`not a primitive: ${c}`);
}

// Reported by Runtime.maxMemory and the per-array limit. When a maximum is
// set, a sampled live-heap check also caps the whole heap (Node with -Xmx,
// browsers that can measure it).
export let MAX_HEAP = 1 << 30;
let explicitMaxHeap = false;
export function setMaxHeap(bytes: number) {
  MAX_HEAP = Math.min(bytes, 1 << 30);
  explicitMaxHeap = true;
}
export function hasMaxHeap() { return explicitMaxHeap; }
interface AllocationCheck {
  cap: number; step: number; allocated: number; baseline: number; enabled: boolean; over: boolean;
  usage: () => number; gc?: () => void;
  // no gc(): the engine frees garbage between tasks, see lazyOver
  lazy: boolean;
}
const alloc: { check: AllocationCheck | null } = { check: null };
export function setAllocationCheck(cap: number, usage: () => number, o: { gc?: () => void; lazy?: boolean } = {}) {
  alloc.check = { cap, step: Math.min(cap, Math.max(4 << 20, cap / 16)), allocated: 0, baseline: 0, enabled: false, over: false, usage, gc: o.gc, lazy: !!o.lazy };
}
export function clearAllocationCheck() { alloc.check = null; }
// Lets go of what each VM holds for the program's sake (soft referents, caches
// of unloadable classes) before an OutOfMemoryError; true when there was any.
const reclaimers = new Set<() => boolean>();
export function addReclaim(f: () => boolean) { reclaimers.add(f); }
export function removeReclaim(f: () => boolean) { reclaimers.delete(f); }
function reclaim(): boolean {
  let any = false;
  for (const f of reclaimers) if (f()) any = true;
  return any;
}
// The collector java-web calls: its own wrapper, else the host's gc. A host's
// globalThis.gc is never replaced.
let vmGc: (() => void) | undefined;
export function setGc(f: () => void) { vmGc = f; }
export function collector(): (() => void) | undefined { return vmGc ?? (globalThis as { gc?: () => void }).gc; }
// An allocation that cannot succeed still collects first, as HotSpot does, so
// the program sees soft references cleared and unloaded classes gone.
function collectBeforeGivingUp() {
  if (reclaim()) (alloc.check?.gc ?? collector())?.();
}
// A JObject made while a collection hands a finalizable object to its Finalizer:
// it is not an allocation that can fail.
export function wrapperOver(cls: JClass, st: JObject): JObject {
  const check = alloc.check;
  const was = check?.enabled;
  if (check) check.enabled = false;
  try {
    const o = new (ensureCtor(cls))(cls);
    (o as unknown as { st: JObject }).st = st;
    return o;
  } finally {
    if (check) check.enabled = was!;
  }
}
// Java heap bytes still free under the cap, measured as the cap is.
export function freeHeap(): number {
  const check = alloc.check;
  return check?.enabled ? MAX_HEAP - (check.usage() - check.baseline) : MAX_HEAP;
}
export function resetAllocationCheck() {
  if (!alloc.check) return;
  alloc.check.baseline = alloc.check.usage();
  alloc.check.allocated = 0;
  alloc.check.enabled = true;
}

// Browsers have no gc(). Arrays the program dropped keep counting until the
// engine collects them and runs their finalizers, which happens between tasks.
// Over the cap, an allocation of throwaway buffer size nudges the engine to
// collect, and the VM pauses its threads like a collection would. The error
// comes when the usage is still over after finalizers have stopped running
// for QUIET_MS, or after GIVE_UP_MS in any case.
export const sched: { thread: { slice: number } | null; yieldNow: boolean; pause: boolean } = { thread: null, yieldNow: false, pause: false };
const NUDGE = 256 << 20, QUIET_MS = 100, GIVE_UP_MS = 1000;
let overSince = 0, nudgedAt = 0, lastFinalizedAt = 0;
// the scheduler returned to the event loop
export function noteYield() {
  sched.yieldNow = false;
  sched.pause = false;
}
let registry: FinalizationRegistry<number> | null = null;
function finalizers() {
  return registry ??= new FinalizationRegistry<number>((bytes) => {
    tracked -= bytes;
    lastFinalizedAt = performance.now();
  });
}

function nudge(now: number) {
  nudgedAt = now;
  try {
    new ArrayBuffer(NUDGE);
  } catch {}
}

function lazyOver(check: AllocationCheck) {
  const now = performance.now();
  if (!check.over) {
    check.over = true;
    overSince = lastFinalizedAt = now;
    nudge(now);
  } else {
    const quiet = now - Math.max(lastFinalizedAt, nudgedAt) >= QUIET_MS;
    if (quiet || now - overSince >= GIVE_UP_MS) {
      check.over = false;
      throw new PendingThrow("java/lang/OutOfMemoryError", "Java heap space");
    }
    if (now - nudgedAt >= QUIET_MS) nudge(now);
  }
  sched.yieldNow = sched.pause = true;
  if (sched.thread) sched.thread.slice = 0;
  check.allocated = check.step - 1;
}

function allocated(bytes: number) {
  const check = alloc.check;
  if (!check?.enabled || bytes <= 0) return;
  check.allocated += bytes;
  if (check.allocated < (check.gc || check.lazy ? check.step : check.cap)) return;
  check.allocated = 0;
  if (check.usage() - check.baseline > check.cap) check.gc?.();
  let over = check.usage() - check.baseline > check.cap;
  // soft references and unloadable classes go before an OutOfMemoryError, as in HotSpot
  if (over && reclaim() && check.gc) {
    check.gc();
    over = check.usage() - check.baseline > check.cap;
  }
  if (!over) {
    check.over = false;
    return;
  }
  if (check.lazy) return lazyOver(check);
  // node frees array buffers after a collection, not during it, so one reading
  // over the cap can still count garbage: throw on the second in a row
  if (check.over) {
    check.over = false;
    throw new PendingThrow("java/lang/OutOfMemoryError", "Java heap space");
  }
  check.over = true;
}
const ELEM_SIZE: Record<string, number> = { Z: 1, B: 1, C: 2, S: 2, I: 4, F: 4, J: 8, D: 8, L: 4 };

// V8 gives a typed array over 64 bytes its own malloc'd store, about ten
// times slower than a view. Mid-sized arrays are views into shared slabs;
// a slab lives while any of its arrays does, so the range stays small.
const SLAB = 16 << 10, SLAB_MIN = 65, SLAB_MAX = 2048;
let slab = new ArrayBuffer(SLAB), slabTop = 0;

function store(bytes: number): [ArrayBuffer, number] | null {
  if (bytes < SLAB_MIN || bytes > SLAB_MAX) return null;
  if (slabTop + bytes > SLAB) {
    slab = new ArrayBuffer(SLAB);
    slabTop = 0;
  }
  const off = slabTop;
  slabTop = (off + bytes + 7) & ~7;
  return [slab, off];
}

// A literal takes a fifth of the time of new Array(n).fill(null), and unlike an
// array grown by push it has no spare room.
function nulls(n: number): null[] {
  switch (n) {
    case 0: return [];
    case 1: return [null];
    case 2: return [null, null];
    case 3: return [null, null, null];
    case 4: return [null, null, null, null];
    case 5: return [null, null, null, null, null];
    case 6: return [null, null, null, null, null, null];
    case 7: return [null, null, null, null, null, null, null];
    case 8: return [null, null, null, null, null, null, null, null];
    default: return new Array(n).fill(null);
  }
}

export function newArrayData(elem: string, n: number): ArrayData {
  if (n > 0x7ffffffd) throw new PendingThrow("java/lang/OutOfMemoryError", "Requested array size exceeds VM limit");
  const bytes = n * ELEM_SIZE[elem];
  if (bytes > MAX_HEAP) {
    collectBeforeGivingUp();
    throw new PendingThrow("java/lang/OutOfMemoryError", "Java heap space");
  }
  const at = elem === "L" ? null : store(bytes);
  try {
    switch (elem) {
      case "Z": case "B": return at ? new Int8Array(at[0], at[1], n) : new Int8Array(n);
      case "C": return at ? new Uint16Array(at[0], at[1], n) : new Uint16Array(n);
      case "S": return at ? new Int16Array(at[0], at[1], n) : new Int16Array(n);
      case "I": return at ? new Int32Array(at[0], at[1], n) : new Int32Array(n);
      case "J": return at ? new BigInt64Array(at[0], at[1], n) : new BigInt64Array(n);
      case "F": return at ? new Float32Array(at[0], at[1], n) : new Float32Array(n);
      case "D": return at ? new Float64Array(at[0], at[1], n) : new Float64Array(n);
      default: return nulls(n);
    }
  } catch (e) {
    // the JS engine's own size limits, below MAX_HEAP for object arrays
    if (e instanceof RangeError) {
      collectBeforeGivingUp();
      throw new PendingThrow("java/lang/OutOfMemoryError", "Java heap space");
    }
    throw e;
  }
}
