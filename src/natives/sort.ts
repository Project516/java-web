// Sorting of primitive arrays, in place of DualPivotQuicksort: the engine's
// typed array sort, and radix or counting sorts where they are faster. The
// order is Java's, and equal primitives are indistinguishable, so no program
// can tell which algorithm ran. parallelSort sorts on the calling thread, as
// there is one core to run Java on.
//
// HotSpot's own intrinsics here (sort and partition by element type) only
// replace the insertion sorts and the partition step, which would leave the
// recursion in Java.

import type { JArray } from "../runtime.ts";
import type { Natives } from "./util.ts";

type Numbers = Int8Array | Uint16Array | Int16Array | Int32Array | Float32Array | Float64Array | BigInt64Array;

// Shortest ranges where each beats the typed array sort under V8.
const RADIX_MIN = 6000;
const BYTE_COUNT_MIN = 2048;
const SHORT_COUNT_MIN = 16384;

// null when there is no memory for it, and the sort then stays in place.
function scratch(n: number): Int32Array | null {
  try {
    return new Int32Array(n);
  } catch (e) {
    if (e instanceof RangeError) return null;
    throw e;
  }
}

// Sorts v as signed ints, a byte at a time from the lowest.
function radix32(v: Int32Array, tmp: Int32Array): void {
  const n = v.length;
  const count = new Int32Array(4 * 256);
  for (let i = 0; i < n; i++) {
    const x = v[i] ^ 0x80000000;
    count[x & 255]++;
    count[256 + ((x >>> 8) & 255)]++;
    count[512 + ((x >>> 16) & 255)]++;
    count[768 + (x >>> 24)]++;
  }
  let src = v, dst = tmp;
  for (let o = 0, shift = 0; shift < 32; o += 256, shift += 8) {
    // every element has the same byte here
    if (count[o + (((src[0] ^ 0x80000000) >>> shift) & 255)] === n) continue;
    for (let i = o, sum = 0; i < o + 256; i++) {
      const c = count[i];
      count[i] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const x = src[i];
      dst[count[o + (((x ^ 0x80000000) >>> shift) & 255)]++] = x;
    }
    const t = src;
    src = dst;
    dst = t;
  }
  if (src !== v) v.set(src);
}

// The same for signed 64-bit elements, as little-endian pairs of ints.
function radix64(v: Int32Array, tmp: Int32Array): void {
  const n = v.length;
  const count = new Int32Array(8 * 256);
  for (let i = 0; i < n; i += 2) {
    const lo = v[i], hi = v[i + 1] ^ 0x80000000;
    count[lo & 255]++;
    count[256 + ((lo >>> 8) & 255)]++;
    count[512 + ((lo >>> 16) & 255)]++;
    count[768 + (lo >>> 24)]++;
    count[1024 + (hi & 255)]++;
    count[1280 + ((hi >>> 8) & 255)]++;
    count[1536 + ((hi >>> 16) & 255)]++;
    count[1792 + (hi >>> 24)]++;
  }
  let src = v, dst = tmp;
  for (let p = 0; p < 8; p++) {
    const o = p * 256, shift = (p & 3) * 8, word = p >> 2, sign = word << 31;
    if (count[o + (((src[word] ^ sign) >>> shift) & 255)] === n >> 1) continue;
    for (let i = o, sum = 0; i < o + 256; i++) {
      const c = count[i];
      count[i] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i += 2) {
      const at = count[o + (((src[i + word] ^ sign) >>> shift) & 255)]++ << 1;
      dst[at] = src[i];
      dst[at + 1] = src[i + 1];
    }
    const t = src;
    src = dst;
    dst = t;
  }
  if (src !== v) v.set(src);
}

// Maps the bits of floats and doubles to signed integers in their numeric
// order, -0.0 before 0.0, and back. NaNs must be out of the range.
function flip32(v: Int32Array): void {
  for (let i = 0; i < v.length; i++) v[i] ^= (v[i] >> 31) >>> 1;
}

function flip64(v: Int32Array): void {
  for (let i = 0; i < v.length; i += 2) {
    const sign = v[i + 1] >> 31;
    v[i] ^= sign;
    v[i + 1] ^= sign >>> 1;
  }
}

// Counting sort of 8 and 16-bit elements, whose smallest value is -bias.
function countSort(v: Int8Array | Uint16Array | Int16Array, bias: number): void {
  const count = new Int32Array(1 << (8 * v.BYTES_PER_ELEMENT));
  for (let i = 0; i < v.length; i++) count[v[i] + bias]++;
  for (let k = 0, i = 0; i < v.length; k++) {
    if (count[k] !== 0) v.fill(k - bias, i, i += count[k]);
  }
}

function sortRange(a: Numbers, low: number, high: number): void {
  const v = a.subarray(low, high);
  const n = v.length;
  if (v instanceof Int8Array) {
    if (n >= BYTE_COUNT_MIN) return countSort(v, 128);
  } else if (v instanceof Uint16Array || v instanceof Int16Array) {
    if (n >= SHORT_COUNT_MIN) return countSort(v, v instanceof Int16Array ? 32768 : 0);
  } else if (n >= RADIX_MIN) {
    const words = v.byteLength >> 2;
    const tmp = scratch(words);
    if (tmp !== null) {
      const bits = new Int32Array(v.buffer, v.byteOffset, words);
      if (v instanceof Int32Array) radix32(bits, tmp);
      else if (v instanceof BigInt64Array) radix64(bits, tmp);
      else if (v instanceof Float32Array) {
        flip32(bits);
        radix32(bits, tmp);
        flip32(bits);
      } else {
        flip64(bits);
        radix64(bits, tmp);
        flip64(bits);
      }
      return;
    }
  }
  v.sort();
}

// NaNs go last, moved as DualPivotQuicksort moves them, which fixes where each
// NaN's bits end up.
function sortFloating(a: Float32Array | Float64Array, low: number, high: number): void {
  for (let k = high; k > low;) {
    const x = a[--k];
    if (x !== x) {
      a[k] = a[--high];
      a[high] = x;
    }
  }
  sortRange(a, low, high);
}

const QS = "java/util/DualPivotQuicksort.sort";

export const intrinsics: Natives = {};
for (const k of ["B", "C", "S"]) {
  intrinsics[`${QS}([${k}II)V`] = (_t, [a, low, high]) => sortRange((a as JArray).a as Numbers, low, high);
}
// the int before the range is the parallelism
for (const k of ["I", "J"]) {
  intrinsics[`${QS}([${k}III)V`] = (_t, [a, , low, high]) => sortRange((a as JArray).a as Numbers, low, high);
}
for (const k of ["F", "D"]) {
  intrinsics[`${QS}([${k}III)V`] = (_t, [a, , low, high]) => sortFloating((a as JArray).a as Float64Array, low, high);
}
