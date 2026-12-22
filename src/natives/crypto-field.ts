// Poly1305's block loop and P-256's field multiplication on numbers, and
// conditionalAssign: the intpoly methods HotSpot replaces with intrinsics.
// Both arithmetic natives leave the limbs the Java code leaves.

import type { JArray } from "../runtime.ts";
import type { Natives } from "./util.ts";

const PKG = "sun/security/util/math/intpoly/";
const B26 = 2 ** 26, U26 = 2 ** -26, B52 = 2 ** 52, U52 = 2 ** -52;

// ---- Poly1305 ----------------------------------------------------------------

// Column k of a product of 26-bit limbs is high[k] * 2^26 + low[k].
const h = new Float64Array(5), rl = new Float64Array(5);
const high = new Float64Array(9), low = new Int32Array(9);

// little-endian 32-bit word of a byte array
function le(b: Int8Array, p: number): number {
  return (b[p] & 255) | ((b[p + 1] & 255) << 8) | ((b[p + 2] & 255) << 16) | (b[p + 3] << 24);
}

// h = h * rl mod 2^130 - 5, carried as IntegerPolynomial1305.carryReduce does.
// A column can pass 2^53: its low 32 bits are exact from Math.imul, which
// picks the exact value next to the rounded sum.
function multiply1305() {
  for (let k = 0; k < 9; k++) {
    let sum = 0, bits = 0;
    for (let i = Math.max(0, k - 4), end = Math.min(k, 4); i <= end; i++) {
      sum += h[i] * rl[k - i];
      bits = (bits + Math.imul(h[i], rl[k - i])) | 0;
    }
    high[k] = Math.round((sum - (bits >>> 0)) / 4294967296) * 64 + (bits >>> 26);
    low[k] = bits & 0x3ffffff;
  }
  // reduce columns 7 and 8, carry 3 and 4, then reduce 5 and 6
  let v = low[3] + 5 * low[8], c = Math.floor(v * U26);
  const h3 = v - c * B26;
  v = low[4] + c + high[3] + 5 * high[8];
  c = Math.floor(v * U26);
  const h4 = v - c * B26;
  const k5 = c + high[4];
  // carry 0 to 3
  v = low[0] + 5 * (low[5] + k5);
  c = Math.floor(v * U26);
  h[0] = v - c * B26;
  v = low[1] + 5 * low[6] + c + high[0] + 5 * high[5];
  c = Math.floor(v * U26);
  h[1] = v - c * B26;
  v = low[2] + 5 * low[7] + c + high[1] + 5 * high[6];
  c = Math.floor(v * U26);
  h[2] = v - c * B26;
  v = h3 + c + high[2] + 5 * high[7];
  c = Math.floor(v * U26);
  h[3] = v - c * B26;
  h[4] = h4 + c;
}

// Poly1305.processMultipleBlocks: for each block, a = (a + block + 2^128) * r
function poly1305(data: Int8Array, ofs: number, length: number, a: BigInt64Array, r: BigInt64Array) {
  if (length < 16) return;
  for (let i = 0; i < 5; i++) { h[i] = Number(a[i]); rl[i] = Number(r[i]); }
  for (; length >= 16; length -= 16, ofs += 16) {
    const w0 = le(data, ofs), w1 = le(data, ofs + 4), w2 = le(data, ofs + 8), w3 = le(data, ofs + 12);
    h[0] += w0 & 0x3ffffff;
    h[1] += (w0 >>> 26) | ((w1 & 0xfffff) << 6);
    h[2] += (w1 >>> 20) | ((w2 & 0x3fff) << 12);
    h[3] += (w2 >>> 14) | ((w3 & 0xff) << 18);
    h[4] += (w3 >>> 8) | 0x1000000;
    multiply1305();
  }
  for (let i = 0; i < 5; i++) a[i] = BigInt(h[i]);
}

// ---- MontgomeryIntegerPolynomialP256: five 52-bit limbs ---------------------

const da = new Float64Array(10), db = new Float64Array(10), t = new Float64Array(20), u = new Float64Array(5);
// p as 52-bit limbs
const P256_MOD = [B52 - 1, 2 ** 44 - 1, 0, 2 ** 36, 2 ** 48 - 2 ** 16];

// the limb's low 52 bits, as two 26-bit digits
function digits(a: BigInt64Array, d: Float64Array) {
  for (let i = 0; i < 5; i++) {
    let v = Number(a[i]);
    if (!(v >= 0 && v < B52)) v = Number(BigInt.asUintN(52, a[i]));
    const hi = Math.floor(v * U26);
    d[2 * i] = v - hi * B26;
    d[2 * i + 1] = hi;
  }
}

// r = a * b * 2^-260 mod p. HotSpot's x64 intrinsic also reads only the low 52
// bits of each limb. The result is unique, so it has the Java code's limbs.
function p256Mult(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array) {
  digits(a, da);
  digits(b, db);
  t.fill(0);
  for (let i = 0; i < 10; i++) {
    for (let j = 0; j < 10; j++) {
      const s = t[i + j] + da[i] * db[j];
      const c = Math.floor(s * U26);
      t[i + j] = s - c * B26;
      t[i + j + 1] += c;
    }
  }
  // p = -1 + 2^96 + 2^192 - 2^224 + 2^256, so adding m * p with m the lowest
  // digit clears that digit
  for (let i = 0; i < 10; i++) {
    const c = Math.floor(t[i] * U26);
    const m = t[i] - c * B26;
    t[i + 1] += c;
    t[i + 3] += m * 2 ** 18;
    t[i + 7] += m * 2 ** 10;
    t[i + 8] -= m * 2 ** 16;
    t[i + 9] += m * 2 ** 22;
  }
  for (let i = 10; i < 19; i++) {
    const c = Math.floor(t[i] * U26);
    t[i] -= c * B26;
    t[i + 1] += c;
  }
  for (let i = 0; i < 5; i++) u[i] = t[10 + 2 * i] + t[11 + 2 * i] * B26;
  // subtract p once; keep the difference unless it went negative
  let borrow = 0;
  for (let i = 0; i < 5; i++) {
    let v = u[i] - P256_MOD[i] + borrow;
    if (i < 4) {
      borrow = Math.floor(v * U52);
      v -= borrow * B52;
    }
    da[i] = v;
  }
  const from = da[4] < 0 ? u : da;
  for (let i = 0; i < 5; i++) out[i] = BigInt(from[i]);
}

const longs = (a: any) => (a as JArray).a as BigInt64Array;

export const intrinsics: Natives = {
  "com/sun/crypto/provider/Poly1305.processMultipleBlocks([BII[J[J)V": (_t, [, input, ofs, length, a, r]) =>
    poly1305((input as JArray).a as Int8Array, ofs, length, longs(a), longs(r)),
  [`${PKG}MontgomeryIntegerPolynomialP256.mult([J[J[J)V`]: (_t, [, a, b, out]) => p256Mult(longs(a), longs(b), longs(out)),
  // Java's callers pass 0 or 1, which can be a bit of a secret, so both copy
  [`${PKG}IntegerPolynomial.conditionalAssign(I[J[J)V`]: (_t, [set, a, b]) => longs(a).set(longs(set ? b : a)),
};
