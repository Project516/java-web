// Sorting of primitive arrays, in place of DualPivotQuicksort, with the
// engine's typed array sort. Its order is Java's, and equal primitives are
// indistinguishable, so no program can tell which algorithm ran. parallelSort
// sorts on the calling thread, as there is one core to run Java on.
//
// HotSpot's own intrinsics here (sort and partition by element type) only
// replace the insertion sorts and the partition step, which would leave the
// recursion in Java.

import type { JArray } from "../runtime.ts";
import type { Natives } from "./util.ts";
import { bytecode } from "./util.ts";

type Numbers = Int8Array | Uint16Array | Int16Array | Int32Array | Float32Array | Float64Array | BigInt64Array;

// Longer byte, char and short ranges are left to Java, which counts them.
const NARROW_MAX = 2048;

function sortRange(a: JArray, low: number, high: number): void {
  const v = (a.a as Numbers).subarray(low, high);
  if (v instanceof Int32Array && v.length >= RADIX_MIN) radixSort(v);
  else v.sort();
}

// From here a radix sort beats the engine's comparison sort, even before it is optimized.
const RADIX_MIN = 1 << 19;

// Four passes over bytes, least significant first; the sign bit is flipped in the last.
function radixSort(a: Int32Array): void {
  const n = a.length;
  let buffer: Int32Array;
  try {
    buffer = new Int32Array(n);
  } catch {
    a.sort(); // in place, for want of memory
    return;
  }
  const at = new Int32Array(1024);
  for (let i = 0; i < n; i++) {
    const v = a[i];
    at[v & 255]++;
    at[256 + ((v >>> 8) & 255)]++;
    at[512 + ((v >>> 16) & 255)]++;
    at[768 + ((v >>> 24) ^ 128)]++;
  }
  for (let pass = 0; pass < 1024; pass += 256) {
    for (let k = pass, sum = 0; k < pass + 256; k++) {
      const count = at[k];
      at[k] = sum;
      sum += count;
    }
  }
  let from = a, to = buffer;
  for (let pass = 0; pass < 4; pass++) {
    const base = pass << 8, shift = pass << 3, flip = pass === 3 ? 128 : 0;
    for (let i = 0; i < n; i++) {
      const v = from[i];
      to[at[base + (((v >>> shift) & 255) ^ flip)]++] = v;
    }
    const sorted = to;
    to = from;
    from = sorted;
  }
}

// NaNs go last, moved as DualPivotQuicksort moves them, which fixes where each
// NaN's bits end up.
function sortFloating(a: JArray, low: number, high: number): void {
  const v = a.a as Float32Array | Float64Array;
  for (let k = high; k > low;) {
    const x = v[--k];
    if (x !== x) {
      v[k] = v[--high];
      v[high] = x;
    }
  }
  sortRange(a, low, high);
}

const QS = "java/util/DualPivotQuicksort.sort";

export const intrinsics: Natives = {};
for (const k of ["B", "C", "S"]) {
  const key = `${QS}([${k}II)V`;
  intrinsics[key] = (t, args) => {
    const [a, low, high] = args;
    if (high - low > NARROW_MAX) return bytecode(t, key, args);
    sortRange(a, low, high);
  };
}
// the int before the range is the parallelism
for (const k of ["I", "J"]) intrinsics[`${QS}([${k}III)V`] = (_t, [a, , low, high]) => sortRange(a, low, high);
for (const k of ["F", "D"]) intrinsics[`${QS}([${k}III)V`] = (_t, [a, , low, high]) => sortFloating(a, low, high);
