// java.lang.Math methods that HotSpot compiles to machine instructions, where
// the Java versions work on the bits of a double or, for fma, in BigDecimal.
// Only operations that IEEE 754 defines exactly are here: sin, pow and the
// like differ between JS engines, so they run the JDK's FdLibm.

import type { Natives } from "./util.ts";

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer), i32 = new Int32Array(f64.buffer);
const i64 = new BigInt64Array(f64.buffer);

// x + y, where an inexact sum gets an odd last bit. Rounding that to a
// narrower format, or adding it to a larger number, then rounds as the exact
// sum would (Boldo and Melquiond, "Emulation of a FMA and correctly rounded sums").
function addToOdd(x: number, y: number): number {
  const s = x + y, z = s - x;
  const error = (x - (s - z)) + (y - z);
  if (error === 0) return s;
  f64[0] = s;
  if (u32[0] & 1) return s;
  if (error > 0 === s > 0) u32[0]++;
  else if (u32[0]-- === 0) u32[1]--;
  return f64[0];
}

function pow2(k: number): number {
  u32[0] = 0;
  u32[1] = (k + 1023) << 20;
  return f64[0];
}

// a finite double as an integer times a power of two
function parts(x: number): [bigint, number] {
  f64[0] = x;
  const exponent = (u32[1] >>> 20) & 0x7ff;
  const m = (i64[0] & 0xfffffffffffffn) | (exponent ? 0x10000000000000n : 0n);
  return [x < 0 ? -m : m, Math.max(exponent, 1) - 1075];
}

// m * 2^e, rounded half to even
function rounded(m: bigint, e: number): number {
  const size = m < 0n ? -m : m;
  const drop = Math.max(size.toString(2).length - 53, -1074 - e);
  let q = size;
  if (drop > 0) {
    const n = BigInt(drop), rest = size & ((1n << n) - 1n), half = 1n << (n - 1n);
    q = size >> n;
    if (rest > half || (rest === half && q & 1n)) q++;
    e += drop;
  }
  let x = Number(q);
  for (; e > 1000; e -= 1000) x *= pow2(1000);
  for (; e < -1000; e += 1000) x *= pow2(-1000);
  x *= pow2(e);
  return m < 0n ? -x : x;
}

function exactFma(a: number, b: number, c: number): number {
  const [ma, ea] = parts(a), [mb, eb] = parts(b), [mc, ec] = parts(c);
  const e = Math.min(ea + eb, ec);
  return rounded(((ma * mb) << BigInt(ea + eb - e)) + (mc << BigInt(ec - e)), e);
}

const SPLIT = 2 ** 27 + 1, BIG = 2 ** 990, SMALL = 2 ** -900;

export function fma(a: number, b: number, c: number): number {
  const p = a * b;
  if (a === 0 || b === 0 || !Number.isFinite(a) || !Number.isFinite(b)) return p + c;
  if (!Number.isFinite(c)) return c;
  const size = Math.abs(p);
  if (!(size > SMALL && size < BIG && Math.abs(a) < BIG && Math.abs(b) < BIG && Math.abs(c) < BIG)) return exactFma(a, b, c);
  // p + low is exactly a * b
  let t = SPLIT * a;
  const ah = t - (t - a), al = a - ah;
  t = SPLIT * b;
  const bh = t - (t - b), bl = b - bh;
  const low = al * bl - (((p - ah * bh) - al * bh) - ah * bl);
  // p + low + c is exactly high + mid + rest
  const s = c + low, sz = s - c, rest = (c - (s - sz)) + (low - sz);
  const high = p + s, hz = high - p, mid = (p - (high - hz)) + (s - hz);
  return high + addToOdd(rest, mid);
}

// the product of two floats is exact in a double
export function fmaFloat(a: number, b: number, c: number): number {
  const p = a * b;
  return Math.fround(Number.isFinite(p) && Number.isFinite(c) ? addToOdd(p, c) : p + c);
}

// rounds half to even, and keeps the sign of a zero result
export function rint(a: number): number {
  const size = Math.abs(a);
  if (!(size < 2 ** 52)) return a;
  const r = (size + 2 ** 52) - 2 ** 52;
  return a < 0 || Object.is(a, -0) ? -r : r;
}

export const intrinsics: Natives = {
  "java/lang/Math.sqrt(D)D": (_t, [a]) => Math.sqrt(a),
  "java/lang/StrictMath.sqrt(D)D": (_t, [a]) => Math.sqrt(a),
  "java/lang/Math.floor(D)D": (_t, [a]) => Math.floor(a),
  "java/lang/StrictMath.floor(D)D": (_t, [a]) => Math.floor(a),
  "java/lang/Math.ceil(D)D": (_t, [a]) => Math.ceil(a),
  "java/lang/StrictMath.ceil(D)D": (_t, [a]) => Math.ceil(a),
  "java/lang/Math.rint(D)D": (_t, [a]) => rint(a),
  "java/lang/StrictMath.rint(D)D": (_t, [a]) => rint(a),
  "java/lang/Math.fma(DDD)D": (_t, [a, b, c]) => fma(a, b, c),
  "java/lang/Math.fma(FFF)F": (_t, [a, b, c]) => fmaFloat(a, b, c),
  // The halves of a double. FdLibm takes them from a long, which is a BigInt here and slow in every engine.
  "java/lang/FdLibm.__HI(D)I": (_t, [x]) => { f64[0] = x; return i32[1]; },
  "java/lang/FdLibm.__LO(D)I": (_t, [x]) => { f64[0] = x; return i32[0]; },
  "java/lang/FdLibm.__HI(DI)D": (_t, [x, high]) => { f64[0] = x; i32[1] = high; return f64[0]; },
  "java/lang/FdLibm.__LO(DI)D": (_t, [x, low]) => { f64[0] = x; i32[0] = low; return f64[0]; },
  "java/lang/FdLibm.__HI_LO(II)D": (_t, [high, low]) => { i32[1] = high; i32[0] = low; return f64[0]; },
};
