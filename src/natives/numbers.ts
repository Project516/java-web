// Numbers to and from text, as intrinsics over the JDK's helpers: the digits
// of an int or long (DecimalDigits), the shortest decimal of a double or float
// (DoubleToDecimal, FloatToDecimal), the parsers of long, double and float,
// hex and UUID strings, and also Long.compress. Their Java bodies work in long
// arithmetic, which compiled code runs as BigInt, or in a loop per byte; these
// give the same results.

import { INITIALIZED, JArray, newArrayData } from "../runtime.ts";
import type { FieldKey, JObject } from "../runtime.ts";
import { JavaThrow, PendingThrow } from "../thread.ts";
import type { JThread, NativeGen } from "../thread.ts";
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
  const [c, v] = scaled(b, d, k);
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

// The decimal Java's Double.toString chooses for a > 0, as [digits, k] for
// digits × 10^k: among the decimals that round to a, those of the least
// length, or of length 1 or 2 when that least length is 1, and of them the
// closest to a, the even one on a tie.
function shortest(a: number): [string, number] {
  // a double's shortest round trip, closest of its length, is the engine's own
  let best = parseNumber(String(a));
  // one digit that is not a itself may lose to a closer two-digit decimal
  if (best[0].length === 1 && !exactly(Number(best[0]), best[1], a)) {
    const two = within(a, 2);
    if (two !== null) best = closest(doubleBits(a), best, two);
  }
  return best;
}

// Whether d × 10^k, d one digit, is exactly a: for k >= 0 when d × 5^k fits a
// double's 53 bits, so that the product below is exact; for k < 0 only 0.5.
function exactly(d: number, k: number, a: number): boolean {
  if (k < 0) return d === 5 && k === -1 && a === 0.5;
  return k <= 22 && d * 5 ** k <= 2 ** 53 && d * 10 ** k === a;
}

// The decimal of p digits closest to a among those that round to a, or null.
// That is the p-digit decimal nearest a when it rounds to a and a is not
// halfway between it and a neighbor. When it does not round to a, no other
// does either, unless a's rounding interval is wider on one side (a power of
// two) or the test needs exact arithmetic.
function within(a: number, p: number): [string, number] | null {
  const s = a.toExponential(p - 1);
  const ok = Number(s) === a;
  if (ok && a.toExponential(p).charCodeAt(p + 1) !== 53) return parseExp(s);
  const b = doubleBits(a);
  if (!ok && b.lo === 2n) return null;
  const [ds, k] = parseExp(s);
  const d = BigInt(ds);
  let best: [string, number] | null = null;
  for (const c of [d - 1n, d, d + 1n]) {
    if (c <= 0n || !rounds(b, c, k)) continue;
    best = best === null ? [c.toString(), k] : closest(b, best, [c.toString(), k]);
  }
  return best;
}

// ---- floats: FloatToDecimal's own algorithm, in double arithmetic ----------------

const flog10pow2 = (e: number) => Math.floor(e * 661_971_961_083 / 2 ** 41);
const flog10threeQuartersPow2 = (e: number) => Math.floor((e * 661_971_961_083 - 274_743_187_321) / 2 ** 41);
const flog2pow10 = (e: number) => Math.floor(e * 913_124_641_741 / 2 ** 38);

// MathUtils.g1(k) + 1 for k from -45 to 31, as three 24-bit limbs, high first
let G: Float64Array | null = null;

function gTable(): Float64Array {
  const t = new Float64Array(77 * 3);
  for (let k = -45; k <= 31; k++) {
    // 10^-k = beta × 2^r, 2^125 <= beta < 2^126; g = floor(beta) + 1
    const s = BigInt(125 - flog2pow10(-k));
    const beta = k > 0 ? (1n << s) / 10n ** BigInt(k) : s >= 0n ? 10n ** BigInt(-k) << s : 10n ** BigInt(-k) >> -s;
    const g = ((beta + 1n) >> 63n) + 1n, i = (k + 45) * 3;
    t[i] = Number(g >> 48n);
    t[i + 1] = Number((g >> 24n) & 0xffffffn);
    t[i + 2] = Number(g & 0xffffffn);
  }
  return t;
}

// FloatToDecimal.rop(g, x << h): g × x / 2^(95 - h), with bits 64 - h to 95 - h
// of g × x folded into the low bit. Exact while x < 2^27 and 33 <= h <= 36.
function rop(g: Float64Array, i: number, x: number, h: number): number {
  const p0 = g[i + 2] * x, l0 = p0 % 0x1000000;
  const p1 = g[i + 1] * x + (p0 - l0) / 0x1000000, l1 = p1 % 0x1000000;
  const p2 = g[i] * x + (p1 - l1) / 0x1000000;
  const vb = Math.floor(p2 / 2 ** (47 - h));
  return l1 >= 2 ** (40 - h) || p2 % 2 ** (48 - h) !== 0 ? vb | 1 : vb;
}

// FloatToDecimal.toDecimal for a > 0, as [digits, k] for digits × 10^k
function floatShortest(a: number): [string, number] {
  f32[0] = a;
  const t = u32[0] & 0x7fffff, bq = u32[0] >>> 23;
  if (bq === 0) return t < 8 ? toDecimal(-149, 10 * t, -1) : toDecimal(-149, t, 0);
  const mq = 150 - bq, c = 0x800000 | t;
  if (mq > 0 && mq < 24 && c % 2 ** mq === 0) return [String(c / 2 ** mq), 0];
  return toDecimal(-mq, c, 0);
}

function toDecimal(q: number, c: number, dk: number): [string, number] {
  const out = c & 1, cb = c * 4, cbr = cb + 2;
  const irregular = c === 0x800000 && q !== -149;
  const cbl = irregular ? cb - 1 : cb - 2;
  const k = irregular ? flog10threeQuartersPow2(q) : flog10pow2(q);
  const h = q + flog2pow10(-k) + 33;
  const g = G ??= gTable(), i = (k + 45) * 3;
  const vb = rop(g, i, cb, h), vbl = rop(g, i, cbl, h), vbr = rop(g, i, cbr, h);
  const s = vb >> 2;
  if (s >= 100) {
    const sp10 = 10 * Math.floor(s / 10), tp10 = sp10 + 10;
    const upin = vbl + out <= sp10 * 4, wpin = tp10 * 4 + out <= vbr;
    if (upin !== wpin) return [String(upin ? sp10 : tp10), k];
  }
  const u = s + 1;
  const uin = vbl + out <= s * 4, win = u * 4 + out <= vbr;
  if (uin !== win) return [String(uin ? s : u), k + dk];
  const cmp = vb - 2 * (s + u);
  return [String(cmp < 0 || cmp === 0 && (s & 1) === 0 ? s : u), k + dk];
}

// Java's layout: plain from 10^-3 up to 10^7, else d.dddEn, one fraction digit at least.
function javaDecimal(v: number, isFloat: boolean): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "Infinity";
  if (v === -Infinity) return "-Infinity";
  if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
  let [digits, k] = isFloat ? floatShortest(Math.abs(v)) : shortest(Math.abs(v));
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

// ---- text to numbers -----------------------------------------------------------

// The forms FloatingDecimal.readJavaFormatString accepts: a symbolic value (1),
// a decimal (2), or a hex float's sign (3), digits before (4) and after (5)
// the point and binary exponent (6). The rest is left to that method, which
// words the errors.
const FLOATING = /^[\x00- ]*(?:([+-]?(?:NaN|Infinity))|(?:([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)|([+-]?)0[xX](?=\.?[0-9a-fA-F])([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?[pP]([+-]?[0-9]+))[fFdD]?)[\x00- ]*$/;

// m × 2^e rounded half even to a binary format of p bits, the smallest of its
// values 2^least
function binary(m: bigint, e: number, p: number, least: number): number {
  const length = m.toString(2).length;
  if (m === 0n || e + length < least) return 0;
  const q = Math.max(e + length - p, least), drop = q - e;
  if (drop <= 0) return Number(m) * 2 ** e;
  const bits = BigInt(drop);
  let c = m >> bits;
  const rest = m - (c << bits), half = 1n << (bits - 1n);
  if (rest > half || rest === half && c & 1n) c++;
  return Number(c) * 2 ** q;
}

function hexFloating(sign: string, int: string, fraction: string, exponent: string, isFloat: boolean): number {
  const m = BigInt("0x" + int + fraction), e = Number(exponent) - 4 * fraction.length;
  // fround only turns what is past the largest float into infinity
  const v = isFloat ? Math.fround(binary(m, e, 24, -149)) : binary(m, e, 53, -1074);
  return sign === "-" ? -v : v;
}

// The sign of |s| - a for a decimal numeral s, both nonzero
function compareDecimal(s: string, a: number): number {
  const [, int, fraction = "", exponent = "0"] = /([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(s)!;
  let twos = 0;
  for (; !Number.isInteger(a); twos++) a *= 2;
  const tens = Number(exponent) - fraction.length;
  const x = BigInt(int + fraction) * 10n ** BigInt(Math.max(tens, 0)) << BigInt(twos);
  const y = BigInt(a) * 10n ** BigInt(Math.max(-tens, 0));
  return x > y ? 1 : x < y ? -1 : 0;
}

// The float nearest the decimal s, whose nearest double is d. Rounding d again
// is wrong only when d is halfway between two floats and s is not.
function nearestFloat(s: string, d: number): number {
  const f = Math.fround(d);
  if (f === d || Number.isNaN(d)) return f;
  const a = Math.abs(d), near = Math.abs(f);
  f32[0] = near;
  u32[0] += near > a ? -1 : 1;
  const lo = Math.min(near, f32[0]), hi = Math.max(near, f32[0]);
  // 2^128 stands for infinity, the next step above the largest float
  if ((lo + Math.min(hi, 2 ** 128)) / 2 !== a) return f;
  const side = compareDecimal(s, a);
  const r = side > 0 ? hi : side < 0 ? lo : near;
  return d < 0 ? -r : r;
}

function parseFloating(t: JThread, s: JObject | null, isFloat: boolean): number | NativeGen {
  const m = s === null ? null : FLOATING.exec(t.vm.jsString(s));
  if (m === null) return readFloating(t, s, isFloat);
  const [, symbol, decimal, sign, int, fraction = "", exponent] = m;
  if (symbol !== undefined) return Number(symbol);
  if (decimal === undefined) return hexFloating(sign, int, fraction, exponent, isFloat);
  const d = Number(decimal);
  return isFloat ? nearestFloat(decimal, d) : d;
}

function* readFloating(t: JThread, s: JObject | null, isFloat: boolean): NativeGen {
  const c = t.vm.findLoaded(null, "jdk/internal/math/FloatingDecimal")!;
  const read = c.methodMap.get("readJavaFormatString(Ljava/lang/String;I)Ljdk/internal/math/FloatingDecimal$ASCIIToBinaryConverter;")!;
  // the converter's binary format index: 1 is binary32, 2 binary64
  const converter: JObject = yield t.call(read, s, isFloat ? 1 : 2);
  return yield t.call(converter.cls.methodMap.get(isFloat ? "floatValue()F" : "doubleValue()D")!, converter);
}

// Character.digit of an ASCII char, 36 for none
function asciiDigit(c: number): number {
  if (c <= 57) return c >= 48 ? c - 48 : 36;
  const letter = c | 32;
  return letter >= 97 && letter <= 122 ? letter - 87 : 36;
}

// The long that text spells in radix, or null. digit is Character.digit.
function longValue(text: string, radix: number, digit: (i: number) => number): bigint | null {
  const sign = text[0];
  let i = sign === "-" || sign === "+" ? 1 : 0;
  if (i === text.length) return null;
  // digits gather in a double, which moves into the BigInt before it gets inexact
  let high = 0n, low = 0, scale = 1;
  for (; i < text.length; i++) {
    const d = digit(i);
    if (d < 0 || d >= radix) return null;
    low = low * radix + d;
    scale *= radix;
    if (scale > 2 ** 40) {
      high = high * BigInt(scale) + BigInt(low);
      if (high >> 64n) return null;
      low = 0;
      scale = 1;
    }
  }
  let v = high === 0n ? BigInt(low) : high * BigInt(scale) + BigInt(low);
  if (sign === "-") v = -v;
  return v === BigInt.asIntN(64, v) ? v : null;
}

const NFE = "java/lang/NumberFormatException";

function parseLong(t: JThread, s: JObject | null, radix: number): bigint | NativeGen {
  if (s === null) throw new PendingThrow(NFE, "Cannot parse null string");
  if (radix < 2) throw new PendingThrow(NFE, `radix ${radix} less than Character.MIN_RADIX`);
  if (radix > 36) throw new PendingThrow(NFE, `radix ${radix} greater than Character.MAX_RADIX`);
  const text = t.vm.jsString(s);
  let ascii = true;
  const v = longValue(text, radix, (i) => {
    const c = text.charCodeAt(i);
    if (c > 127) ascii = false;
    return asciiDigit(c);
  });
  return v === null ? parseLongSlowly(t, s, text, radix, ascii) : v;
}

// non-ASCII digits, which Character knows, and the exception for bad input
function* parseLongSlowly(t: JThread, s: JObject, text: string, radix: number, ascii: boolean): NativeGen {
  if (!ascii) {
    const c = t.vm.findLoaded(null, "java/lang/Character")!;
    const digit = c.methodMap.get("digit(CI)I")!;
    const digits: number[] = [];
    for (let i = 0; i < text.length; i++) {
      const u = text.charCodeAt(i);
      digits.push(u > 127 ? yield t.call(digit, u, radix) : asciiDigit(u));
    }
    const v = longValue(text, radix, (i) => digits[i]);
    if (v !== null) return v;
  }
  const c = yield* t.vm.loadClassGen(t, null, NFE);
  if (c.state !== INITIALIZED) yield* t.vm.initGen(t, c);
  throw new JavaThrow(yield t.call(c.methodMap.get("forInputString(Ljava/lang/String;I)Ljava/lang/NumberFormatException;")!, s, radix));
}

// ---- hex and UUID strings ------------------------------------------------------

const hex16 = (v: bigint) => BigInt.asUintN(64, v).toString(16).padStart(16, "0");

function uuidString(t: JThread, self: JObject): JObject {
  const msb = hex16(self[t.vm.keyOf("java/util/UUID", "mostSigBits")] as bigint);
  const lsb = hex16(self[t.vm.keyOf("java/util/UUID", "leastSigBits")] as bigint);
  return t.vm.str(`${msb.slice(0, 8)}-${msb.slice(8, 12)}-${msb.slice(12)}-${lsb.slice(0, 4)}-${lsb.slice(4)}`);
}

const LOWER = "0123456789abcdef", UPPER = "0123456789ABCDEF";

// HexFormat.formatOptDelimiter, its range checked by the callers: null unless
// there is no prefix or suffix and at most a one-byte delimiter
function formatHex(t: JThread, self: JObject, bytes: JArray, from: number, to: number): JObject | null {
  const string = (name: string) => self[t.vm.keyOf("java/util/HexFormat", name)] as JObject;
  const value = (str: JObject) => (str[t.vm.keyOf("java/lang/String", "value")] as JArray).a as Int8Array;
  const delimiter = string("delimiter"), sep = value(delimiter);
  const oneByte = sep.length === 1 && delimiter[t.vm.keyOf("java/lang/String", "coder")] === 0;
  if (value(string("prefix")).length !== 0 || value(string("suffix")).length !== 0 || sep.length !== 0 && !oneByte) return null;
  const digits = self[t.vm.keyOf("java/util/HexFormat", "ucase")] ? UPPER : LOWER;
  const stride = 2 + sep.length, length = (to - from) * stride - sep.length;
  const out = newArrayData("B", length) as Int8Array, src = bytes.a as Int8Array;
  for (let i = from, p = 0; i < to; i++, p += stride) {
    const b = src[i];
    out[p] = digits.charCodeAt((b >> 4) & 15);
    out[p + 1] = digits.charCodeAt(b & 15);
    if (sep.length !== 0 && i + 1 < to) out[p + 2] = sep[0];
  }
  const result = t.vm.newObject(t.vm.loadBootOrFail("java/lang/String"));
  result[t.vm.keyOf("java/lang/String", "value")] = new JArray(t.vm.primArrayClass("B"), out);
  result[t.vm.keyOf("java/lang/String", "coder")] = 0;
  return result;
}

// ---- Long.compress -------------------------------------------------------------

// Integer.compress, from Hacker's Delight 7.4
function compress32(x: number, mask: number): number {
  let m = mask, mk = ~m << 1;
  x &= m;
  for (let i = 0; i < 5; i++) {
    let mp = mk ^ (mk << 1);
    mp ^= mp << 2;
    mp ^= mp << 4;
    mp ^= mp << 8;
    mp ^= mp << 16;
    const mv = mp & m, bits = x & mv;
    m = (m ^ mv) | (mv >>> (1 << i));
    x = (x ^ bits) | (bits >>> (1 << i));
    mk &= ~mp;
  }
  return x;
}

function bitCount(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

const low32 = (v: bigint) => Number(BigInt.asIntN(32, v));

function compress64(x: bigint, mask: bigint): bigint {
  const low = low32(mask), high = low32(mask >> 32n);
  const top = compress32(low32(x >> 32n), high) >>> 0, bottom = compress32(low32(x), low) >>> 0;
  return BigInt.asIntN(64, BigInt(top) << BigInt(bitCount(low)) | BigInt(bottom));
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
  "java/util/UUID.toString()Ljava/lang/String;": (t, [self]) => uuidString(t, self),
  "java/util/HexFormat.formatOptDelimiter([BII)Ljava/lang/String;": (t, [self, bytes, from, to]) => formatHex(t, self, bytes, from, to),
  "java/lang/Long.compress(JJ)J": (_t, [x, mask]) => compress64(x, mask),
  "java/lang/Long.parseLong(Ljava/lang/String;I)J": (t, [s, radix]) => parseLong(t, s, radix),
  "jdk/internal/math/FloatingDecimal.parseDouble(Ljava/lang/String;)D": (t, [s]) => parseFloating(t, s, false),
  "jdk/internal/math/FloatingDecimal.parseFloat(Ljava/lang/String;)F": (t, [s]) => parseFloating(t, s, true),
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
