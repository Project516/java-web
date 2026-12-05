// Numbers to text, as intrinsics over the JDK's formatting helpers: the digits
// of an int or long (DecimalDigits) and the shortest decimal of a double or
// float (DoubleToDecimal, FloatToDecimal). Their Java bodies work in long
// arithmetic, which compiled code runs as BigInt; these write the same chars.

import type { FieldKey, JArray, JObject } from "../runtime.ts";
import type { JThread } from "../thread.ts";
import type { Natives } from "./util.ts";

// s written into a Latin-1 or UTF-16 buffer so that it ends at char index end; returns its start
export function putBefore(buf: Int8Array, end: number, s: string, utf16: boolean): number {
  const start = end - s.length;
  put(buf, start, s, utf16);
  return start;
}

function put(buf: Int8Array, at: number, s: string, utf16: boolean) {
  if (!utf16) for (let i = 0; i < s.length; i++) buf[at + i] = s.charCodeAt(i);
  else for (let i = 0, j = at * 2; i < s.length; i++, j += 2) {
    buf[j] = s.charCodeAt(i);
    buf[j + 1] = 0;
  }
}

// ---- shortest decimals --------------------------------------------------------

const f64 = new Float64Array(1), u64 = new BigUint64Array(f64.buffer);
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);

// A positive finite value as m × 2^q, with its rounding interval: the values
// within lo × 2^(q-2) below and hi × 2^(q-2) above round to it, the ends too
// when m is even.
interface Binary { m: bigint; q: number; lo: bigint; hi: bigint }

function doubleBits(a: number): Binary {
  f64[0] = a;
  const bits = u64[0];
  const e = Number(bits >> 52n);
  const frac = bits & 0xfffffffffffffn;
  const m = e === 0 ? frac : frac | (1n << 52n);
  return { m, q: e === 0 ? -1074 : e - 1075, lo: frac === 0n && e > 1 ? 1n : 2n, hi: 2n };
}

function floatBits(a: number): Binary {
  f32[0] = a;
  const bits = u32[0];
  const e = bits >>> 23;
  const frac = bits & 0x7fffff;
  const m = BigInt(e === 0 ? frac : frac | 0x800000);
  return { m, q: e === 0 ? -149 : e - 150, lo: frac === 0 && e > 1 ? 1n : 2n, hi: 2n };
}

const pow = (b: bigint, n: number) => b ** BigInt(n);

// d × 10^k and the binary value scaled to integers on one common scale
function scaled(b: Binary, d: bigint, k: number): [bigint, bigint, bigint] {
  const s2 = Math.max(0, 2 - b.q), s10 = Math.max(0, -k);
  const unit = pow(2n, b.q - 2 + s2) * pow(10n, s10);
  return [d * pow(10n, k + s10) * pow(2n, s2), b.m * 4n * unit, unit];
}

function rounds(b: Binary, d: bigint, k: number): boolean {
  const [c, v, unit] = scaled(b, d, k);
  const even = (b.m & 1n) === 0n;
  const low = v - b.lo * unit, high = v + b.hi * unit;
  return even ? c >= low && c <= high : c > low && c < high;
}

function distance(b: Binary, d: bigint, k: number): [bigint, bigint] {
  const [c, v, unit] = scaled(b, d, k);
  // compared across candidates, so both scale by the same 10^max(0,-k) only when k matches
  return [c > v ? c - v : v - c, pow(10n, Math.max(0, -k))];
}

// Of two decimals that both round to b, the closer, or the even one on a tie.
function closest(b: Binary, x: [string, number], y: [string, number]): [string, number] {
  const [dx, sx] = distance(b, BigInt(x[0]), x[1]);
  const [dy, sy] = distance(b, BigInt(y[0]), y[1]);
  const l = dx * sy, r = dy * sx;
  if (l !== r) return l < r ? x : y;
  return (x[0].charCodeAt(x[0].length - 1) & 1) === 0 ? x : y;
}

// "1.2345e+2" as ["12345", -2]: the digits and the power of ten of the last one
function parseExp(s: string): [string, number] {
  const e = s.indexOf("e");
  const dot = s.indexOf(".");
  if (dot < 0) return [s.slice(0, e), Number(s.slice(e + 1))];
  return [s.slice(0, dot) + s.slice(dot + 1, e), Number(s.slice(e + 1)) - (e - dot - 1)];
}

// String(a) for a > 0, "123.45", "0.00012" or "1.5e-7", as digits without
// leading or trailing zeros and the power of ten of the last one
function parseNumber(s: string): [string, number] {
  return trim(s.includes("e") ? parseExp(s) : parsePlain(s));
}

function trim([d, k]: [string, number]): [string, number] {
  let start = 0, end = d.length;
  while (start < end - 1 && d.charCodeAt(start) === 48) start++;
  while (end > start + 1 && d.charCodeAt(end - 1) === 48) {
    end--;
    k++;
  }
  return [d.slice(start, end), k];
}

function parsePlain(s: string): [string, number] {
  const dot = s.indexOf(".");
  return dot < 0 ? [s, 0] : [s.slice(0, dot) + s.slice(dot + 1), dot + 1 - s.length];
}

// The decimal Java's Double.toString and Float.toString choose for a > 0, as
// [digits, k] for digits × 10^k: among the decimals that round to a, those of
// the least length, or of length 1 or 2 when that least length is 1, and of
// them the closest to a, the even one on a tie.
function shortest(a: number, isFloat: boolean): [string, number] {
  let best: [string, number] | null;
  // a double's shortest round trip, closest of its length, is the engine's own
  if (!isFloat) best = parseNumber(String(a));
  else {
    // a length that works keeps working with a zero appended, so search for the least
    let lo = 1, hi = 9;
    best = within(a, 9, true);
    while (lo < hi) {
      const p = (lo + hi) >> 1;
      const c = within(a, p, true);
      if (c === null) lo = p + 1;
      else {
        hi = p;
        best = c;
      }
    }
    best = trim(best!);
  }
  // one digit that is not a itself may lose to a closer two-digit decimal
  if (best![0].length === 1) {
    if (!exactly(Number(best![0]), best![1], a)) {
      const two = within(a, 2, isFloat);
      if (two !== null) best = closest(binary(a, isFloat), best!, two);
    }
  }
  return best!;
}

function binary(a: number, isFloat: boolean): Binary {
  return isFloat ? floatBits(a) : doubleBits(a);
}

// Whether d × 10^k, d one digit, is exactly a: for k >= 0 when d × 5^k fits a
// double's 53 bits, so that the product below is exact; for k < 0 only 0.5.
function exactly(d: number, k: number, a: number): boolean {
  if (k < 0) return d === 5 && k === -1 && a === 0.5;
  return k <= 22 && d * 5 ** k <= 2 ** 53 && d * 10 ** k === a;
}

const f32b = new Float32Array(1), u32b = new Uint32Array(f32b.buffer);

function nextFloat(f: number, up: boolean): number {
  f32b[0] = f;
  u32b[0] += f > 0 === up ? 1 : -1;
  return f32b[0];
}

// Whether the decimal string s rounds to a, from the double it parses to:
// always settled for a double; for a float null when that double lies exactly
// between two floats, where rounding twice could differ from rounding once.
function roundsFast(s: string, a: number, isFloat: boolean): boolean | null {
  const dv = Number(s);
  if (!isFloat) return dv === a;
  const f = Math.fround(dv);
  if (dv !== f && dv === (f + nextFloat(f, dv > f)) / 2) return null;
  return f === a;
}

// The decimal of p digits closest to a among those that round to a, or null.
// That is the p-digit decimal nearest a when it rounds to a and a is not
// halfway between it and a neighbor. When it does not round to a, no other
// does either, unless a's rounding interval is wider on one side (a power of
// two) or the test needs exact arithmetic.
function within(a: number, p: number, isFloat: boolean): [string, number] | null {
  const s = a.toExponential(p - 1);
  const ok = roundsFast(s, a, isFloat);
  if (ok === true && a.toExponential(p).charCodeAt(p + 1) !== 53) return parseExp(s);
  const b = binary(a, isFloat);
  if (ok === false && b.lo === 2n) return null;
  const [ds, k] = parseExp(s);
  const d = BigInt(ds);
  let best: [string, number] | null = null;
  for (const c of [d - 1n, d, d + 1n]) {
    if (c <= 0n || !rounds(b, c, k)) continue;
    best = best === null ? [c.toString(), k] : closest(b, best, [c.toString(), k]);
  }
  return best;
}

// Java's layout: plain from 10^-3 up to 10^7, else d.dddEn, one fraction digit at least.
export function javaDecimal(v: number, isFloat: boolean): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "Infinity";
  if (v === -Infinity) return "-Infinity";
  if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
  let [digits, k] = shortest(Math.abs(v), isFloat);
  const e = k + digits.length - 1;
  let end = digits.length;
  while (end > 1 && digits.charCodeAt(end - 1) === 48) end--;
  digits = digits.slice(0, end);
  let s: string;
  if (e >= -3 && e < 7) {
    if (e >= 0) s = digits.slice(0, e + 1).padEnd(e + 1, "0") + "." + (digits.slice(e + 1) || "0");
    else s = "0." + "0".repeat(-e - 1) + digits;
  } else s = digits[0] + "." + (digits.slice(1) || "0") + "E" + e;
  return v < 0 ? "-" + s : s;
}

// ---- intrinsics ----------------------------------------------------------------

const DD = "jdk/internal/util/DecimalDigits.";
let latin1Key: FieldKey | null = null;

function isUtf16(t: JThread, self: JObject): boolean {
  latin1Key ??= t.vm.keyOf("jdk/internal/math/ToDecimal", "latin1");
  return !self[latin1Key];
}

function putDecimal(t: JThread, self: JObject, buf: JArray, index: number, v: number, isFloat: boolean): number {
  const s = javaDecimal(v, isFloat);
  put(buf.a as Int8Array, index, s, isUtf16(t, self));
  return index + s.length;
}

// the chars of an int or long, its sign included
const size = (v: number | bigint) => String(v).length;

export const intrinsics: Natives = {
  [`${DD}stringSize(I)I`]: (_t, [i]) => size(i),
  [`${DD}stringSize(J)I`]: (_t, [l]) => size(l),
  [`${DD}uncheckedGetCharsLatin1(II[B)I`]: (_t, [i, index, buf]) => putBefore((buf as JArray).a as Int8Array, index, String(i), false),
  [`${DD}uncheckedGetCharsLatin1(JI[B)I`]: (_t, [l, index, buf]) => putBefore((buf as JArray).a as Int8Array, index, (l as bigint).toString(), false),
  [`${DD}uncheckedGetCharsUTF16(II[B)I`]: (_t, [i, index, buf]) => putBefore((buf as JArray).a as Int8Array, index, String(i), true),
  [`${DD}uncheckedGetCharsUTF16(JI[B)I`]: (_t, [l, index, buf]) => putBefore((buf as JArray).a as Int8Array, index, (l as bigint).toString(), true),
  "jdk/internal/math/DoubleToDecimal.toString(D)Ljava/lang/String;": (t, [v]) => t.vm.str(javaDecimal(v, false)),
  "jdk/internal/math/FloatToDecimal.toString(F)Ljava/lang/String;": (t, [v]) => t.vm.str(javaDecimal(v, true)),
  "jdk/internal/math/DoubleToDecimal.putDecimal([BID)I": (t, [self, buf, index, v]) => putDecimal(t, self, buf, index, v, false),
  "jdk/internal/math/FloatToDecimal.putDecimal([BIF)I": (t, [self, buf, index, v]) => putDecimal(t, self, buf, index, v, true),
};
