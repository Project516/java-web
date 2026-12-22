// AES, its ECB, CBC and CTR loops, GHASH and ChaCha20: the cipher methods
// HotSpot replaces with intrinsics.

import type { FieldKey, JArray, JObject } from "../runtime.ts";
import type { JThread, NativeGen, Request } from "../thread.ts";
import type { JVM } from "../jvm.ts";
import type { Natives } from "./util.ts";

const PKG = "com/sun/crypto/provider/";
const AES = `${PKG}AESCrypt`;

// big-endian 32-bit word of a byte array
export function word(b: Int8Array, p: number): number {
  return (b[p] << 24) | ((b[p + 1] & 255) << 16) | ((b[p + 2] & 255) << 8) | (b[p + 3] & 255);
}

const bytes = (a: any) => (a as JArray).a as Int8Array;

// field slots, per VM
const slots = new WeakMap<JVM, Map<string, FieldKey>>();
export function field(t: JThread, self: JObject, cls: string, name: string): any {
  return self[slot(t, cls, name)];
}
function slot(t: JThread, cls: string, name: string): FieldKey {
  let m = slots.get(t.vm);
  if (!m) slots.set(t.vm, (m = new Map()));
  let key = m.get(cls + name);
  if (key === undefined) m.set(cls + name, (key = t.vm.keyOf(cls, name)));
  return key;
}

// ---- AES --------------------------------------------------------------------

// AESCrypt's round tables and the slots of its key schedule fields
interface Aes {
  T1: Int32Array; T2: Int32Array; T3: Int32Array; T4: Int32Array; S: Int8Array;
  T5: Int32Array; T6: Int32Array; T7: Int32Array; T8: Int32Array; Si: Int8Array;
  K: FieldKey; limit: FieldKey;
}
const aesTables = new WeakMap<JVM, Aes>();
function aes(t: JThread, self: JObject): Aes {
  let a = aesTables.get(t.vm);
  if (!a) {
    const table = (name: string) => (t.vm.getStatic(self.cls, name) as JArray).a as any;
    a = {
      T1: table("T1"), T2: table("T2"), T3: table("T3"), T4: table("T4"), S: table("S"),
      T5: table("T5"), T6: table("T6"), T7: table("T7"), T8: table("T8"), Si: table("Si"),
      K: t.vm.keyOf(AES, "K"), limit: t.vm.keyOf(AES, "limit"),
    };
    aesTables.set(t.vm, a);
  }
  return a;
}

// the last round's four output bytes for one column
function lastRound(out: Int8Array, o: number, S: Int8Array, a: number, b: number, c: number, d: number, k: number) {
  out[o] = S[a >>> 24] ^ (k >>> 24);
  out[o + 1] = S[(b >>> 16) & 255] ^ (k >>> 16);
  out[o + 2] = S[(c >>> 8) & 255] ^ (k >>> 8);
  out[o + 3] = S[d & 255] ^ k;
}

// AESCrypt.implEncryptBlock and implDecryptBlock. Like HotSpot's intrinsics
// they do no bounds checks: their callers (FeedbackCipher and the modes) do.
function encryptBlock(a: Aes, K: Int32Array, limit: number, inp: Int8Array, i: number, out: Int8Array, o: number) {
  const { T1, T2, T3, T4, S } = a;
  let t0 = word(inp, i) ^ K[0], t1 = word(inp, i + 4) ^ K[1], t2 = word(inp, i + 8) ^ K[2], t3 = word(inp, i + 12) ^ K[3];
  let k = 4;
  while (k < limit) {
    const a0 = T1[t0 >>> 24] ^ T2[(t1 >>> 16) & 255] ^ T3[(t2 >>> 8) & 255] ^ T4[t3 & 255] ^ K[k];
    const a1 = T1[t1 >>> 24] ^ T2[(t2 >>> 16) & 255] ^ T3[(t3 >>> 8) & 255] ^ T4[t0 & 255] ^ K[k + 1];
    const a2 = T1[t2 >>> 24] ^ T2[(t3 >>> 16) & 255] ^ T3[(t0 >>> 8) & 255] ^ T4[t1 & 255] ^ K[k + 2];
    t3 = T1[t3 >>> 24] ^ T2[(t0 >>> 16) & 255] ^ T3[(t1 >>> 8) & 255] ^ T4[t2 & 255] ^ K[k + 3];
    t0 = a0; t1 = a1; t2 = a2;
    k += 4;
  }
  lastRound(out, o, S, t0, t1, t2, t3, K[k]);
  lastRound(out, o + 4, S, t1, t2, t3, t0, K[k + 1]);
  lastRound(out, o + 8, S, t2, t3, t0, t1, K[k + 2]);
  lastRound(out, o + 12, S, t3, t0, t1, t2, K[k + 3]);
}

// The decryption schedule starts with the last round key.
function decryptBlock(a: Aes, K: Int32Array, limit: number, inp: Int8Array, i: number, out: Int8Array, o: number) {
  const { T5, T6, T7, T8, Si } = a;
  let t0 = word(inp, i) ^ K[4], t1 = word(inp, i + 4) ^ K[5], t2 = word(inp, i + 8) ^ K[6], t3 = word(inp, i + 12) ^ K[7];
  for (let k = 8; k <= limit; k += 4) {
    const a0 = T5[t0 >>> 24] ^ T6[(t3 >>> 16) & 255] ^ T7[(t2 >>> 8) & 255] ^ T8[t1 & 255] ^ K[k];
    const a1 = T5[t1 >>> 24] ^ T6[(t0 >>> 16) & 255] ^ T7[(t3 >>> 8) & 255] ^ T8[t2 & 255] ^ K[k + 1];
    const a2 = T5[t2 >>> 24] ^ T6[(t1 >>> 16) & 255] ^ T7[(t0 >>> 8) & 255] ^ T8[t3 & 255] ^ K[k + 2];
    t3 = T5[t3 >>> 24] ^ T6[(t2 >>> 16) & 255] ^ T7[(t1 >>> 8) & 255] ^ T8[t0 & 255] ^ K[k + 3];
    t0 = a0; t1 = a1; t2 = a2;
  }
  lastRound(out, o, Si, t0, t3, t2, t1, K[0]);
  lastRound(out, o + 4, Si, t1, t0, t3, t2, K[1]);
  lastRound(out, o + 8, Si, t2, t1, t0, t3, K[2]);
  lastRound(out, o + 12, Si, t3, t2, t1, t0, K[3]);
}

// ---- modes ------------------------------------------------------------------

// One block of the cipher under a mode: AES runs here; for any other it returns
// the call of its Java method, for the loop to yield.
type Block = (inp: JArray, i: number, out: JArray, o: number) => Request | void;

interface Mode { block: Block; size: number; isAes: boolean }

function mode(t: JThread, self: JObject, decrypt: boolean): Mode {
  const cipher = field(t, self, `${PKG}FeedbackCipher`, "embeddedCipher") as JObject;
  const size = field(t, self, `${PKG}FeedbackCipher`, "blockSize") as number;
  if (cipher.cls.name !== AES) {
    const name = decrypt ? "decryptBlock" : "encryptBlock";
    return { size, isAes: false, block: (inp, i, out, o) => t.callVirtual(cipher, name, "([BI[BI)V", inp, i, out, o) };
  }
  const a = aes(t, cipher), K = (cipher[a.K] as JArray).a as Int32Array, limit = cipher[a.limit] as number;
  const run = decrypt ? decryptBlock : encryptBlock;
  return { size, isAes: true, block: (inp, i, out, o) => run(a, K, limit, bytes(inp), i, bytes(out), o) };
}

// with AES the loop never yields, so it runs to its result at once
const start = (m: Mode, loop: NativeGen) => (m.isAes ? loop.next().value : loop);

function* ecb(m: Mode, inp: JArray, i: number, len: number, out: JArray, o: number): NativeGen {
  for (let n = len; n >= m.size; n -= m.size, i += m.size, o += m.size) {
    const call = m.block(inp, i, out, o);
    if (call) yield call;
  }
  return len;
}

function* cbcEncrypt(m: Mode, k: JArray, r: JArray, inp: JArray, i: number, len: number, out: JArray, o: number): NativeGen {
  const x = bytes(k), prev = bytes(r), p = bytes(inp), c = bytes(out);
  for (const end = i + len; i < end; i += m.size, o += m.size) {
    for (let j = 0; j < m.size; j++) x[j] = p[i + j] ^ prev[j];
    const call = m.block(k, 0, out, o);
    if (call) yield call;
    for (let j = 0; j < m.size; j++) prev[j] = c[o + j];
  }
  return len;
}

function* cbcDecrypt(m: Mode, k: JArray, r: JArray, inp: JArray, i: number, len: number, out: JArray, o: number): NativeGen {
  const x = bytes(k), prev = bytes(r), c = bytes(inp), p = bytes(out);
  for (const end = i + len; i < end; i += m.size, o += m.size) {
    const call = m.block(inp, i, k, 0);
    if (call) yield call;
    for (let j = 0; j < m.size; j++) p[o + j] = x[j] ^ prev[j];
    for (let j = 0; j < m.size; j++) prev[j] = c[i + j];
  }
  return len;
}

function* ctr(t: JThread, self: JObject, m: Mode, inp: JArray, i: number, len: number, out: JArray, o: number): NativeGen {
  const cls = `${PKG}CounterMode`;
  const counter = field(t, self, cls, "counter") as JArray, pad = field(t, self, cls, "encryptedCounter") as JArray;
  const usedSlot = slot(t, cls, "used");
  const c = bytes(counter), e = bytes(pad), src = bytes(inp), dst = bytes(out);
  let used = self[usedSlot] as number;
  for (let left = len; left > 0; ) {
    if (used >= m.size) {
      const call = m.block(counter, 0, pad, 0);
      if (call) yield call;
      for (let j = c.length - 1; j >= 0 && ++c[j] === 0; j--);
      used = 0;
    }
    const n = Math.min(left, m.size - used);
    for (let j = 0; j < n; j++) dst[o++] = src[i++] ^ e[used++];
    left -= n;
  }
  self[usedSlot] = used;
  return len;
}

function cbc(t: JThread, decrypt: boolean, [self, inp, i, len, out, o]: any[]) {
  const m = mode(t, self, decrypt), cls = `${PKG}CipherBlockChaining`;
  const k = field(t, self, cls, "k") as JArray, r = field(t, self, cls, "r") as JArray;
  return start(m, (decrypt ? cbcDecrypt : cbcEncrypt)(m, k, r, inp, i, len, out, o));
}

function ecbStart(t: JThread, decrypt: boolean, [self, inp, i, len, out, o]: any[]) {
  const m = mode(t, self, decrypt);
  return start(m, ecb(m, inp, i, len, out, o));
}

// ---- GHASH ------------------------------------------------------------------

// Shoup's 8-bit tables. In GCM's bit order multiplying by x shifts right;
// REDUCE[b] is what the byte b adds back after it is shifted out.
const REDUCE = Int32Array.from({ length: 256 }, (_, b) => {
  let r = 0;
  for (let i = 0; i < 8; i++) if ((b >> i) & 1) r ^= 0xe1000000 >>> (7 - i);
  return r;
});

// H times each byte, as four words, cached on the subkey table it came from
const tables = new WeakMap<BigInt64Array, { h0: bigint; h1: bigint; m: Int32Array }>();
function table(subkey: BigInt64Array): Int32Array {
  const h0 = subkey[0], h1 = subkey[1];
  const hit = tables.get(subkey);
  if (hit && hit.h0 === h0 && hit.h1 === h1) return hit.m;
  const m = new Int32Array(1024);
  let v0 = Number(BigInt.asIntN(32, h0 >> 32n)), v1 = Number(BigInt.asIntN(32, h0));
  let v2 = Number(BigInt.asIntN(32, h1 >> 32n)), v3 = Number(BigInt.asIntN(32, h1));
  for (let bit = 128; bit > 0; bit >>= 1) {
    m[4 * bit] = v0; m[4 * bit + 1] = v1; m[4 * bit + 2] = v2; m[4 * bit + 3] = v3;
    const carry = v3 & 1;
    v3 = (v3 >>> 1) | (v2 << 31);
    v2 = (v2 >>> 1) | (v1 << 31);
    v1 = (v1 >>> 1) | (v0 << 31);
    v0 = (v0 >>> 1) ^ (0xe1000000 & -carry);
  }
  for (let high = 2; high < 256; high <<= 1) {
    for (let low = 1; low < high; low++) {
      for (let j = 0; j < 4; j++) m[4 * (high + low) + j] = m[4 * high + j] ^ m[4 * low + j];
    }
  }
  tables.set(subkey, { h0, h1, m });
  return m;
}

// GHASH.processBlocks
function ghash(data: Int8Array, ofs: number, blocks: number, state: BigInt64Array, subkey: BigInt64Array) {
  if (blocks <= 0) return;
  const m = table(subkey);
  let z0 = Number(BigInt.asIntN(32, state[0] >> 32n)), z1 = Number(BigInt.asIntN(32, state[0]));
  let z2 = Number(BigInt.asIntN(32, state[1] >> 32n)), z3 = Number(BigInt.asIntN(32, state[1]));
  const x = new Int32Array(4);
  for (; blocks > 0; blocks--, ofs += 16) {
    x[0] = z0 ^ word(data, ofs); x[1] = z1 ^ word(data, ofs + 4);
    x[2] = z2 ^ word(data, ofs + 8); x[3] = z3 ^ word(data, ofs + 12);
    z0 = z1 = z2 = z3 = 0;
    for (let w = 3; w >= 0; w--) {
      for (let shift = 0; shift < 32; shift += 8) {
        const rem = z3 & 255, at = ((x[w] >>> shift) & 255) << 2;
        z3 = ((z3 >>> 8) | (z2 << 24)) ^ m[at + 3];
        z2 = ((z2 >>> 8) | (z1 << 24)) ^ m[at + 2];
        z1 = ((z1 >>> 8) | (z0 << 24)) ^ m[at + 1];
        z0 = (z0 >>> 8) ^ REDUCE[rem] ^ m[at];
      }
    }
  }
  state[0] = (BigInt(z0) << 32n) | BigInt(z1 >>> 0);
  state[1] = (BigInt(z2) << 32n) | BigInt(z3 >>> 0);
}

// ---- ChaCha20 ----------------------------------------------------------------

const words = new Int32Array(16);

// ChaCha20Cipher.implChaCha20Block: four blocks of key stream a call, which the
// caller allows for, as HotSpot's vector intrinsics do
function chaCha20(state: Int32Array, out: Int8Array): number {
  const cc = words;
  for (let block = 0, p = 0; block < 4; block++) {
    const counter = (state[12] + block) | 0;
    let x0 = state[0], x1 = state[1], x2 = state[2], x3 = state[3];
    let x4 = state[4], x5 = state[5], x6 = state[6], x7 = state[7];
    let x8 = state[8], x9 = state[9], x10 = state[10], x11 = state[11];
    let x12 = counter, x13 = state[13], x14 = state[14], x15 = state[15];
    for (let i = 0; i < 10; i++) {
      x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 16) | (x12 >>> 16);
      x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 12) | (x4 >>> 20);
      x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 8) | (x12 >>> 24);
      x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 7) | (x4 >>> 25);
      x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 16) | (x13 >>> 16);
      x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 12) | (x5 >>> 20);
      x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 8) | (x13 >>> 24);
      x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 7) | (x5 >>> 25);
      x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 16) | (x14 >>> 16);
      x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 12) | (x6 >>> 20);
      x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 8) | (x14 >>> 24);
      x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 7) | (x6 >>> 25);
      x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 16) | (x15 >>> 16);
      x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 12) | (x7 >>> 20);
      x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 8) | (x15 >>> 24);
      x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 7) | (x7 >>> 25);
      x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 16) | (x15 >>> 16);
      x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 12) | (x5 >>> 20);
      x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 8) | (x15 >>> 24);
      x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 7) | (x5 >>> 25);
      x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 16) | (x12 >>> 16);
      x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 12) | (x6 >>> 20);
      x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 8) | (x12 >>> 24);
      x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 7) | (x6 >>> 25);
      x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 16) | (x13 >>> 16);
      x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 12) | (x7 >>> 20);
      x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 8) | (x13 >>> 24);
      x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 7) | (x7 >>> 25);
      x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 16) | (x14 >>> 16);
      x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 12) | (x4 >>> 20);
      x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 8) | (x14 >>> 24);
      x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 7) | (x4 >>> 25);
    }
    cc[0] = x0 + state[0]; cc[1] = x1 + state[1]; cc[2] = x2 + state[2]; cc[3] = x3 + state[3];
    cc[4] = x4 + state[4]; cc[5] = x5 + state[5]; cc[6] = x6 + state[6]; cc[7] = x7 + state[7];
    cc[8] = x8 + state[8]; cc[9] = x9 + state[9]; cc[10] = x10 + state[10]; cc[11] = x11 + state[11];
    cc[12] = x12 + counter; cc[13] = x13 + state[13]; cc[14] = x14 + state[14]; cc[15] = x15 + state[15];
    for (let i = 0; i < 16; i++, p += 4) {
      const v = cc[i];
      out[p] = v; out[p + 1] = v >>> 8; out[p + 2] = v >>> 16; out[p + 3] = v >>> 24;
    }
  }
  return 256;
}

export const intrinsics: Natives = {
  [`${AES}.implEncryptBlock([BI[BI)V`]: (t, [self, inp, i, out, o]) => {
    const a = aes(t, self);
    encryptBlock(a, (self[a.K] as JArray).a as Int32Array, self[a.limit], bytes(inp), i, bytes(out), o);
  },
  [`${AES}.implDecryptBlock([BI[BI)V`]: (t, [self, inp, i, out, o]) => {
    const a = aes(t, self);
    decryptBlock(a, (self[a.K] as JArray).a as Int32Array, self[a.limit], bytes(inp), i, bytes(out), o);
  },
  [`${PKG}ElectronicCodeBook.implECBEncrypt([BII[BI)I`]: (t, args) => ecbStart(t, false, args),
  [`${PKG}ElectronicCodeBook.implECBDecrypt([BII[BI)I`]: (t, args) => ecbStart(t, true, args),
  [`${PKG}CipherBlockChaining.implEncrypt([BII[BI)I`]: (t, args) => cbc(t, false, args),
  [`${PKG}CipherBlockChaining.implDecrypt([BII[BI)I`]: (t, args) => cbc(t, true, args),
  [`${PKG}CounterMode.implCrypt([BII[BI)I`]: (t, [self, inp, i, len, out, o]) => {
    const m = mode(t, self, false);
    return start(m, ctr(t, self, m, inp, i, len, out, o));
  },

  [`${PKG}GHASH.processBlocks([BII[J[J)V`]: (_t, [data, ofs, blocks, state, subkey]) =>
    ghash(bytes(data), ofs, blocks, (state as JArray).a as BigInt64Array, (subkey as JArray).a as BigInt64Array),

  [`${PKG}ChaCha20Cipher.implChaCha20Block([I[B)I`]: (_t, [state, out]) =>
    chaCha20((state as JArray).a as Int32Array, bytes(out)),
  // Not a HotSpot intrinsic: its Java loop xors longs. Its caller has checked the ranges.
  [`${PKG}ChaCha20Cipher.xor([BI[BI[BII)V`]: (_t, [a, i, b, j, out, o, len]) => {
    const x = bytes(a), y = bytes(b), z = bytes(out);
    let n = 0;
    // writing ahead in the input, eight bytes are read before any are written
    if (z === y && o > j) {
      for (const eight = new Int8Array(8); n + 8 <= len; n += 8) {
        for (let k = 0; k < 8; k++) eight[k] = x[i + n + k] ^ y[j + n + k];
        z.set(eight, o + n);
      }
    }
    for (; n < len; n++) z[o + n] = x[i + n] ^ y[j + n];
  },
};
