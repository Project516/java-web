// Array loops HotSpot vectorizes: fill, and the intrinsics for mismatch, hash
// code and ASCII scanning, whose Java versions read longs through Unsafe,
// which are BigInts here.

import { JObject } from "../runtime.ts";
import type { JArray } from "../runtime.ts";
import { PendingThrow } from "../thread.ts";
import { bytesAt } from "./misc.ts";
import type { Natives } from "./util.ts";

const AS = "jdk/internal/util/ArraysSupport.";
const T_BOOLEAN = 4, T_CHAR = 5;

// Below this many bytes, making a wider view of them costs more than it saves.
export const VIEW_MIN = 64;

type Bytes = Uint8Array | Int8Array;

// How many bytes from the start are equal in a and b, counted in whole 4-byte
// words; 0 when the ranges are short or not aligned.
function equalWords(a: Bytes, ap: number, b: Bytes, bp: number, n: number): number {
  ap += a.byteOffset;
  bp += b.byteOffset;
  if (n < VIEW_MIN || (ap | bp) & 3) return 0;
  const words = n >> 2;
  const x = new Int32Array(a.buffer, ap, words), y = new Int32Array(b.buffer, bp, words);
  let i = 0;
  while (i < words && x[i] === y[i]) i++;
  return i << 2;
}

// Byte index of the first difference in [0, n), or -1.
export function firstDiff(a: Bytes, ap: number, b: Bytes, bp: number, n: number): number {
  let i = equalWords(a, ap, b, bp, n);
  while (i + 4 <= n && a[ap + i] === b[bp + i] && a[ap + i + 1] === b[bp + i + 1] &&
    a[ap + i + 2] === b[bp + i + 2] && a[ap + i + 3] === b[bp + i + 3]) i += 4;
  for (; i < n; i++) if (a[ap + i] !== b[bp + i]) return i;
  return -1;
}

// Same results as ArraysSupport.vectorizedMismatch: the index of the first
// differing element within the whole 8-byte words and the 4-byte tail word,
// else the complement of the elements left for the caller's loop.
function vectorizedMismatch(a: Uint8Array, ap: number, b: Uint8Array, bp: number, length: number, scale: number): number {
  const words = (length >> (3 - scale)) << 3;
  const d = firstDiff(a, ap, b, bp, words);
  if (d >= 0) return d >> scale;
  let tail = length - (words >> scale);
  if (scale < 2) {
    const wordTail = 1 << (2 - scale);
    if (tail >= wordTail) {
      const t = firstDiff(a, ap + words, b, bp + words, 4);
      if (t >= 0) return (words + t) >> scale;
      tail -= wordTail;
    }
  }
  return ~tail;
}

// ArraysSupport.vectorizedHashCode; a byte[] with T_CHAR holds UTF-16 little-endian.
function hashCode(h: number, array: JArray, from: number, len: number, type: number): number {
  const v = array.a as Int8Array | Uint16Array | Int16Array | Int32Array;
  const end = from + len;
  if (type === T_CHAR && v instanceof Int8Array) {
    for (let i = from; i < end; i++) h = (Math.imul(31, h) + ((v[i << 1] & 0xff) | ((v[(i << 1) + 1] & 0xff) << 8))) | 0;
  } else if (type === T_BOOLEAN) {
    for (let i = from; i < end; i++) h = (Math.imul(31, h) + (v[i] & 0xff)) | 0;
  } else {
    for (let i = from; i < end; i++) h = (Math.imul(31, h) + v[i]) | 0;
  }
  return h;
}

// Arrays.fill(a, v) and fill(a, from, to, v), with rangeCheck's exceptions.
function fill(a: JArray | null, from: number, to: number, v: any) {
  if (a === null) throw new PendingThrow("java/lang/NullPointerException", 'Cannot read the array length because "a" is null');
  if (from > to) throw new PendingThrow("java/lang/IllegalArgumentException", `fromIndex(${from}) > toIndex(${to})`);
  if (from < 0 || to > a.a.length) {
    throw new PendingThrow("java/lang/ArrayIndexOutOfBoundsException", `Array index out of range: ${from < 0 ? from : to}`);
  }
  if (from < to && v instanceof JObject && !v.cls.isAssignableTo(a.cls.component!)) {
    throw new PendingThrow("java/lang/ArrayStoreException", v.cls.javaName);
  }
  (a.a as any[]).fill(v, from, to);
}

const fills: Natives = {};
for (const t of ["J", "I", "S", "C", "B", "Z", "D", "F", "Ljava/lang/Object;"]) {
  fills[`java/util/Arrays.fill([${t}${t})V`] = (_t, [a, v]) => fill(a, 0, a === null ? 0 : a.a.length, v);
  fills[`java/util/Arrays.fill([${t}II${t})V`] = (_t, [a, from, to, v]) => fill(a, from, to, v);
}

export const intrinsics: Natives = {
  ...fills,
  [`${AS}vectorizedMismatch(Ljava/lang/Object;JLjava/lang/Object;JII)I`]: (t, [a, aOff, b, bOff, length, scale]) => {
    const [x, xp] = bytesAt(t, a, aOff);
    const [y, yp] = bytesAt(t, b, bOff);
    return vectorizedMismatch(x, xp, y, yp, length, scale);
  },
  [`${AS}vectorizedHashCode(Ljava/lang/Object;IIII)I`]: (_t, [array, from, len, init, type]) =>
    hashCode(init, array, from, len, type),
  "java/lang/StringCoding.countPositives([BII)I": (_t, [ba, off, len]) => {
    const v = (ba as JArray).a as Int8Array;
    const end = off + len;
    let i = off;
    if (len >= VIEW_MIN && ((v.byteOffset + off) & 3) === 0) {
      const x = new Int32Array(v.buffer, v.byteOffset + off, len >> 2);
      let w = 0;
      while (w < x.length && (x[w] & 0x80808080) === 0) w++;
      i += w << 2;
    }
    for (; i < end; i++) if (v[i] < 0) return i - off;
    return len;
  },
};
