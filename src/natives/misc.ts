// jdk.internal.misc (Unsafe, VM, CDS, Signal), system properties and other
// low-level natives.

import { ARRAY_BASE_OFFSET, INITIALIZED, JArray, JClass, JMethod, JObject, STATIC_OFFSET_BASE, addField, casField, dataOf, readField, setData, swapField, writeField } from "../runtime.ts";
import { JThread, JavaThrow, PendingThrow, STATUS_PARKED, STATUS_PARKED_TIMED, STATUS_RUNNABLE } from "../thread.ts";
import type { NativeGen } from "../thread.ts";
import type { JVM } from "../jvm.ts";
import { annotationTypes } from "./invoke.ts";
import { interruptibleWait } from "./lang.ts";
import { nestHostOf } from "./reflect.ts";
import { javaFrames, jstr, nonNull, u8 } from "./util.ts";
import type { Natives } from "./util.ts";

const REF_SCALE = 4;
export const WIDTH: Record<string, number> = { Z: 1, B: 1, S: 2, C: 2, I: 4, J: 8, F: 4, D: 8 };

function indexScale(c: JClass): number {
  const p = c.component!.prim;
  return p ? WIDTH[p] : REF_SCALE;
}

// A primitive array's DataView, kept in x (unused otherwise for arrays, and
// not copied by clone).
function view(a: JArray): DataView {
  const v = dataOf(a) as DataView | undefined;
  if (v !== undefined) return v;
  const d = a.a as Int8Array;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  setData(a, dv);
  return dv;
}

// A byte[] access of another width, composed from bytes: a DataView per
// array would cost more than the short-lived arrays it serves.
const scratchBytes = new Uint8Array(8);
const scratch = new DataView(scratchBytes.buffer);

function bytesRead(a: Int8Array, p: number, k: string, le: boolean): any {
  switch (k) {
    case "S": return le ? ((a[p + 1] << 24) | ((a[p] & 255) << 16)) >> 16 : ((a[p] << 24) | ((a[p + 1] & 255) << 16)) >> 16;
    case "C": return le ? ((a[p + 1] & 255) << 8) | (a[p] & 255) : ((a[p] & 255) << 8) | (a[p + 1] & 255);
    case "I": return le
      ? (a[p + 3] << 24) | ((a[p + 2] & 255) << 16) | ((a[p + 1] & 255) << 8) | (a[p] & 255)
      : (a[p] << 24) | ((a[p + 1] & 255) << 16) | ((a[p + 2] & 255) << 8) | (a[p + 3] & 255);
    case "Z": return a[p] !== 0 ? 1 : 0;
    case "B": return a[p];
  }
  const n = k === "F" ? 4 : 8;
  for (let i = 0; i < n; i++) scratchBytes[i] = a[p + i];
  return dvRead(scratch, 0, k, le);
}

function bytesWrite(a: Int8Array, p: number, k: string, v: any, le: boolean) {
  switch (k) {
    case "S": case "C":
      a[p + (le ? 0 : 1)] = v;
      a[p + (le ? 1 : 0)] = v >> 8;
      return;
    case "I":
      if (le) { a[p] = v; a[p + 1] = v >> 8; a[p + 2] = v >> 16; a[p + 3] = v >> 24; }
      else { a[p + 3] = v; a[p + 2] = v >> 8; a[p + 1] = v >> 16; a[p] = v >> 24; }
      return;
    case "Z": case "B": a[p] = v; return;
  }
  dvWrite(scratch, 0, k, v, le);
  const n = k === "F" ? 4 : 8;
  for (let i = 0; i < n; i++) a[p + i] = scratchBytes[i];
}

// a primitive array element of another width, as the VM's byte order lays it out
function arrayRead(a: JArray, p: number, k: string, le = true): any {
  const d = a.a as Int8Array;
  return a.cls.component!.prim === "B" || a.cls.component!.prim === "Z" ? bytesRead(d, p, k, le) : dvRead(view(a), p, k, le);
}

function arrayWrite(a: JArray, p: number, k: string, v: any, le = true) {
  const d = a.a as Int8Array;
  if (a.cls.component!.prim === "B" || a.cls.component!.prim === "Z") bytesWrite(d, p, k, v, le);
  else dvWrite(view(a), p, k, v, le);
}

// native order is little-endian
function dvRead(dv: DataView, p: number, k: string, le = true): any {
  switch (k) {
    case "Z": return dv.getInt8(p) !== 0 ? 1 : 0;
    case "B": return dv.getInt8(p);
    case "S": return dv.getInt16(p, le);
    case "C": return dv.getUint16(p, le);
    case "I": return dv.getInt32(p, le);
    case "J": return dv.getBigInt64(p, le);
    case "F": return dv.getFloat32(p, le);
    case "D": return dv.getFloat64(p, le);
  }
  throw new Error(`bad kind ${k}`);
}

function dvWrite(dv: DataView, p: number, k: string, v: any, le = true) {
  switch (k) {
    case "Z": case "B": dv.setInt8(p, v); return;
    case "S": case "C": dv.setInt16(p, v, le); return;
    case "I": dv.setInt32(p, v, le); return;
    case "J": dv.setBigInt64(p, v, le); return;
    case "F": dv.setFloat32(p, v, le); return;
    case "D": dv.setFloat64(p, v, le); return;
  }
  throw new Error(`bad kind ${k}`);
}

function sameKind(elem: string, k: string) {
  return elem === k || (elem === "Z" && k === "B") || (elem === "B" && k === "Z");
}

export function unsafeGet(t: JThread, o: JObject | null, offset: bigint, k: string): any {
  const off = Number(offset);
  if (o === null) {
    if (k === "L") throw new Error("reference read from native memory");
    return dvRead(t.vm.mem.dv, off, k);
  }
  if (o instanceof JArray) {
    const elem = o.cls.component!.prim ?? "L";
    if (elem === "L") return o.a[(off - ARRAY_BASE_OFFSET) / REF_SCALE];
    if (sameKind(elem, k)) return o.a[(off - ARRAY_BASE_OFFSET) / WIDTH[elem]];
    return arrayRead(o, off - ARRAY_BASE_OFFSET, k);
  }
  if (off >= STATIC_OFFSET_BASE) {
    const c = dataOf(o);
    if (c instanceof JClass) return c.statics[off - STATIC_OFFSET_BASE];
  }
  return readField(o, off);
}

export function unsafePut(t: JThread, o: JObject | null, offset: bigint, k: string, v: any) {
  const off = Number(offset);
  if (o === null) {
    dvWrite(t.vm.mem.dv, off, k, v);
    return;
  }
  if (o instanceof JArray) {
    const elem = o.cls.component!.prim ?? "L";
    if (elem === "L") o.a[(off - ARRAY_BASE_OFFSET) / REF_SCALE] = v;
    else if (sameKind(elem, k)) (o.a as any)[(off - ARRAY_BASE_OFFSET) / WIDTH[elem]] = v;
    else arrayWrite(o, off - ARRAY_BASE_OFFSET, k, v);
    return;
  }
  const c = off >= STATIC_OFFSET_BASE ? dataOf(o) : undefined;
  if (c instanceof JClass) c.statics[off - STATIC_OFFSET_BASE] = v;
  else writeField(o, off, v);
}

// an instance field of an object, as against an array element, a static or memory
function isInstanceField(o: JObject | null, off: number): o is JObject {
  return o !== null && off < STATIC_OFFSET_BASE && !(o instanceof JArray);
}

export function unsafeCas(t: JThread, o: JObject | null, off: bigint, k: string, expect: any, v: any): any {
  const n = Number(off);
  if (isInstanceField(o, n)) return casField(o, n, expect, v);
  const cur = unsafeGet(t, o, off, k);
  if (cur === expect) unsafePut(t, o, off, k, v);
  return cur;
}

// A byte view of base+offset for bulk memory operations.
export function bytesAt(t: JThread, base: JObject | null, offset: bigint): [Uint8Array, number] {
  if (base === null) return [t.vm.mem.u8, Number(offset)];
  const ta = (base as JArray).a as Int8Array;
  return [new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength), Number(offset) - ARRAY_BASE_OFFSET];
}

export function fieldOf(t: JThread, field: JObject) {
  const vm = t.vm;
  const c = vm.classOf(vm.getField(field, "java/lang/reflect/Field", "clazz"));
  return c.fields[vm.getField(field, "java/lang/reflect/Field", "slot")];
}

const KINDS: [string, string][] = [
  ["Int", "I"], ["Reference", "L"], ["Boolean", "Z"], ["Byte", "B"], ["Short", "S"], ["Char", "C"],
  ["Long", "J"], ["Float", "F"], ["Double", "D"],
];

const unsafe: Natives = {};
const U = "jdk/internal/misc/Unsafe.";
for (const [name, k] of KINDS) {
  const desc = k === "L" ? "Ljava/lang/Object;" : k;
  for (const suffix of ["", "Volatile"]) {
    unsafe[`${U}get${name}${suffix}(Ljava/lang/Object;J)${desc}`] = (t, [, o, off]) => unsafeGet(t, o, off, k);
    unsafe[`${U}put${name}${suffix}(Ljava/lang/Object;J${desc})V`] = (t, [, o, off, v]) => unsafePut(t, o, off, k, v);
  }
}
for (const [name, k, desc] of [["Int", "I", "I"], ["Long", "J", "J"], ["Reference", "L", "Ljava/lang/Object;"]]) {
  unsafe[`${U}compareAndSet${name}(Ljava/lang/Object;J${desc}${desc})Z`] =
    (t, [, o, off, e, v]) => unsafeCas(t, o, off, k, e, v) === e;
  unsafe[`${U}compareAndExchange${name}(Ljava/lang/Object;J${desc}${desc})${desc}`] =
    (t, [, o, off, e, v]) => unsafeCas(t, o, off, k, e, v);
}

// Java methods of Unsafe that pack sub-word CAS into an aligned int; with
// slot-based field offsets that would hit the neighbouring field.
export const intrinsics: Natives = {
  [`${U}compareAndExchangeByte(Ljava/lang/Object;JBB)B`]: (t, [, o, off, e, v]) => unsafeCas(t, o, off, "B", e, v),
  [`${U}compareAndExchangeShort(Ljava/lang/Object;JSS)S`]: (t, [, o, off, e, v]) => unsafeCas(t, o, off, "S", e, v),
  // an arena clears each block it allocates with a loop over longs, in whole ones
  "jdk/internal/foreign/SegmentFactories.initNativeMemory(JJ)V": (t, [address, size]) => {
    const at = Number(address);
    t.vm.mem.u8.fill(0, at, at + Math.ceil(Number(size) / 8) * 8);
  },
  // as bytecode, each append of a StringBuilder compares BigInts
  "java/lang/AbstractStringBuilder.needsNewBuffer([BBIB)Z": (_t, [value, coder, n, newCoder]) => coder !== newCoder || n < 0 || n * (1 << newCoder) > value.a.length,
  // as bytecode, they go through the BigInt of the value's bits
  "java/lang/Math.abs(D)D": (_t, [v]) => Math.abs(v),
  "java/lang/Math.abs(F)F": (_t, [v]) => Math.abs(v),
};

// The ordered accessors and read-modify-write methods that Unsafe builds from
// the volatile ones, as natives like HotSpot's intrinsics: Java threads here
// never interleave inside a native, so each is a plain read and write.
for (const [name, k] of KINDS) {
  const desc = k === "L" ? "Ljava/lang/Object;" : k;
  for (const suffix of ["Acquire", "Opaque"]) intrinsics[`${U}get${name}${suffix}(Ljava/lang/Object;J)${desc}`] = (t, [, o, off]) => unsafeGet(t, o, off, k);
  for (const suffix of ["Release", "Opaque"]) intrinsics[`${U}put${name}${suffix}(Ljava/lang/Object;J${desc})V`] = (t, [, o, off, v]) => unsafePut(t, o, off, k, v);
}
for (const [name, k, desc] of [["Int", "I", "I"], ["Long", "J", "J"], ["Reference", "L", "Ljava/lang/Object;"]]) {
  for (const suffix of ["Plain", "Acquire", "Release", ""]) {
    intrinsics[`${U}weakCompareAndSet${name}${suffix}(Ljava/lang/Object;J${desc}${desc})Z`] =
      (t, [, o, off, e, v]) => unsafeCas(t, o, off, k, e, v) === e;
  }
  for (const suffix of ["Acquire", "Release"]) {
    intrinsics[`${U}compareAndExchange${name}${suffix}(Ljava/lang/Object;J${desc}${desc})${desc}`] =
      (t, [, o, off, e, v]) => unsafeCas(t, o, off, k, e, v);
  }
  for (const suffix of ["", "Acquire", "Release"]) {
    intrinsics[`${U}getAndSet${name}${suffix}(Ljava/lang/Object;J${desc})${desc}`] = (t, [, o, off, x]) => unsafeSwap(t, o, off, k, x);
    if (k === "L") continue;
    intrinsics[`${U}getAndAdd${name}${suffix}(Ljava/lang/Object;J${desc})${desc}`] = (t, [, o, off, d]) => unsafeAdd(t, o, off, k, d);
  }
}

// The float and double ones work on the value's bits as an int or a long in the
// JDK, which a field or array of numbers does not hold.
for (const [name, k] of [["Float", "F"], ["Double", "D"]]) {
  // the old value; the new one is stored when the old one has the bits of e
  const cas = (t: JThread, o: JObject | null, off: bigint, e: number, v: number): number => {
    const old = unsafeGet(t, o, off, k);
    if (Object.is(old, e)) unsafePut(t, o, off, k, v);
    return old;
  };
  for (const method of ["compareAndSet", "weakCompareAndSet"]) {
    for (const suffix of method === "compareAndSet" ? [""] : ["", "Plain", "Acquire", "Release"]) {
      intrinsics[`${U}${method}${name}${suffix}(Ljava/lang/Object;J${k}${k})Z`] = (t, [, o, off, e, v]) => Object.is(cas(t, o, off, e, v), e);
    }
  }
  for (const suffix of ["", "Acquire", "Release"]) {
    intrinsics[`${U}compareAndExchange${name}${suffix}(Ljava/lang/Object;J${k}${k})${k}`] = (t, [, o, off, e, v]) => cas(t, o, off, e, v);
    intrinsics[`${U}getAndSet${name}${suffix}(Ljava/lang/Object;J${k})${k}`] = (t, [, o, off, x]) => unsafeSwap(t, o, off, k, x);
    intrinsics[`${U}getAndAdd${name}${suffix}(Ljava/lang/Object;J${k})${k}`] = (t, [, o, off, d]) => {
      const old = unsafeGet(t, o, off, k);
      unsafePut(t, o, off, k, k === "F" ? Math.fround(old + d) : old + d);
      return old;
    };
  }
}

export function unsafeSwap(t: JThread, o: JObject | null, off: bigint, k: string, x: any): any {
  const n = Number(off);
  if (isInstanceField(o, n)) return swapField(o, n, x);
  const old = unsafeGet(t, o, off, k);
  unsafePut(t, o, off, k, x);
  return old;
}

export function unsafeAdd(t: JThread, o: JObject | null, off: bigint, k: string, d: any): any {
  const n = Number(off);
  if (isInstanceField(o, n)) return addField(o, n, d, k === "J");
  const old = unsafeGet(t, o, off, k);
  unsafePut(t, o, off, k, k === "I" ? (old + d) | 0 : BigInt.asIntN(64, old + d));
  return old;
}

// Unaligned access, intrinsics in HotSpot too: one native-order read or write
// instead of the Java version's byte-by-byte assembly.
// a primitive array access that the element-indexed path cannot do
function unaligned(o: JObject | null, off: number, k: string): o is JArray {
  if (!(o instanceof JArray)) return false;
  const elem = o.cls.component!.prim;
  return !!elem && !(sameKind(elem, k) && (off - ARRAY_BASE_OFFSET) % WIDTH[k] === 0);
}
// Unsafe.convEndian, through a shared scratch view: a VM runs its Java
// threads on one JS thread and this never yields, so calls cannot interleave.
const swapView = new DataView(new ArrayBuffer(8));
function convEndian(k: string, v: any, bigEndian: boolean): any {
  if (!bigEndian) return v;
  dvWrite(swapView, 0, k, v);
  return dvRead(swapView, 0, k, false);
}
export function unalignedGet(t: JThread, o: JObject | null, offset: bigint, k: string, bigEndian: boolean): any {
  const off = Number(offset);
  if (unaligned(o, off, k)) return arrayRead(o, off - ARRAY_BASE_OFFSET, k, !bigEndian);
  return convEndian(k, unsafeGet(t, o, offset, k), bigEndian);
}
export function unalignedPut(t: JThread, o: JObject | null, offset: bigint, k: string, v: any, bigEndian: boolean) {
  const off = Number(offset);
  if (unaligned(o, off, k)) arrayWrite(o, off - ARRAY_BASE_OFFSET, k, v, !bigEndian);
  else unsafePut(t, o, offset, k, convEndian(k, v, bigEndian));
}
for (const [name, k] of [["Long", "J"], ["Int", "I"], ["Short", "S"], ["Char", "C"]]) {
  intrinsics[`${U}get${name}Unaligned(Ljava/lang/Object;J)${k}`] = (t, [, o, off]) => unalignedGet(t, o, off, k, false);
  intrinsics[`${U}get${name}Unaligned(Ljava/lang/Object;JZ)${k}`] = (t, [, o, off, be]) => unalignedGet(t, o, off, k, be !== 0);
  intrinsics[`${U}put${name}Unaligned(Ljava/lang/Object;J${k})V`] = (t, [, o, off, v]) => unalignedPut(t, o, off, k, v, false);
  intrinsics[`${U}put${name}Unaligned(Ljava/lang/Object;J${k}Z)V`] = (t, [, o, off, v, be]) => unalignedPut(t, o, off, k, v, be !== 0);
}

function* park(t: JThread, absolute: boolean, time: bigint): NativeGen {
  if (t.parkPermit) {
    t.parkPermit = false;
    return;
  }
  if (t.interrupted) return;
  let ms: number | null = null;
  if (absolute) ms = Number(time) - Date.now();
  else if (time > 0n) ms = Number(time) / 1e6;
  if (ms !== null && ms <= 0) return;
  t.vm.state.set(`parked:${t.id}`, true);
  setStatus(t, ms === null ? STATUS_PARKED : STATUS_PARKED_TIMED);
  yield t.block(interruptibleWait(t, ms));
  t.vm.state.delete(`parked:${t.id}`);
  setStatus(t, STATUS_RUNNABLE);
  t.parkPermit = false;
}

function setStatus(t: JThread, s: number) {
  if (!t.obj) return;
  const holder = t.vm.getField(t.obj, "java/lang/Thread", "holder");
  if (holder) t.vm.setField(holder, "java/lang/Thread$FieldHolder", "threadStatus", s);
}

Object.assign(unsafe, {
  [`${U}park(ZJ)V`]: (t: JThread, [, abs, time]: any[]) => {
    // park() checks again: another thread can run, and unpark this one, before the generator starts
    if (!t.parkPermit) return park(t, abs === 1, time);
    t.parkPermit = false;
  },
  [`${U}unpark(Ljava/lang/Object;)V`]: (t: JThread, [, obj]: any[]) => {
    const jt = obj ? (dataOf(obj) as JThread | undefined) : undefined;
    if (!(jt instanceof JThread)) return;
    jt.parkPermit = true;
    if (t.vm.state.get(`parked:${jt.id}`)) jt.wake?.();
  },
  [`${U}fullFence()V`]: () => undefined,
  [`${U}allocateMemory0(J)J`]: (t: JThread, [, n]: any[]) => BigInt(t.vm.mem.malloc(Number(n))),
  [`${U}reallocateMemory0(JJ)J`]: (t: JThread, [, a, n]: any[]) => BigInt(t.vm.mem.realloc(Number(a), Number(n))),
  [`${U}freeMemory0(J)V`]: (t: JThread, [, a]: any[]) => t.vm.mem.freeBlock(Number(a)),
  [`${U}setMemory0(Ljava/lang/Object;JJB)V`]: (t: JThread, [, o, off, n, b]: any[]) => {
    const [bytes, p] = bytesAt(t, o, off);
    bytes.fill(b & 0xff, p, p + Number(n));
  },
  [`${U}copyMemory0(Ljava/lang/Object;JLjava/lang/Object;JJ)V`]: (t: JThread, [, so, soff, d, doff, n]: any[]) => {
    const [src, sp] = bytesAt(t, so, soff);
    const [dst, dp] = bytesAt(t, d, doff);
    dst.set(src.subarray(sp, sp + Number(n)), dp);
  },
  [`${U}copySwapMemory0(Ljava/lang/Object;JLjava/lang/Object;JJJ)V`]: (t: JThread, [, so, soff, d, doff, n, size]: any[]) => {
    const [src, sp] = bytesAt(t, so, soff);
    const [dst, dp] = bytesAt(t, d, doff);
    const e = Number(size), len = Number(n);
    const tmp = src.slice(sp, sp + len);
    for (let i = 0; i < len; i += e) for (let j = 0; j < e; j++) dst[dp + i + j] = tmp[i + e - 1 - j];
  },
  [`${U}objectFieldOffset0(Ljava/lang/reflect/Field;)J`]: (t: JThread, [, f]: any[]) => BigInt(fieldOf(t, f).slot),
  [`${U}objectFieldOffset1(Ljava/lang/Class;Ljava/lang/String;)J`]: (t: JThread, [, c, name]: any[]) => {
    const n = t.vm.jsString(name);
    const f = t.vm.classOf(c).findField(n);
    if (!f || f.isStatic) throw new PendingThrow("java/lang/InternalError", n);
    return BigInt(f.slot);
  },
  [`${U}staticFieldOffset0(Ljava/lang/reflect/Field;)J`]: (t: JThread, [, f]: any[]) => BigInt(STATIC_OFFSET_BASE + fieldOf(t, f).slot),
  [`${U}staticFieldBase0(Ljava/lang/reflect/Field;)Ljava/lang/Object;`]: (t: JThread, [, f]: any[]) => t.vm.mirror(fieldOf(t, f).cls),
  [`${U}shouldBeInitialized0(Ljava/lang/Class;)Z`]: (t: JThread, [, c]: any[]) => t.vm.classOf(c).state !== INITIALIZED,
  [`${U}ensureClassInitialized0(Ljava/lang/Class;)V`]: (t: JThread, [, c]: any[]) =>
    t.vm.classOf(c).state === INITIALIZED ? undefined : t.vm.initGen(t, t.vm.classOf(c)),
  [`${U}arrayBaseOffset0(Ljava/lang/Class;)I`]: () => ARRAY_BASE_OFFSET,
  [`${U}arrayIndexScale0(Ljava/lang/Class;)I`]: (t: JThread, [, c]: any[]) => indexScale(t.vm.classOf(c)),
  [`${U}getLoadAverage0([DI)I`]: (_t, [, a, n]) => {
    // the host's 1, 5 and 15 minute averages under Node; none in a browser
    const load: number[] | undefined = (globalThis as any).process?.getBuiltinModule?.("node:os")?.loadavg();
    if (!load || process.platform === "win32") return -1;
    const count = Math.min(n, 3, (a as JArray).a.length);
    for (let i = 0; i < count; i++) (a as JArray).a[i] = load[i];
    return count;
  },
  [`${U}getUncompressedObject(J)Ljava/lang/Object;`]: () => null,
  [`${U}throwException(Ljava/lang/Throwable;)V`]: (_t: JThread, [, e]: any[]) => { throw new JavaThrow(nonNull(e)); },
  [`${U}allocateInstance(Ljava/lang/Class;)Ljava/lang/Object;`]: (t: JThread, [, m]: any[]) => {
    const c = t.vm.classOf(m);
    if (c.isInterface || c.access & 0x0400 || c.prim || c.component) {
      throw new PendingThrow("java/lang/InstantiationException", c.javaName);
    }
    if (c.state === INITIALIZED) return t.vm.newObject(c);
    return (function* (): NativeGen {
      yield* t.vm.initGen(t, c);
      return t.vm.newObject(c);
    })();
  },
  [`${U}defineClass0(Ljava/lang/String;[BIILjava/lang/ClassLoader;Ljava/security/ProtectionDomain;)Ljava/lang/Class;`]:
    function* (t: JThread, [, name, b, off, len, loader, pd]: any[]): NativeGen {
      const bytes = u8(b, off, len).slice();
      const c = yield* t.vm.defineClassGen(t, loader, bytes, name ? jstr(t, name)!.replace(/\./g, "/") : null, pd);
      return t.vm.mirror(c);
    },
  [`${U}writeback0(J)V`]: () => undefined,
  [`${U}writebackPreSync0()V`]: () => undefined,
  [`${U}writebackPostSync0()V`]: () => undefined,
});

const SIGNALS: Record<string, number> = { HUP: 1, INT: 2, QUIT: 3, KILL: 9, USR1: 10, USR2: 12, PIPE: 13, ALRM: 14, TERM: 15 };

export function platformProperties(vm: JVM): (string | null)[] {
  const p = vm.props;
  const cwd = vm.opts.cwd ?? "/";
  return [
    null, "en", null, null, // display country, language, script, variant
    "/", // file.separator
    null, "en", null, null, // format country, language, script, variant
    null, null, null, // ftp
    null, null, null, // http
    null, null, // https
    p.get("java.io.tmpdir") ?? "/tmp",
    "\n",
    "UTF-8", // native.encoding
    "javascript", "Linux", vm.opts.osVersion ?? "6.0",
    ":",
    null, null, null, // socks
    "UTF-8", "UTF-8", "UTF-8", // stderr, stdin, stdout encoding
    null, "64", "little", null, "UnicodeLittle",
    "UTF-8", // sun.jnu.encoding
    "unknown",
    cwd, p.get("user.home") ?? "/files", p.get("user.name") ?? "user",
  ];
}

export function vmProperties(vm: JVM): string[] {
  const props = new Map<string, string>([
    ["java.home", vm.opts.javaHome],
    ["java.class.path", (vm.opts.classpath ?? []).join(":")],
    ["java.library.path", ""],
    ["sun.boot.library.path", `${vm.opts.javaHome}/lib`],
    ["java.vm.specification.name", "Java Virtual Machine Specification"],
    ["java.vm.specification.vendor", "Oracle Corporation"],
    ["java.vm.specification.version", "25"],
    ["java.vm.name", "java-web"],
    ["java.vm.vendor", "java-web"],
    ["java.vm.version", "25"],
    ["java.vm.info", "interpreted mode"],
    ["jdk.debug", "release"],
    ["jdk.image.map.all", "false"],
    ["jdk.image.use.jvm.map", "false"],
    ["sun.java.launcher", "SUN_STANDARD"],
    ["sun.nio.MaxDirectMemorySize", "-1"],
    ["sun.nio.PageAlignDirectMemory", "false"],
    // the ABI java.lang.foreign lays out calls for; there is no native one here
    ["jdk.internal.foreign.CABI", "SYS_V"],
    // text layout through the JNI shaper; the default one calls HarfBuzz through java.lang.foreign
    ["sun.font.layout.ffm", "false"],
  ]);
  for (const [k, v] of vm.props) props.set(k, v);
  return [...props].flat();
}

// The Linux x64 JDK's lib/*.so, by the names System.loadLibrary takes
const jdkLibraries = new Set([
  "attach", "awt", "awt_headless", "awt_xawt", "dt_socket", "extnet", "fontmanager", "freetype", "instrument", "j2gss",
  "j2pcsc", "j2pkcs11", "jaas", "java", "javajpeg", "jawt", "jdwp", "jimage", "jli", "jsig", "jsound", "jsvml", "lcms",
  "management", "management_agent", "management_ext", "mlib_image", "net", "nio", "prefs", "rmi", "saproc", "sctp",
  "simdsort", "splashscreen", "syslookup", "verify", "zip",
]);

// The frames HotSpot ignores (Method::is_ignored_by_security_stack_walk):
// Method.invoke, method accessors, and compiled lambda forms. Other hidden
// classes count: reflection calls a caller-sensitive method through an
// invoker injected into the caller's package.
const lambdaForms = new WeakMap<JMethod, boolean>();
function isLambdaForm(m: JMethod): boolean {
  let f = lambdaForms.get(m);
  if (f === undefined) {
    f = annotationTypes(m.cls, m.attrs.get("RuntimeVisibleAnnotations")).includes("Ljava/lang/invoke/LambdaForm$Compiled;");
    lambdaForms.set(m, f);
  }
  return f;
}

function callerClass(t: JThread): JObject | null {
  const accessor = t.vm.loadBoot("jdk/internal/reflect/MethodAccessorImpl");
  let skip = 1;
  for (const { m } of javaFrames(t)) {
    if (skip > 0) { skip--; continue; }
    if (isLambdaForm(m)) continue;
    if (m.cls.name === "java/lang/reflect/Method" && m.name === "invoke") continue;
    if (accessor && m.cls.isSubclassOf(accessor)) continue;
    return t.vm.mirror(m.cls);
  }
  return null;
}

// Perf counters get a plain heap buffer nobody else reads.
function* perfBuffer(t: JThread, size: number): NativeGen {
  const bb = t.vm.loadBoot("java/nio/ByteBuffer")!;
  if (bb.state !== INITIALIZED) yield* t.vm.initGen(t, bb);
  return yield t.call(bb.methodMap.get("allocate(I)Ljava/nio/ByteBuffer;")!, size);
}

// Nanoseconds since the epoch, finer than Date.now(). The performance clock
// does not follow changes to the system clock, so it is used only while the
// two agree.
function wallNanos(): bigint {
  const ms = Date.now();
  const t = performance.timeOrigin + performance.now();
  if (Math.abs(t - ms) > 2) return BigInt(ms) * 1_000_000n;
  const whole = Math.floor(t);
  return BigInt(whole) * 1_000_000n + BigInt(Math.round((t - whole) * 1e6));
}

let nextStub = 0x1000n;
function stubId(): bigint {
  return (nextStub += 16n);
}

export const natives: Natives = {
  ...unsafe,
  "jdk/internal/vm/ForeignLinkerSupport.isSupported0()Z": () => 1,
  // java.lang.foreign: handles to native code can be made but not called
  // (MethodHandle.linkToNative throws), so stubs are only distinct ids
  "jdk/internal/foreign/abi/NativeEntryPoint.makeDowncallStub(Ljava/lang/invoke/MethodType;Ljdk/internal/foreign/abi/ABIDescriptor;[Ljdk/internal/foreign/abi/VMStorage;[Ljdk/internal/foreign/abi/VMStorage;ZIZ)J": () => stubId(),
  "jdk/internal/foreign/abi/NativeEntryPoint.freeDowncallStub0(J)Z": () => 1,
  "jdk/internal/foreign/abi/NativeEntryPoint.registerNatives()V": () => undefined,
  "jdk/internal/foreign/abi/UpcallLinker.makeUpcallStub(Ljava/lang/invoke/MethodHandle;Ljdk/internal/foreign/abi/ABIDescriptor;Ljdk/internal/foreign/abi/UpcallLinker$CallRegs;ZJ)J": () => stubId(),
  "jdk/internal/foreign/abi/UpcallLinker.registerNatives()V": () => undefined,
  "jdk/internal/foreign/abi/UpcallStubs.freeUpcallStub0(J)Z": () => 1,
  "jdk/internal/foreign/abi/UpcallStubs.registerNatives()V": () => undefined,
  // no native library can be opened
  "jdk/internal/loader/RawNativeLibraries.load0(Ljdk/internal/loader/RawNativeLibraries$RawNativeLibraryImpl;Ljava/lang/String;)Z": () => 0,
  "jdk/internal/loader/RawNativeLibraries.unload0(Ljava/lang/String;J)V": () => undefined,
  "jdk/internal/perf/Perf.createLong(Ljava/lang/String;IIJ)Ljava/nio/ByteBuffer;": (t) => perfBuffer(t, 8),
  "jdk/internal/perf/Perf.createByteArray(Ljava/lang/String;II[BI)Ljava/nio/ByteBuffer;": (t, [, , , , , max]) => perfBuffer(t, max),
  "jdk/internal/jimage/NativeImageBuffer.getNativeMap(Ljava/lang/String;)Ljava/nio/ByteBuffer;": () => null,
  "jdk/internal/perf/Perf.highResCounter()J": () => BigInt(Math.round(performance.now() * 1e6)),
  "jdk/internal/perf/Perf.highResFrequency()J": () => 1_000_000_000n,
  "jdk/internal/misc/VM.initialize()V": () => undefined,
  "jdk/internal/misc/PreviewFeatures.isPreviewEnabled()Z": (t) => (t.vm.opts.enablePreview ? 1 : 0),
  "jdk/internal/misc/VM.latestUserDefinedLoader0()Ljava/lang/ClassLoader;": (t) => {
    for (const { m } of javaFrames(t)) if (m.cls.loader) return m.cls.loader;
    return null;
  },
  "jdk/internal/misc/VM.getuid()J": () => 1000n,
  "jdk/internal/misc/VM.geteuid()J": () => 1000n,
  "jdk/internal/misc/VM.getgid()J": () => 1000n,
  "jdk/internal/misc/VM.getegid()J": () => 1000n,
  "jdk/internal/misc/VM.getNanoTimeAdjustment(J)J": (_t, [offset]) => {
    // whole seconds within 2^32 of the offset, as HotSpot checks
    const now = wallNanos();
    const diff = BigInt.asIntN(64, now / 1_000_000_000n - offset);
    return diff >= 1n << 32n || diff <= -(1n << 32n) ? -1n : diff * 1_000_000_000n + now % 1_000_000_000n;
  },
  "jdk/internal/misc/VM.getRuntimeArguments()[Ljava/lang/String;": (t) => t.vm.newObjectArray("java/lang/String", []),

  "jdk/internal/misc/CDS.getCDSConfigStatus()I": () => 0,
  "jdk/internal/misc/CDS.logLambdaFormInvoker(Ljava/lang/String;)V": () => undefined,
  "jdk/internal/misc/CDS.initializeFromArchive(Ljava/lang/Class;)V": () => undefined,
  "jdk/internal/misc/CDS.defineArchivedModules(Ljava/lang/ClassLoader;Ljava/lang/ClassLoader;)V": () => undefined,
  "jdk/internal/misc/CDS.getRandomSeedForDumping()J": () => 0n,
  "jdk/internal/misc/CDS.dumpClassList(Ljava/lang/String;)V": () => undefined,
  "jdk/internal/misc/CDS.dumpDynamicArchive(Ljava/lang/String;)V": () => undefined,
  "jdk/internal/misc/CDS.needsClassInitBarrier0(Ljava/lang/Class;)Z": () => 0,

  "jdk/internal/misc/Signal.findSignal0(Ljava/lang/String;)I": (t, [n]) => SIGNALS[t.vm.jsString(n)] ?? -1,
  "jdk/internal/misc/Signal.handle0(IJ)J": () => 0n,
  "jdk/internal/misc/Signal.raise0(I)V": () => undefined,

  "jdk/internal/util/SystemProps$Raw.platformProperties()[Ljava/lang/String;": (t) =>
    t.vm.newObjectArray("java/lang/String", platformProperties(t.vm).map((s) => (s === null ? null : t.vm.str(s)))),
  "jdk/internal/util/SystemProps$Raw.vmProperties()[Ljava/lang/String;": (t) =>
    t.vm.newObjectArray("java/lang/String", vmProperties(t.vm).map((s) => t.vm.str(s))),

  "jdk/internal/reflect/Reflection.getCallerClass()Ljava/lang/Class;": (t) => callerClass(t),
  "jdk/internal/reflect/Reflection.getClassAccessFlags(Ljava/lang/Class;)I": (t, [c]) => t.vm.classOf(c).access & 0x7fff,
  "jdk/internal/reflect/Reflection.areNestMates(Ljava/lang/Class;Ljava/lang/Class;)Z": function* (t, [a, b]): NativeGen {
    return (yield* nestHostOf(t, t.vm.classOf(a))) === (yield* nestHostOf(t, t.vm.classOf(b)));
  },

  "jdk/internal/loader/BootLoader.getSystemPackageNames()[Ljava/lang/String;": (t) =>
    t.vm.newObjectArray("java/lang/String", [...t.vm.bootPackages.keys(), ...t.vm.bootAppendPackages.keys()].map((p) => t.vm.str(p))),
  "jdk/internal/loader/BootLoader.getSystemPackageLocation(Ljava/lang/String;)Ljava/lang/String;": (t, [n]) => {
    const pkg = t.vm.jsString(n);
    const mod = t.vm.bootPackages.get(pkg);
    const appended = t.vm.bootAppendPackages.get(pkg);
    return mod ? t.vm.str(`jrt:/${mod}`) : appended ? t.vm.str(appended) : null;
  },
  "jdk/internal/loader/BootLoader.setBootLoaderUnnamedModule0(Ljava/lang/Module;)V": (t, [m]) => {
    t.vm.bootUnnamedModule = m;
  },
  // JDK libraries are built in; the search finds a page's name.js on the library path
  "jdk/internal/loader/NativeLibraries.findBuiltinLib(Ljava/lang/String;)Ljava/lang/String;": (t, [n]) =>
    jdkLibraries.has(t.vm.jsString(n).replace(/^lib(.*)\.so$/, "$1")) ? n : null,
  "jdk/internal/loader/NativeLibraries.load(Ljdk/internal/loader/NativeLibraries$NativeLibraryImpl;Ljava/lang/String;ZZ)Z":
    function* (t, [impl, name]): NativeGen {
      const path = t.vm.jsString(name);
      if (path.endsWith(".js")) {
        const load = t.vm.opts.loadNativeLibrary;
        if (!load) return 0;
        const e = yield t.block(load(path).then(() => null, (e: unknown) => e ?? "failed"));
        if (e !== null) throw new PendingThrow("java/lang/UnsatisfiedLinkError", `${path}: ${e instanceof Error ? e.message : e}`);
      }
      t.vm.setField(impl, "jdk/internal/loader/NativeLibraries$NativeLibraryImpl", "handle", 1n);
      return 1;
    },
  "jdk/internal/loader/NativeLibraries.unload(Ljava/lang/String;ZJ)V": () => undefined,
  "jdk/internal/loader/NativeLibrary.findEntry0(JLjava/lang/String;)J": () => 0n,

  "jdk/internal/misc/ScopedMemoryAccess.closeScope0(Ljdk/internal/foreign/MemorySessionImpl;Ljdk/internal/misc/ScopedMemoryAccess$ScopedAccessError;)V":
    () => undefined,

  // names and values in turn, as the C environ gives them
  "java/lang/ProcessEnvironment.environ()[[B": (t) => {
    const enc = new TextEncoder();
    const bytes = (s: string) => new JArray(t.vm.primArrayClass("B"), new Int8Array(enc.encode(s).buffer));
    return t.vm.newObjectArray("[B", Object.entries(t.vm.opts.env ?? {}).flatMap(([k, v]) => [bytes(k), bytes(v)]));
  },
  "java/lang/ProcessImpl.init()V": () => undefined,
  // HotSpot's message when the OS has no way to start a process (ENOSYS)
  "java/lang/ProcessImpl.forkAndExec(I[B[B[BI[BI[B[IZ)I": () => {
    throw new PendingThrow("java/io/IOException", "error=38, Function not implemented");
  },
  "java/lang/ProcessHandleImpl.initNative()V": () => undefined,
  "java/lang/ProcessHandleImpl.getCurrentPid0()J": () => 42n,
  // the start time of a live process, -1 for one that is not: only the VM's own lives
  "java/lang/ProcessHandleImpl.isAlive0(J)J": (t, [pid]) => (pid === 42n ? BigInt(t.vm.startTime) : -1n),
  "java/lang/ProcessHandleImpl.parent0(JJ)J": () => -1n,
  "java/lang/ProcessHandleImpl$Info.initIDs()V": () => undefined,
  // The VM's own process, as a java launcher would have started it; the
  // fields of other processes stay unset, as HotSpot leaves what it cannot read.
  "java/lang/ProcessHandleImpl$Info.info0(J)V": (t, [self, pid]) => {
    if (pid !== 42n) return;
    const vm = t.vm, INFO = "java/lang/ProcessHandleImpl$Info";
    // LM_JAR and LM_MODULE in jvm.ts
    const LM_JAR = 2, LM_MODULE = 3;
    const command = `${vm.opts.javaHome}/bin/java`;
    const run = vm.launch;
    const args = !run ? [] : run.mode === LM_JAR ? ["-jar", run.what, ...run.args]
      : run.mode === LM_MODULE ? ["-m", run.what, ...run.args]
      : [...(vm.opts.classpath?.length ? ["-cp", vm.opts.classpath.join(":")] : []), run.what, ...run.args];
    vm.setField(self, INFO, "command", vm.str(command));
    vm.setField(self, INFO, "commandLine", vm.str([command, ...args].join(" ")));
    vm.setField(self, INFO, "arguments", vm.newObjectArray("java/lang/String", args.map((a) => vm.str(a))));
    vm.setField(self, INFO, "startTime", BigInt(vm.startTime));
    vm.setField(self, INFO, "user", vm.str(vm.props.get("user.name") ?? "user"));
  },
  "java/io/Console.ttyStatus()I": () => 0,
};
