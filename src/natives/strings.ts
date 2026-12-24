// StringBuilder appends and toString, String.substring and split by one char
// as natives: they are among the hottest JDK calls, and HotSpot's JIT collapses
// them. They follow AbstractStringBuilder.append, newCapacity, String.<init>
// (AbstractStringBuilder, Void), substring and split of the pinned JDK, so
// buffer growth, string coders and shared instances match.
// The jimage string reader is here too.

import { JArray, MAX_HEAP, newArrayData } from "../runtime.ts";
import type { FieldKey, JClass, JMethod, JObject, NativeFn } from "../runtime.ts";
import { PendingThrow } from "../thread.ts";
import type { JThread } from "../thread.ts";
import type { JVM } from "../jvm.ts";
import { VIEW_MIN, firstDiff } from "./arrays.ts";
import { bytecode } from "./util.ts";
import type { Natives } from "./util.ts";

const ASB = "java/lang/AbstractStringBuilder", STR = "java/lang/String";
const SOFT_MAX = 0x7fffffff - 8;

let slotVm: JVM | null = null;
let strClass: JClass, bytesClass: JClass;
let sbValue: FieldKey = "f0", sbCoder: FieldKey = "f0", sbCount: FieldKey = "f0", sbMaybeLatin1: FieldKey = "f0", strValue: FieldKey = "f0", strCoder: FieldKey = "f0", strHash: FieldKey = "f0", strHashIsZero: FieldKey = "f0";

function slots(vm: JVM) {
  if (slotVm === vm) return;
  sbValue = vm.keyOf(ASB, "value");
  sbCoder = vm.keyOf(ASB, "coder");
  sbCount = vm.keyOf(ASB, "count");
  sbMaybeLatin1 = vm.keyOf(ASB, "maybeLatin1");
  strValue = vm.keyOf(STR, "value");
  strCoder = vm.keyOf(STR, "coder");
  strHash = vm.keyOf(STR, "hash");
  strHashIsZero = vm.keyOf(STR, "hashIsZero");
  strClass = vm.loadBootOrFail(STR);
  bytesClass = vm.primArrayClass("B");
  slotVm = vm;
}

function newBytes(n: number): Int8Array {
  if (n > MAX_HEAP) throw new PendingThrow("java/lang/OutOfMemoryError", "Java heap space");
  return newArrayData("B", n) as Int8Array;
}

// AbstractStringBuilder.newCapacity(value, newCoder, minCapacity), in chars
function newCapacity(valueLength: number, newCoder: number, minCapacity: number): number {
  const minGrowth = (minCapacity << newCoder) - valueLength;
  let len = (valueLength + Math.max(minGrowth, valueLength + (2 << newCoder))) | 0;
  if (!(len > 0 && len <= SOFT_MAX)) {
    const min = (valueLength + minGrowth) | 0;
    if (min < 0) throw new PendingThrow("java/lang/OutOfMemoryError", "Required length exceeds implementation limit");
    len = min <= SOFT_MAX ? SOFT_MAX : min;
  }
  if (len === 0x7fffffff) throw new PendingThrow("java/lang/OutOfMemoryError", "Required length exceeds implementation limit");
  return len >> newCoder;
}

function inflate(src: Int8Array, srcLen: number, dst: Int8Array, dstChar: number) {
  for (let i = 0, j = dstChar * 2; i < srcLen; i++) {
    dst[j++] = src[i];
    dst[j++] = 0;
  }
}

// Room in self for len more chars of coder add: AbstractStringBuilder's
// ensureCapacitySameCoder and ensureCapacityNewCoder. Returns the value bytes.
function reserve(self: JObject, add: number, len: number): Int8Array {
  const coder = self[sbCoder] as number;
  let value = (self[sbValue] as JArray).a as Int8Array;
  const newCoder = coder | add;
  const min = ((self[sbCount] as number) + len) | 0;
  const old = value.length >> coder;
  if (newCoder === coder && min - old <= 0) return value;
  const cap = min - old > 0 ? newCapacity(value.length, newCoder, min) : old;
  if (coder === newCoder) {
    if (cap > old) {
      const grown = newBytes(cap << newCoder);
      grown.set(value);
      value = grown;
    }
  } else {
    const buf = newBytes(cap << 1);
    inflate(value, self[sbCount] as number, buf, 0);
    value = buf;
  }
  self[sbValue] = new JArray((self[sbValue] as JArray).cls, value);
  self[sbCoder] = newCoder;
  return value;
}

function appendString(t: JThread, args: any[]): JObject {
  const self: JObject = args[0], str: JObject | null = args[1];
  const vm = t.vm;
  slots(vm);
  const s = str ?? vm.intern("null");
  const sBytes = (s[strValue] as JArray).a as Int8Array;
  const sCoder = s[strCoder] as number;
  const len = sBytes.length >> sCoder;
  const value = reserve(self, sCoder, len);
  const count = self[sbCount] as number, coder = self[sbCoder] as number;
  if (sCoder === coder) value.set(sBytes, count << coder);
  else inflate(sBytes, len, value, count);
  self[sbCount] = (count + len) | 0;
  return self;
}

function appendChar(t: JThread, args: any[]): JObject {
  const self: JObject = args[0], c: number = args[1];
  slots(t.vm);
  const value = reserve(self, c > 0xff ? 1 : 0, 1);
  const count = self[sbCount] as number;
  if (self[sbCoder] === 0) value[count] = c;
  else {
    value[count * 2] = c;
    value[count * 2 + 1] = c >> 8;
  }
  self[sbCount] = count + 1;
  return self;
}

// append(int) and append(long)
function appendInteger(t: JThread, args: any[]): JObject {
  const self: JObject = args[0];
  slots(t.vm);
  const text = String(args[1] as number | bigint);
  const value = reserve(self, 0, text.length);
  const count = self[sbCount] as number;
  if (self[sbCoder] === 0) for (let i = 0; i < text.length; i++) value[count + i] = text.charCodeAt(i);
  else for (let i = 0, j = count * 2; i < text.length; i++, j += 2) {
    value[j] = text.charCodeAt(i);
    value[j + 1] = 0;
  }
  self[sbCount] = count + text.length;
  return self;
}

// String.hashCode, with its two cache fields
function stringHashCode(t: JThread, args: any[]): number {
  const self: JObject = args[0];
  slots(t.vm);
  let h = self[strHash] as number;
  if (h !== 0 || self[strHashIsZero]) return h;
  const bytes = (self[strValue] as JArray).a as Int8Array;
  if (self[strCoder] === 0) for (let i = 0; i < bytes.length; i++) h = (Math.imul(31, h) + (bytes[i] & 0xff)) | 0;
  else for (let i = 0; i < bytes.length; i += 2) h = (Math.imul(31, h) + ((bytes[i] & 0xff) | ((bytes[i + 1] & 0xff) << 8))) | 0;
  if (h === 0) self[strHashIsZero] = 1;
  else self[strHash] = h;
  return h;
}

// String is final: its class alone decides instanceof
function stringEquals(t: JThread, args: any[]): number {
  const self: JObject = args[0], other: JObject | null = args[1];
  if (self === other) return 1;
  slots(t.vm);
  if (other === null || other.cls !== strClass || other[strCoder] !== self[strCoder]) return 0;
  const x = (self[strValue] as JArray).a as Int8Array, y = (other[strValue] as JArray).a as Int8Array;
  return x.length === y.length && firstDiff(x, 0, y, 0, x.length) < 0 ? 1 : 0;
}

// The String of chars [from, to) of bytes, as StringLatin1.newString and
// StringUTF16.newString build it: "" for none, Latin-1 when the chars fit.
function slice(vm: JVM, bytes: Int8Array, coder: number, from: number, to: number): JObject {
  const n = to - from;
  if (n === 0) return vm.intern("");
  let value: Int8Array | null = null;
  if (coder === 1) {
    let i = from;
    while (i < to && bytes[i * 2 + 1] === 0) i++;
    if (i === to) {
      value = newBytes(n);
      for (let j = 0; j < n; j++) value[j] = bytes[(from + j) * 2];
      coder = 0;
    }
  }
  if (value === null) {
    const start = from << coder, size = n << coder;
    value = newBytes(size);
    if (size > 64) value.set(bytes.subarray(start, start + size));
    else for (let j = 0; j < size; j++) value[j] = bytes[start + j];
  }
  const s = vm.newObject(strClass);
  fill(vm, s, value, coder);
  return s;
}

const SUBSTRING = `${STR}.substring(II)L${STR};`;

function substring(t: JThread, args: any[]) {
  const self: JObject = args[0], begin: number = args[1], end: number = args[2];
  slots(t.vm);
  const bytes = (self[strValue] as JArray).a as Int8Array, coder = self[strCoder] as number;
  const length = bytes.length >> coder;
  // the Java method throws
  if (begin < 0 || end > length || begin > end) return bytecode(t, SUBSTRING, args);
  return begin === 0 && end === length ? self : slice(t.vm, bytes, coder, begin, end);
}

// String.split(char, int, boolean), split by a single literal char
function splitChar(t: JThread, args: any[]): JArray {
  const self: JObject = args[0], ch: number = args[1], limit: number = args[2], withDelimiters: number = args[3];
  const vm = t.vm;
  slots(vm);
  const bytes = (self[strValue] as JArray).a as Int8Array, coder = self[strCoder] as number;
  const length = bytes.length >> coder;
  const units = coder === 0 ? null : new Uint16Array(bytes.buffer, bytes.byteOffset, length);
  // indexOf(ch, off): a Latin-1 string holds no char above 0xff
  const find = (off: number) => units !== null ? scan(units, ch, off, length) : ch > 0xff ? -1 : scan(bytes, (ch << 24) >> 24, off, length);
  const parts: JObject[] = [];
  let delimiter: JObject | null = null;
  if (withDelimiters) {
    const value = newBytes(ch > 0xff ? 2 : 1);
    value[0] = ch;
    if (ch > 0xff) value[1] = ch >> 8;
    delimiter = vm.newObject(strClass);
    fill(vm, delimiter, value, ch > 0xff ? 1 : 0);
  }
  let matches = 0, off = 0;
  for (let next; (next = find(off)) >= 0; ) {
    if (limit > 0 && matches >= limit - 1) {
      // substring returns the string itself for its whole range
      parts.push(off === 0 ? self : slice(vm, bytes, coder, off, length));
      off = length;
      matches++;
      break;
    }
    parts.push(slice(vm, bytes, coder, off, next));
    if (delimiter !== null) parts.push(delimiter);
    off = next + 1;
    matches++;
  }
  if (off === 0) parts.push(self);
  else {
    if (limit <= 0 || matches < limit) parts.push(slice(vm, bytes, coder, off, length));
    if (limit === 0) while (parts.length > 0 && (parts[parts.length - 1][strValue] as JArray).a.length === 0) parts.pop();
  }
  const out = newArrayData("L", parts.length) as JObject[];
  for (let i = 0; i < out.length; i++) out[i] = parts[i];
  return new JArray(vm.arrayOf(strClass), out);
}

// String.<init>(AbstractStringBuilder, Void), the body of StringBuilder.toString
function stringFromBuilder(t: JThread, args: any[]) {
  const self: JObject = args[0], sb: JObject = args[1];
  slots(t.vm);
  const src = (sb[sbValue] as JArray).a as Int8Array;
  const count = sb[sbCount] as number;
  let coder = sb[sbCoder] as number;
  let value: Int8Array;
  if (coder === 1 && sb[sbMaybeLatin1]) {
    let i = 0;
    while (i < count && src[i * 2 + 1] === 0) i++;
    if (i === count) {
      value = newBytes(count);
      for (let j = 0; j < count; j++) value[j] = src[j * 2];
      coder = 0;
    } else value = copy(src, count << 1);
  } else value = copy(src, count << coder);
  fill(t.vm, self, value, coder);
}

function fill(vm: JVM, s: JObject, value: Int8Array, coder: number) {
  s[strValue] = new JArray(bytesClass, value);
  s[strCoder] = coder;
}

function copy(src: Int8Array, n: number): Int8Array {
  const out = newBytes(n);
  // a short loop beats making a subarray view
  if (n > 64) out.set(n === src.length ? src : src.subarray(0, n));
  else for (let i = 0; i < n; i++) out[i] = src[i];
  return out;
}

// The String that new StringBuilder().append(String)...toString() builds, for
// the JIT's fused form of that call chain. pc is where an OutOfMemoryError
// reports.
export function concatStrings(t: JThread, pc: number, parts: (JObject | null)[]): JObject {
  const vm = t.vm;
  slots(vm);
  const nul = parts.includes(null) ? vm.intern("null") : null;
  let chars = 0, coder = 0;
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i] ?? nul!;
    const c = s[strCoder] as number;
    coder |= c;
    chars += (s[strValue] as JArray).a.length >> c;
  }
  let value: Int8Array;
  try {
    value = newBytes(chars * (coder + 1));
  } catch (e) {
    if (e instanceof PendingThrow) e.pc = pc;
    throw e;
  }
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i] ?? nul!;
    const bytes = (s[strValue] as JArray).a as Int8Array;
    const c = s[strCoder] as number;
    const len = bytes.length >> c;
    if (c === coder) value.set(bytes, at << coder);
    else inflate(bytes, len, value, at);
    at += len;
  }
  const str = vm.newObject(strClass);
  fill(vm, str, value, coder);
  return str;
}

// The native join of a concat class that indy.ts spun.
export function isConcatJoin(m: JMethod): boolean {
  return m.cls.hidden && m.name === "join" && m.cls.cf!.name.endsWith("$$StringConcat");
}

// Where the arguments go in each concatenation's recipe text, by char index.
const argPositions = new WeakMap<JObject, Int32Array>();

function positions(text: Int8Array, coder: number, n: number): Int32Array {
  const pos = new Int32Array(n);
  const len = text.length >> coder;
  for (let i = 0, k = 0; i < len && k < n; i++) {
    const c = coder === 0 ? text[i] : text[i * 2] | (text[i * 2 + 1] << 8);
    if (c === 1) pos[k++] = i;
  }
  return pos;
}

// Copies text chars [from, to) into value at char index at; returns the new index.
function copyText(text: Int8Array, textCoder: number, from: number, to: number, value: Int8Array, coder: number, at: number): number {
  if (textCoder === coder) {
    for (let i = from << coder, j = at << coder, end = to << coder; i < end; i++, j++) value[j] = text[i];
  } else {
    for (let i = from, j = at * 2; i < to; i++, j += 2) {
      value[j] = text[i];
      value[j + 1] = 0;
    }
  }
  return at + to - from;
}

// The body of a string concatenation (indy.ts spinConcat): args are the
// recipe text, with \u0001 where each argument goes, the arguments, and their
// types, one letter each: Z, C, I, J as values, L as a String or null. The
// text and the arguments are written straight into the new String's bytes.
export function concatJoin(t: JThread, args: any[]): JObject {
  const vm = t.vm;
  slots(vm);
  const text = args[0] as JObject, types = ((args[args.length - 1] as JObject)[strValue] as JArray).a as Int8Array;
  const textBytes = (text[strValue] as JArray).a as Int8Array, textCoder = text[strCoder] as number;
  const n = types.length;
  let pos = argPositions.get(text);
  if (pos === undefined) argPositions.set(text, (pos = positions(textBytes, textCoder, n)));
  const pieces: (string | JObject)[] = new Array(n);
  let chars = (textBytes.length >> textCoder) - n, coder = textCoder;
  for (let i = 0; i < n; i++) {
    const v = args[i + 1];
    let p: string | JObject;
    switch (types[i]) {
      case 73: p = String(v); break; // I
      case 74: p = (v as bigint).toString(); break; // J
      case 90: p = v ? "true" : "false"; break; // Z
      case 67: p = String.fromCharCode(v); if (v > 255) coder = 1; break; // C
      default: {
        p = (v as JObject | null) ?? vm.intern("null");
        coder |= p[strCoder] as number;
        chars += (p[strValue] as JArray).a.length >> (p[strCoder] as number);
        pieces[i] = p;
        continue;
      }
    }
    chars += p.length;
    pieces[i] = p;
  }
  const value = newBytes(chars << coder);
  let at = 0, from = 0;
  for (let i = 0; i < n; i++) {
    at = copyText(textBytes, textCoder, from, pos[i], value, coder, at);
    from = pos[i] + 1;
    const p = pieces[i];
    if (typeof p === "string") {
      if (coder === 0) for (let j = 0; j < p.length; j++) value[at++] = p.charCodeAt(j);
      else for (let j = 0; j < p.length; j++, at++) {
        const c = p.charCodeAt(j);
        value[at * 2] = c;
        value[at * 2 + 1] = c >> 8;
      }
      continue;
    }
    const bytes = (p[strValue] as JArray).a as Int8Array, pc = p[strCoder] as number;
    at = copyText(bytes, pc, 0, bytes.length >> pc, value, coder, at);
  }
  copyText(textBytes, textCoder, from, textBytes.length >> textCoder, value, coder, at);
  const str = vm.newObject(strClass);
  fill(vm, str, value, coder);
  return str;
}

// ImageStringsReader.stringFromByteBuffer(buffer, offset): the modified UTF-8
// string at offset, read from the jimage's buffer. javac lists thousands of
// image locations, and the Java version gets each byte through a ByteBuffer.
function imageString(t: JThread, args: any[]): JObject {
  const vm = t.vm;
  const buf: JObject | null = args[0], offset: number = args[1];
  if (buf === null) throw new PendingThrow("java/lang/NullPointerException");
  const limit = buf[vm.keyOf("java/nio/Buffer", "limit")] as number;
  const hb = buf[vm.keyOf("java/nio/ByteBuffer", "hb")] as JArray | null;
  let bytes: ArrayLike<number>, base: number;
  if (hb) {
    bytes = hb.a as Int8Array;
    base = buf[vm.keyOf("java/nio/ByteBuffer", "offset")] as number;
  } else {
    bytes = vm.mem.u8;
    base = Number(buf[vm.keyOf("java/nio/Buffer", "address")] as bigint);
  }
  if (offset < 0) {
    throw new PendingThrow("java/lang/IndexOutOfBoundsException", `Index ${offset} out of bounds for length ${limit}`);
  }
  let end = offset, ascii = true;
  for (; end < limit && bytes[base + end] !== 0; end++) if (bytes[base + end] & 0x80) ascii = false;
  if (end === limit) throw new PendingThrow("java/lang/InternalError", "No terminating zero byte for modified UTF-8 byte sequence");
  slots(vm);
  if (ascii) {
    const value = newBytes(end - offset);
    for (let i = offset; i < end; i++) value[i - offset] = bytes[base + i];
    const s = vm.newObject(strClass);
    fill(vm, s, value, 0);
    return s;
  }
  let text = "";
  for (let i = offset; i < end; i++) {
    let ch = bytes[base + i] & 0xff;
    if (ch & 0x80) {
      let uch = ch & 0x7f, mask = 0x40;
      while (uch & mask) {
        ch = bytes[base + ++i] & 0xff;
        if ((ch & 0xc0) !== 0x80) throw new PendingThrow("java/lang/InternalError", `Bad continuation in modified UTF-8 byte sequence: ${(ch << 24) >> 24}`);
        uch = ((uch & ~mask) << 6) | (ch & 0x3f);
        mask <<= 5;
      }
      if ((uch & 0xffff) !== uch) throw new PendingThrow("java/lang/InternalError", `UTF-32 char in modified UTF-8 byte sequence: ${uch}`);
      ch = uch;
    }
    text += String.fromCharCode(ch);
  }
  return vm.str(text);
}

// StringLatin1 and StringUTF16 methods that HotSpot replaces with intrinsics.
// The callers in String and AbstractStringBuilder have checked the ranges.

const bytesOf = (a: JArray) => a.a as Int8Array;
const charsOf = (a: JArray) => a.a as Uint16Array;

// The UTF-16 units of a String's or builder's byte array. The VM allocated it, so it is aligned.
const unitsOf = (a: JArray) => new Uint16Array(bytesOf(a).buffer, bytesOf(a).byteOffset, bytesOf(a).length >> 1);

function latin1Equals(_t: JThread, [a, b]: JArray[]): number {
  const x = bytesOf(a), y = bytesOf(b);
  return x.length === y.length && firstDiff(x, 0, y, 0, x.length) < 0 ? 1 : 0;
}

function latin1CompareTo(_t: JThread, [a, b]: JArray[]): number {
  const x = bytesOf(a), y = bytesOf(b);
  const i = firstDiff(x, 0, y, 0, Math.min(x.length, y.length));
  return i < 0 ? x.length - y.length : (x[i] & 0xff) - (y[i] & 0xff);
}

function utf16CompareTo(_t: JThread, [a, b]: JArray[]): number {
  const x = unitsOf(a), y = unitsOf(b);
  const i = firstDiff(bytesOf(a), 0, bytesOf(b), 0, Math.min(x.length, y.length) * 2);
  return i < 0 ? x.length - y.length : x[i >> 1] - y[i >> 1];
}

// Index of v in a[from, max), or -1. The engine's indexOf scans many elements
// at a time, but a short loop beats the call.
function scan(a: Int8Array | Uint16Array, v: number, from: number, max: number): number {
  const near = Math.min(max, from + 32);
  for (let i = from; i < near; i++) if (a[i] === v) return i;
  if (near >= max) return -1;
  // only up to max: the rest can be long
  const i = a.subarray(near, max).indexOf(v);
  return i < 0 ? -1 : near + i;
}

// Index of the first n elements of s in a[from, count), or -1; mask takes a
// byte of s to an element of a.
function search(a: Int8Array | Uint16Array, count: number, s: Int8Array | Uint16Array, n: number, from: number, mask: number): number {
  const first = s[0] & mask, end = count - n + 1;
  for (let i = from; (i = scan(a, first, i, end)) >= 0; i++) {
    let k = 1;
    while (k < n && a[i + k] === (s[k] & mask)) k++;
    if (k === n) return i;
  }
  return -1;
}

// Copies units to bytes up to the first one above 0xff; returns how many it copied.
function compress(src: Uint16Array, sp: number, dst: Int8Array, dp: number, n: number): number {
  for (let i = 0; i < n; i++) {
    const c = src[sp + i];
    if (c > 0xff) return i;
    dst[dp + i] = c;
  }
  return n;
}

// Copies bytes, unsigned, to units.
function widen(src: Int8Array, sp: number, dst: Uint16Array, dp: number, n: number) {
  if (n >= VIEW_MIN) dst.set(new Uint8Array(src.buffer, src.byteOffset + sp, n), dp);
  else for (let i = 0; i < n; i++) dst[dp + i] = src[sp + i] & 0xff;
}

function charsToBytes(t: JThread, [src, off, n]: any[]): JArray {
  slots(t.vm);
  const out = new JArray(bytesClass, newBytes(n * 2));
  unitsOf(out).set(charsOf(src).subarray(off, off + n));
  return out;
}

// ---- UTF-8 and case ----------------------------------------------------------
// Well-formed text and the plain case mappings are done here; the Java method
// does the rest over.

// Decodes UTF-8 from src[sp, sl) into dst at dp; returns the index after the
// last unit, or -1 when a sequence is malformed or cut off.
function decodeUtf8(src: Int8Array, sp: number, sl: number, dst: Uint16Array, dp: number): number {
  while (sp < sl) {
    const b = src[sp++];
    if (b >= 0) {
      dst[dp++] = b;
      continue;
    }
    const lead = b & 0xff, more = lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3;
    if (lead < 0xc2 || lead > 0xf4 || sp + more > sl) return -1;
    let c = lead & (0x3f >> more);
    for (let i = 0; i < more; i++) {
      const next = src[sp++];
      // the continuation bytes are -128 to -65
      if (next > -65) return -1;
      c = (c << 6) | (next & 0x3f);
    }
    if (more === 3) {
      if (c < 0x10000 || c > 0x10ffff) return -1;
      dst[dp++] = 0xd7c0 + (c >> 10);
      dst[dp++] = 0xdc00 | (c & 0x3ff);
    } else {
      if (more === 2 && (c < 0x800 || (c & 0xf800) === 0xd800)) return -1;
      dst[dp++] = c;
    }
  }
  return dp;
}

// The UTF-8 length of units, or -1 when a surrogate has no partner.
function utf8Length(units: Uint16Array): number {
  let n = 0;
  for (let i = 0; i < units.length; i++) {
    const c = units[i];
    if (c < 0x80) n++;
    else if (c < 0x800) n += 2;
    else if ((c & 0xf800) !== 0xd800) n += 3;
    else {
      if (c >= 0xdc00 || (units[++i] & 0xfc00) !== 0xdc00) return -1;
      n += 4;
    }
  }
  return n;
}

function encodeUtf8(units: Uint16Array, out: Int8Array) {
  for (let i = 0, p = 0; i < units.length; i++) {
    const c = units[i];
    if (c < 0x80) out[p++] = c;
    else if (c < 0x800) {
      out[p++] = 0xc0 | (c >> 6);
      out[p++] = 0x80 | (c & 0x3f);
    } else if ((c & 0xf800) !== 0xd800) {
      out[p++] = 0xe0 | (c >> 12);
      out[p++] = 0x80 | ((c >> 6) & 0x3f);
      out[p++] = 0x80 | (c & 0x3f);
    } else {
      const point = 0x10000 + ((c & 0x3ff) << 10) + (units[++i] & 0x3ff);
      out[p++] = 0xf0 | (point >> 18);
      out[p++] = 0x80 | ((point >> 12) & 0x3f);
      out[p++] = 0x80 | ((point >> 6) & 0x3f);
      out[p++] = 0x80 | (point & 0x3f);
    }
  }
}

// Each Latin-1 char in the other case. The upper case of the micro sign, sharp
// s and y with diaeresis is no single Latin-1 char: OTHER.
const OTHER = 256;
const LOWER = Int16Array.from({ length: 256 }, (_, c) => ((c >= 65 && c <= 90) || (c >= 0xc0 && c <= 0xde && c !== 0xd7) ? c + 32 : c));
const UPPER = Int16Array.from({ length: 256 }, (_, c) => (c === 0xb5 || c === 0xdf || c === 0xff ? OTHER : (c >= 97 && c <= 122) || (c >= 0xe0 && c !== 0xf7) ? c - 32 : c));

// languages with case rules of their own
const CASE_RULES = new Set(["tr", "az", "lt"]);

// StringLatin1.toLowerCase and toUpperCase(String, byte[], Locale)
function changeCase(t: JThread, key: string, args: any[], map: Int16Array) {
  const vm = t.vm, [str, value, locale] = args, v = bytesOf(value), n = v.length;
  if (locale === null) return bytecode(t, key, args);
  let i = 0;
  while (i < n && map[v[i] & 0xff] === (v[i] & 0xff)) i++;
  if (i === n) return str;
  const base = vm.getField(locale, "java/util/Locale", "baseLocale") as JObject;
  if (CASE_RULES.has(vm.jsString(vm.getField(base, "sun/util/locale/BaseLocale", "language")))) return bytecode(t, key, args);
  slots(vm);
  const out = newBytes(n);
  for (i = 0; i < n; i++) {
    const c = map[v[i] & 0xff];
    if (c === OTHER) return bytecode(t, key, args);
    out[i] = c;
  }
  const s = vm.newObject(strClass);
  fill(vm, s, out, 0);
  return s;
}

// append(type) of StringBuilder and of the class it inherits it from
function appends(type: string, fn: NativeFn): Natives {
  return { [`${ASB}.append(${type})L${ASB};`]: fn, [`java/lang/StringBuilder.append(${type})Ljava/lang/StringBuilder;`]: fn };
}

const DECODE = "java/lang/String.decodeUTF8_UTF16([BII[BIZ)I", ENCODE = "java/lang/String.encodeUTF8_UTF16([BZ)[B";
const TO_LOWER = "java/lang/StringLatin1.toLowerCase(Ljava/lang/String;[BLjava/util/Locale;)Ljava/lang/String;";
const TO_UPPER = "java/lang/StringLatin1.toUpperCase(Ljava/lang/String;[BLjava/util/Locale;)Ljava/lang/String;";

export const intrinsics: Natives = {
  [DECODE]: (t, args) => {
    const end = decodeUtf8(bytesOf(args[0]), args[1], args[2], unitsOf(args[3]), args[4]);
    return end < 0 ? bytecode(t, DECODE, args) : end;
  },
  [ENCODE]: (t, args) => {
    const units = unitsOf(args[0]), n = utf8Length(units);
    if (n < 0) return bytecode(t, ENCODE, args);
    slots(t.vm);
    const out = newBytes(n);
    encodeUtf8(units, out);
    return new JArray(bytesClass, out);
  },
  [TO_LOWER]: (t, args) => changeCase(t, TO_LOWER, args, LOWER),
  [TO_UPPER]: (t, args) => changeCase(t, TO_UPPER, args, UPPER),
  "java/lang/StringLatin1.equals([B[B)Z": latin1Equals,
  "java/lang/StringLatin1.compareTo([B[B)I": latin1CompareTo,
  "java/lang/StringLatin1.indexOfChar([BIII)I": (_t, [a, ch, from, max]) => scan(bytesOf(a), (ch << 24) >> 24, from, max),
  "java/lang/StringLatin1.indexOf([BI[BII)I": (_t, [a, count, s, n, from]) => search(bytesOf(a), count, bytesOf(s), n, from, -1),
  "java/lang/StringLatin1.inflate([BI[CII)V": (_t, [src, sp, dst, dp, n]) => widen(bytesOf(src), sp, charsOf(dst), dp, n),
  "java/lang/StringLatin1.inflate([BI[BII)V": (_t, [src, sp, dst, dp, n]) => widen(bytesOf(src), sp, unitsOf(dst), dp, n),
  "java/lang/StringUTF16.compareTo([B[B)I": utf16CompareTo,
  "java/lang/StringUTF16.indexOfChar([BIII)I": (_t, [a, ch, from, max]) => scan(unitsOf(a), ch, from, max),
  "java/lang/StringUTF16.indexOfUnsafe([BI[BII)I": (_t, [a, count, s, n, from]) => search(unitsOf(a), count, unitsOf(s), n, from, -1),
  "java/lang/StringUTF16.indexOfLatin1Unsafe([BI[BII)I": (_t, [a, count, s, n, from]) => search(unitsOf(a), count, bytesOf(s), n, from, 0xff),
  "java/lang/StringUTF16.compress([CI[BII)I": (_t, [src, sp, dst, dp, n]) => compress(charsOf(src), sp, bytesOf(dst), dp, n),
  "java/lang/StringUTF16.compress([BI[BII)I": (_t, [src, sp, dst, dp, n]) => compress(unitsOf(src), sp, bytesOf(dst), dp, n),
  "java/lang/StringUTF16.toBytes([CII)[B": charsToBytes,
  "jdk/internal/jimage/ImageStringsReader.stringFromByteBuffer(Ljava/nio/ByteBuffer;I)Ljava/lang/String;": imageString,
  ...appends("Ljava/lang/String;", appendString),
  ...appends("C", appendChar),
  ...appends("I", appendInteger),
  ...appends("J", appendInteger),
  [SUBSTRING]: substring,
  [`${STR}.hashCode()I`]: stringHashCode,
  [`${STR}.equals(Ljava/lang/Object;)Z`]: stringEquals,
  [`${STR}.split(CIZ)[L${STR};`]: splitChar,
  "java/lang/String.<init>(Ljava/lang/AbstractStringBuilder;Ljava/lang/Void;)V": stringFromBuilder,
};
