// BigInteger and MutableBigInteger arithmetic as intrinsics. As bytecode it runs
// on Java long arithmetic, which compiled code runs as BigInt, one limb at a
// time. Here the linear loops work on int limbs in JS numbers, and whole
// operations on large operands are done as BigInts.
//
// Only methods whose arguments the Java callers have already checked are
// replaced, and operands too large for a BigInt go to the method itself.
// Magnitudes are big-endian int[]: a BigInteger's has no leading
// zeros, a MutableBigInteger's is value[offset, offset + intLen).

import { JArray, newArrayData } from "../runtime.ts";
import type { FieldKey, JObject } from "../runtime.ts";
import type { JVM } from "../jvm.ts";
import type { JThread } from "../thread.ts";
import { bytecode } from "./util.ts";
import type { Natives } from "./util.ts";

const BI = "java/math/BigInteger";
const MBI = "java/math/MutableBigInteger";

const DIVIDE_KNUTH = `${MBI}.divideKnuth(L${MBI};L${MBI};Z)L${MBI};`;
const INVERSE = `${MBI}.mutableModInverse(L${MBI};)L${MBI};`;

// ---- limbs and BigInts --------------------------------------------------------

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

function toBig(a: Int32Array, from: number, len: number): bigint {
  // shifting is the cheaper way for a few words, a hex string for many
  if (len <= 20) {
    let x = 0n;
    for (let i = from; i < from + len; i++) x = (x << 32n) | BigInt(a[i] >>> 0);
    return x;
  }
  let s = "0x";
  for (let i = from; i < from + len; i++) {
    const w = a[i];
    s += HEX[w >>> 24] + HEX[(w >>> 16) & 255] + HEX[(w >>> 8) & 255] + HEX[w & 255];
  }
  return BigInt(s);
}

// the low len words of hex digits s, into a[from..from+len)
function fromHex(s: string, a: Int32Array, from: number, len: number) {
  // hex digits of word i end at e; digits before the string's start are zero
  for (let i = len - 1, e = s.length; i >= 0; i--, e -= 8) {
    let w = 0;
    for (let j = Math.max(0, e - 8); j < e; j++) {
      const c = s.charCodeAt(j);
      w = (w << 4) | (c <= 57 ? c - 48 : c - 87);
    }
    a[from + i] = w;
  }
}

// z[zo, zo + n) = x[xo, xo + n) * k + carry (k and carry unsigned words), plus
// what z already holds when accumulate is set; returns the carry out
function mulWord(x: Int32Array, xo: number, n: number, k: number, z: Int32Array, zo: number, carry: number, accumulate: boolean): number {
  for (let i = n - 1; i >= 0; i--) {
    const a = x[xo + i] >>> 0;
    const lo = Math.imul(a, k) >>> 0;
    // a * k is rounded by less than 2^12, so this rounds to the exact high word
    const hi = Math.round((a * k - lo) / 0x100000000);
    const sum = accumulate ? lo + carry + (z[zo + i] >>> 0) : lo + carry;
    z[zo + i] = sum;
    carry = hi + Math.floor(sum / 0x100000000);
  }
  return carry;
}

// products of at most this many word pairs are faster limb by limb
const SCHOOLBOOK = 1024;

// The most words an operand or product has as a BigInt. V8 holds 2^30 bits, and
// less as a hex string; far below that, Java's algorithms are also the faster
// ones on the sparse values such sizes tend to be.
const MAX_WORDS = 1 << 20;

// z[0, xlen + ylen) = x * y
function multiply(x: Int32Array, xlen: number, y: Int32Array, ylen: number, z: Int32Array) {
  if (xlen * ylen > SCHOOLBOOK && xlen + ylen <= MAX_WORDS) {
    const a = toBig(x, 0, xlen);
    fromHex((a * (x === y && xlen === ylen ? a : toBig(y, 0, ylen))).toString(16), z, 0, xlen + ylen);
    return;
  }
  for (let i = xlen - 1; i >= 0; i--) z[i] = mulWord(y, 0, ylen, x[i] >>> 0, z, i + 1, 0, i !== xlen - 1);
}

// ---- Java objects -------------------------------------------------------------

function intArray(t: JThread, n: number): JArray {
  return new JArray(t.vm.primArrayClass("I"), newArrayData("I", n));
}

// the fields' slots in each VM, looked up once: small divisions are hot
interface Keys { signum: FieldKey; mag: FieldKey; value: FieldKey; offset: FieldKey; intLen: FieldKey }
const slots = new WeakMap<JVM, Keys>();

function keys(t: JThread): Keys {
  let k = slots.get(t.vm);
  if (!k) {
    const of = (cls: string, name: string) => t.vm.keyOf(cls, name);
    slots.set(t.vm, (k = { signum: of(BI, "signum"), mag: of(BI, "mag"), value: of(MBI, "value"), offset: of(MBI, "offset"), intLen: of(MBI, "intLen") }));
  }
  return k;
}

const magOf = (t: JThread, o: JObject) => (o[keys(t).mag] as JArray).a as Int32Array;
const signumOf = (t: JThread, o: JObject) => o[keys(t).signum] as number;

// the magnitude of a BigInteger
function magnitude(t: JThread, o: JObject): bigint {
  const mag = magOf(t, o);
  return toBig(mag, 0, mag.length);
}

function value(t: JThread, o: JObject): bigint {
  const m = magnitude(t, o);
  return signumOf(t, o) < 0 ? -m : m;
}

// new BigInteger(int[] magnitude, int signum), mag without leading zeros
function bigFrom(t: JThread, mag: JArray, signum: number): JObject {
  const o = t.vm.newObject(t.vm.loadBootOrFail(BI));
  o[keys(t).mag] = mag;
  o[keys(t).signum] = mag.a.length === 0 ? 0 : signum;
  return o;
}

function newBig(t: JThread, v: bigint): JObject {
  if (v === 0n) return t.vm.getStatic(t.vm.loadBootOrFail(BI), "ZERO") as JObject;
  const s = (v < 0n ? -v : v).toString(16);
  const mag = intArray(t, Math.ceil(s.length / 8));
  fromHex(s, mag.a as Int32Array, 0, mag.a.length);
  return bigFrom(t, mag, v < 0n ? -1 : 1);
}

interface Mutable { a: Int32Array; off: number; len: number }

function mutable(t: JThread, o: JObject): Mutable {
  const k = keys(t);
  return { a: (o[k.value] as JArray).a as Int32Array, off: o[k.offset] as number, len: o[k.intLen] as number };
}

function mutableValue(t: JThread, o: JObject): bigint {
  const m = mutable(t, o);
  return toBig(m.a, m.off, m.len);
}

function setExtent(t: JThread, o: JObject, offset: number, intLen: number) {
  const k = keys(t);
  o[k.offset] = offset;
  o[k.intLen] = intLen;
}

// o = v >= 0, from offset 0, in its own array when that is long enough
function setMutable(t: JThread, o: JObject, v: bigint) {
  // one and two word values, the common ones, need no hex string
  const s = v >> 64n === 0n ? null : v.toString(16);
  const n = s !== null ? Math.ceil(s.length / 8) : v === 0n ? 0 : v >> 32n === 0n ? 1 : 2;
  const old = o[keys(t).value] as JArray | null;
  let a = old?.a as Int32Array | undefined;
  if (a === undefined || a.length < n) {
    const fresh = intArray(t, Math.max(n, 1));
    o[keys(t).value] = fresh;
    a = fresh.a as Int32Array;
  } else a.fill(0);
  if (s !== null) fromHex(s, a, 0, n);
  else if (n !== 0) {
    a[n - 1] = Number(BigInt.asIntN(32, v));
    if (n === 2) a[0] = Number(v >> 32n);
  }
  setExtent(t, o, 0, n);
}

function newMutable(t: JThread, v: bigint): JObject {
  const o = t.vm.newObject(t.vm.loadBootOrFail(MBI));
  setMutable(t, o, v);
  return o;
}

function newWord(t: JThread, w: number): JObject {
  const o = t.vm.newObject(t.vm.loadBootOrFail(MBI));
  const value = intArray(t, 1);
  (value.a as Int32Array)[0] = w;
  o[keys(t).value] = value;
  setExtent(t, o, 0, w === 0 ? 0 : 1);
  return o;
}

// ---- division, roots and powers ------------------------------------------------

// quotient = self / d for a one-word d > 0, as MutableBigInteger.divideOneWord;
// returns the remainder
function divideWord(t: JThread, self: JObject, d: number, quotient: JObject): number {
  const { a, off, len } = mutable(t, self);
  let q = mutable(t, quotient).a;
  if (len !== 1 && q.length < len) {
    const fresh = intArray(t, len);
    quotient[keys(t).value] = fresh;
    q = fresh.a as Int32Array;
  }
  let rem = 0;
  if (len === 1) {
    const w = a[off] >>> 0;
    rem = w % d;
    q[0] = (w - rem) / d;
  } else {
    // sixteen bits at a time, so that rem * 2^16 stays exact
    for (let i = 0; i < len; i++) {
      const w = a[off + i];
      let part = rem * 0x10000 + (w >>> 16);
      const high = Math.floor(part / d);
      part = (part - high * d) * 0x10000 + (w & 0xffff);
      const low = Math.floor(part / d);
      rem = part - low * d;
      q[i] = high * 0x10000 + low;
    }
  }
  let from = 0;
  while (from < len && q[from] === 0) from++;
  setExtent(t, quotient, from === len ? 0 : from, len - from);
  return rem;
}

// quotient = self / divisor > 0; the remainder, or null when it is not wanted
function divide(t: JThread, self: JObject, divisor: bigint, quotient: JObject, needRemainder: unknown): JObject | null {
  const a = mutableValue(t, self);
  setMutable(t, quotient, a / divisor);
  return needRemainder ? newMutable(t, a % divisor) : null;
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    const r = a % b;
    a = b;
    b = r;
  }
  return a;
}

// a^-1 mod m, or null when there is none
function modInverse(a: bigint, m: bigint): bigint | null {
  let r0 = m, r1 = a % m, s0 = 0n, s1 = 1n;
  while (r1 !== 0n) {
    const q = r0 / r1, r = r0 - q * r1, s = s0 - q * s1;
    r0 = r1;
    r1 = r;
    s0 = s1;
    s1 = s;
  }
  if (r0 !== 1n) return null;
  return s0 < 0n ? s0 + m : s0;
}

// floor(sqrt(n)) of n < 2^bits: the root of the top half, then one Newton step
function isqrt(n: bigint, bits: number): bigint {
  if (bits <= 52) return BigInt(Math.floor(Math.sqrt(Number(n))));
  const k = (bits - 1) >> 2;
  let x = isqrt(n >> BigInt(2 * k), bits - 2 * k) << BigInt(k);
  x = (x + n / x) >> 1n;
  while (x * x > n) x--;
  return x;
}

// b^e mod m for 0 <= b < m and e > 0, four exponent bits at a time when long
function modPow(b: bigint, e: bigint, m: bigint): bigint {
  const hex = e.toString(16);
  if (hex.length <= 8) {
    let r = b;
    const bits = e.toString(2);
    for (let i = 1; i < bits.length; i++) {
      r = r * r % m;
      if (bits[i] === "1") r = r * b % m;
    }
    return r;
  }
  const powers = [1n, b];
  for (let i = 2; i < 16; i++) powers.push(powers[i - 1] * b % m);
  let r = powers[parseInt(hex[0], 16)];
  for (let i = 1; i < hex.length; i++) {
    for (let j = 0; j < 4; j++) r = r * r % m;
    const d = parseInt(hex[i], 16);
    if (d !== 0) r = r * powers[d] % m;
  }
  return r;
}

// BigInteger.lucasLehmerSequence: u_k of the sequence with D = z, mod n
function lucas(z: number, k: bigint, n: bigint): bigint {
  const d = BigInt(z);
  const mod = (x: bigint) => {
    const r = x % n;
    return r < 0n ? r + n : r;
  };
  const half = (x: bigint) => (x & 1n ? x - n : x) >> 1n;
  let u = 1n, v = 1n;
  const bits = k.toString(2);
  for (let i = 1; i < bits.length; i++) {
    const u2 = mod(u * v);
    v = half(mod(v * v + d * u * u));
    u = u2;
    if (bits[i] === "1") {
      const next = half(mod(u + v));
      v = half(mod(v + d * u));
      u = next;
    }
  }
  return u;
}

// ---- intrinsics ----------------------------------------------------------------

function square(t: JThread, x: JObject): JObject {
  const m = magnitude(t, x);
  return newBig(t, m * m);
}

const length = (t: JThread, o: JObject) => magOf(t, o).length;
const intLen = (t: JThread, o: JObject) => o[keys(t).intLen] as number;
type Covers = (t: JThread, args: any[]) => boolean;
const productFits: Covers = (t, [x, y]) => length(t, x) + length(t, y) <= MAX_WORDS;
const squareFits: Covers = (t, [x]) => 2 * length(t, x) <= MAX_WORDS;
const dividendFits: Covers = (t, [self]) => intLen(t, self) <= MAX_WORDS;

// the arguments an intrinsic below covers, where it does not cover all
const limits: Record<string, Covers> = {
  [`${BI}.multiplyKaratsuba(L${BI};L${BI};)L${BI};`]: productFits,
  [`${BI}.multiplyToomCook3(L${BI};L${BI};ZI)L${BI};`]: productFits,
  [`${BI}.squareKaratsuba()L${BI};`]: squareFits,
  [`${BI}.squareToomCook3(ZI)L${BI};`]: squareFits,
  [`${BI}.toString(I)Ljava/lang/String;`]: (t, [self]) => length(t, self) <= MAX_WORDS,
  [`${BI}.oddModPow(L${BI};L${BI};)L${BI};`]: (t, [, , z]) => 2 * length(t, z) <= MAX_WORDS,
  [`${BI}.lucasLehmerSequence(IL${BI};L${BI};)L${BI};`]: (t, [, , n]) => 2 * length(t, n) <= MAX_WORDS,
  // a one-word divisor takes the limb loop, at any length
  [DIVIDE_KNUTH]: (t, [self, b]) => intLen(t, b) === 1 || intLen(t, self) <= MAX_WORDS,
  [`${MBI}.divideAndRemainderBurnikelZiegler(L${MBI};L${MBI};)L${MBI};`]: dividendFits,
  [`${MBI}.divideLongMagnitude(JL${MBI};)L${MBI};`]: dividendFits,
  [INVERSE]: (t, [, p]) => intLen(t, p) <= MAX_WORDS,
  [`${MBI}.hybridGCD(L${MBI};)L${MBI};`]: (t, [self, b]) => intLen(t, self) <= MAX_WORDS && intLen(t, b) <= MAX_WORDS,
  [`${MBI}.sqrtRem(Z)[L${MBI};`]: dividendFits,
};

export const intrinsics: Natives = {
  [`${BI}.add([I[I)[I`]: (t, [x, y]) => {
    let a = x.a as Int32Array, b = y.a as Int32Array;
    if (a.length < b.length) [a, b] = [b, a];
    const sum = intArray(t, a.length), r = sum.a as Int32Array;
    let carry = 0;
    for (let i = a.length - 1, j = b.length - 1; i >= 0; i--, j--) {
      const s = (a[i] >>> 0) + (j >= 0 ? b[j] >>> 0 : 0) + carry;
      r[i] = s;
      carry = s > 0xffffffff ? 1 : 0;
    }
    if (carry === 0) return sum;
    const longer = intArray(t, a.length + 1);
    (longer.a as Int32Array).set(r, 1);
    (longer.a as Int32Array)[0] = 1;
    return longer;
  },
  // big - little, big the larger magnitude; leading zeros stay
  [`${BI}.subtract([I[I)[I`]: (t, [x, y]) => {
    const a = x.a as Int32Array, b = y.a as Int32Array;
    const out = intArray(t, a.length), r = out.a as Int32Array;
    let borrow = 0;
    for (let i = a.length - 1, j = b.length - 1; i >= 0; i--, j--) {
      const d = (a[i] >>> 0) - (j >= 0 ? b[j] >>> 0 : 0) - borrow;
      r[i] = d;
      borrow = d < 0 ? 1 : 0;
    }
    return out;
  },

  [`${BI}.implMultiplyToLen([II[II[I)[I`]: (_t, [x, xlen, y, ylen, z]) => {
    multiply(x.a, xlen, y.a, ylen, z.a);
    return z;
  },
  [`${BI}.implSquareToLen([II[II)[I`]: (_t, [x, len, z]) => {
    multiply(x.a, len, x.a, len, z.a);
    return z;
  },
  // the sizes above the Karatsuba thresholds
  [`${BI}.multiplyKaratsuba(L${BI};L${BI};)L${BI};`]: (t, [x, y]) => newBig(t, value(t, x) * value(t, y)),
  [`${BI}.multiplyToomCook3(L${BI};L${BI};ZI)L${BI};`]: (t, [x, y]) => newBig(t, value(t, x) * value(t, y)),
  [`${BI}.squareKaratsuba()L${BI};`]: (t, [self]) => square(t, self),
  [`${BI}.squareToomCook3(ZI)L${BI};`]: (t, [self]) => square(t, self),

  // x = x * y + z, the carry out dropped
  [`${BI}.destructiveMulAdd([III)V`]: (_t, [x, y, z]) => {
    mulWord(x.a, 0, x.a.length, y >>> 0, x.a, 0, z >>> 0, false);
  },

  // newArr[newIdx...] = the int pairs of oldArr shifted by shiftCount, ranges checked by the callers
  [`${BI}.shiftLeftImplWorker([I[IIII)V`]: (_t, [to, from, at, shift, n]) => {
    const out = to.a as Int32Array, x = from.a as Int32Array;
    for (let i = 0; i < n; i++) out[at + i] = (x[i] << shift) | (x[i + 1] >>> (32 - shift));
  },
  [`${BI}.shiftRightImplWorker([I[IIII)V`]: (_t, [to, from, at, shift, n]) => {
    const out = to.a as Int32Array, x = from.a as Int32Array;
    for (let i = n, j = at === 0 ? n - 1 : n; j >= at; i--, j--) out[j] = (x[i] >>> shift) | (x[i - 1] << (32 - shift));
  },

  [`${BI}.toString(I)Ljava/lang/String;`]: (t, [self, radix]) =>
    t.vm.str(value(t, self).toString(radix < 2 || radix > 36 ? 10 : radix)),
  // this^y mod z for odd z and 0 <= this < z
  [`${BI}.oddModPow(L${BI};L${BI};)L${BI};`]: (t, [self, y, z]) =>
    newBig(t, modPow(magnitude(t, self), magnitude(t, y), magnitude(t, z))),
  [`${BI}.lucasLehmerSequence(IL${BI};L${BI};)L${BI};`]: (t, [z, k, n]) =>
    newBig(t, lucas(z, value(t, k), value(t, n))),

  [DIVIDE_KNUTH]: (t, [self, b, quotient, needRemainder]) => {
    const { a, off, len } = mutable(t, b);
    // the Java method throws
    if (len === 0) return bytecode(t, DIVIDE_KNUTH, [self, b, quotient, needRemainder]);
    if (len > 1) return divide(t, self, toBig(a, off, len), quotient, needRemainder);
    const rem = divideWord(t, self, a[off] >>> 0, quotient);
    return needRemainder ? newWord(t, rem) : null;
  },
  [`${MBI}.divideAndRemainderBurnikelZiegler(L${MBI};L${MBI};)L${MBI};`]: (t, [self, b, quotient]) => {
    // as Java: a shorter dividend is returned itself as the remainder
    if (mutable(t, self).len < mutable(t, b).len) {
      setExtent(t, quotient, 0, 0);
      return self;
    }
    return divide(t, self, mutableValue(t, b), quotient, true);
  },
  [`${MBI}.divideLongMagnitude(JL${MBI};)L${MBI};`]: (t, [self, v, quotient]) =>
    divide(t, self, BigInt.asUintN(64, v), quotient, true),
  [`${MBI}.divideOneWord(IL${MBI};)I`]: (t, [self, divisor, quotient]) => divideWord(t, self, divisor >>> 0, quotient) | 0,

  // BigInteger.modInverse calls it with this < p
  [INVERSE]: (t, [self, p]) => {
    const inverse = modInverse(mutableValue(t, self), mutableValue(t, p));
    return inverse === null ? bytecode(t, INVERSE, [self, p]) : newMutable(t, inverse);
  },
  [`${MBI}.hybridGCD(L${MBI};)L${MBI};`]: (t, [self, b]) =>
    newMutable(t, gcd(mutableValue(t, self), mutableValue(t, b))),
  [`${MBI}.sqrtRem(Z)[L${MBI};`]: (t, [self, needRemainder]) => {
    const { a, off, len } = mutable(t, self);
    const n = toBig(a, off, len);
    const root = isqrt(n, len === 0 ? 0 : 32 * len - Math.clz32(a[off]));
    return t.vm.newObjectArray(MBI, [newMutable(t, root), needRemainder ? newMutable(t, n - root * root) : null]);
  },
};

for (const [key, covers] of Object.entries(limits)) {
  const run = intrinsics[key];
  intrinsics[key] = (t, args) => covers(t, args) ? run(t, args) : bytecode(t, key, args);
}
