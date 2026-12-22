// mult, square and reduce of the elliptic-curve fields whose Java methods are
// too large for the JS engine to optimize over longs. These run the same steps
// on numbers, so they leave the same limbs.

import type { JArray } from "../runtime.ts";
import type { Natives } from "./util.ts";

const PKG = "sun/security/util/math/intpoly/";

// One term of a field's reduceIn(limbs, v, i), with t = coeff * v:
// limbs[i + at] += (t << shift) & mask and limbs[i + at + 1] += t >> (bits - shift),
// both negated for a sign of -1. A shift of -1 adds v to limbs[i + at] whole.
type Term = [sign: number, coeff: number, shift: number, at: number];

// The order fields: every coefficient has one shift, at consecutive limbs.
const run = (shift: number, at: number, ...coeffs: number[]): Term[] => coeffs.map((c, i) => [1, c, shift, at + i]);

// The steps of carryReduce after a product (mul) and of reduce (red):
// "C3-5" carries out of limbs 3, 4 and 5 and "R17" reduces limb 17 away.
const FIELDS: [name: string, bits: number, limbs: number, terms: Term[], mul: string, red: string][] = [
  ["IntegerPolynomial448", 28, 16, [[1, 1, -1, -8], [1, 1, -1, -16]], "R24-30 R20-23 C14-15 R16-19 C0-14", "C14-15 R16 C0-14"],
  ["IntegerPolynomialP384", 28, 14, [[1, 1, 24, -10], [1, 1, 20, -11], [-1, 1, 12, -13], [1, 1, 8, -14]], "R26-14 C12-13 R14 C0-12", "C12-13 R14 C0-12"],
  ["IntegerPolynomialP521", 28, 19, [[1, 1, 11, -19]], "R36-19 C17-18 R19 C0-17", "C17-18 R19 C0-17"],
  ["P384OrderField", 28, 14, run(8, -14, 54187661, 20867411, -10975981, -14361739, 35694566, 132168845, 3710130),
    "C0-26 R27-14 C0-13 R14 C0-12", "C0-13 R14 C0-12"],
  ["P521OrderField", 28, 19, run(11, -19, -20472841, -117141993, 62411077, 56915814, -97532854, -76509338, 75510783, 67962521, -25593732, 91),
    "C0-36 R37-28 C19-26 R27-19 C0-18 R19 C0-17", "C0-18 R19 C0-17"],
  ["Curve448OrderField", 28, 16, [...run(2, -16, 78101261, -126626091, -93279523, 64542500, -110109037, -77262179, 104575269, -130851391), [1, 1, 2, -8]],
    "C0-30 R31-16 C0-15 R16 C0-14", "C0-15 R16 C0-14"],
];

// a carry out of limb p is p, a reduction of limb p is ~p
function steps(program: string): number[] {
  return program.split(" ").flatMap((s) => {
    const [from, to = from] = s.slice(1).split("-").map(Number);
    const way = to < from ? -1 : 1;
    return Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => (s[0] === "C" ? from + way * i : ~(from + way * i)));
  });
}

interface Field { bits: number; limbs: number; terms: Term[] }

// Limb p of the value being reduced is q[p] * 2^bits + r[p], both exact, so
// that 64-bit values need no BigInt. Shared: these natives never yield.
const q = new Float64Array(40), r = new Float64Array(40);
const av = new Float64Array(19), bv = new Float64Array(19);

function carryReduce(f: Field, program: number[], out: BigInt64Array) {
  const { bits, limbs, terms } = f;
  const base = 2 ** bits, half = base / 2, unit = 1 / base;
  for (const step of program) {
    if (step >= 0) {
      // rounds to the nearest, leaving a signed remainder
      const k = Math.floor((r[step] + half) * unit);
      r[step + 1] += q[step] + k;
      r[step] -= k * base;
      q[step] = 0;
      continue;
    }
    const p = ~step;
    const k = Math.floor(r[p] * unit);
    const vq = q[p] + k, vr = r[p] - k * base; // 0 <= vr < base
    q[p] = 0;
    r[p] = 0;
    for (let i = 0; i < terms.length; i++) {
      const [sign, coeff, shift, at] = terms[i];
      const j = p + at;
      if (shift < 0) {
        q[j] += vq;
        r[j] += vr;
        continue;
      }
      // t = coeff * v as tq * base + tr; coeff * vr can pass 2^53, so it is
      // taken in two 14-bit halves of vr
      const x = coeff * (vr >>> 14), split = base / 16384;
      const xq = Math.floor(x / split);
      let tr = (x - xq * split) * 16384 + coeff * (vr & 16383);
      const c = Math.floor(tr * unit);
      const tq = coeff * vq + xq + c;
      tr -= c * base;
      // t >> (bits - shift) can pass 2^53 too
      const s = base / (1 << shift);
      const top = Math.floor(tr / s), th = Math.floor(tq / s);
      r[j] += sign * (tr - top * s) * (1 << shift);
      q[j + 1] += sign * th;
      r[j + 1] += sign * ((tq - th * s) * (1 << shift) + top);
    }
  }
  for (let i = 0; i < limbs; i++) out[i] = BigInt(q[i] * base + r[i]);
}

// Java limbs going into a multiplication fit in an int. A column of the
// product can pass 2^53: its low 32 bits are exact from Math.imul, which picks
// the exact value next to the rounded sum.
function mult(f: Field, program: number[], a: BigInt64Array, b: BigInt64Array, out: BigInt64Array) {
  const { bits, limbs } = f;
  for (let i = 0; i < limbs; i++) av[i] = Number(a[i]);
  if (a !== b) for (let i = 0; i < limbs; i++) bv[i] = Number(b[i]);
  const y = a === b ? av : bv;
  const columns = 2 * limbs - 1, high = 2 ** (32 - bits), mask = (1 << bits) - 1;
  for (let k = 0; k < columns; k++) {
    let sum = 0, low = 0;
    for (let i = Math.max(0, k - limbs + 1), end = Math.min(k, limbs - 1); i <= end; i++) {
      sum += av[i] * y[k - i];
      low = (low + Math.imul(av[i], y[k - i])) | 0;
    }
    q[k] = Math.round((sum - (low >>> 0)) / 4294967296) * high + (low >>> bits);
    r[k] = low & mask;
  }
  q.fill(0, columns, columns + 2);
  r.fill(0, columns, columns + 2);
  carryReduce(f, program, out);
}

function reduce(f: Field, program: number[], a: BigInt64Array) {
  q.fill(0);
  r.fill(0);
  // limbs times a small integer can pass 2^53
  for (let i = 0; i < f.limbs; i++) {
    const v = Number(a[i]);
    if (Number.isSafeInteger(v)) r[i] = v;
    else {
      q[i] = Number(a[i] >> BigInt(f.bits));
      r[i] = Number(BigInt.asUintN(f.bits, a[i]));
    }
  }
  carryReduce(f, program, a);
}

const longs = (a: any) => (a as JArray).a as BigInt64Array;

export const intrinsics: Natives = {};
for (const [name, bits, limbs, terms, mul, red] of FIELDS) {
  const f: Field = { bits, limbs, terms }, m = steps(mul), d = steps(red);
  intrinsics[`${PKG}${name}.mult([J[J[J)V`] = (_t, [, a, b, out]) => mult(f, m, longs(a), longs(b), longs(out));
  intrinsics[`${PKG}${name}.square([J[J)V`] = (_t, [, a, out]) => mult(f, m, longs(a), longs(a), longs(out));
  intrinsics[`${PKG}${name}.reduce([J)V`] = (_t, [, a]) => reduce(f, d, longs(a));
}
