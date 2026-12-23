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
  (a.a as Numbers).subarray(low, high).sort();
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
