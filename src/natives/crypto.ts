// The methods HotSpot replaces with intrinsics for MD5 and SHA digests and
// BigInteger arithmetic. As bytecode they run on Java longs, which are JS
// BigInts here, so a 64-bit step allocates; these do the same work on numbers,
// or in far fewer BigInt steps.

import type { JArray, JClass, JObject } from "../runtime.ts";
import type { JThread, NativeGen } from "../thread.ts";
import { field, word } from "./crypto-cipher.ts";
import type { Natives } from "./util.ts";

const MD5 = "sun/security/provider/MD5";
const SHA1 = "sun/security/provider/SHA";
const SHA2 = "sun/security/provider/SHA2";
const SHA5 = "sun/security/provider/SHA5";
const SHA3 = "sun/security/provider/SHA3";
const BI = "java/math/BigInteger";
const DIGEST = "sun/security/provider/DigestBase";

const state = (t: JThread, self: JObject, cls: string) => field(t, self, cls, "state") as JArray;

// Scratch for one block, shared: a VM runs all its Java threads on one JS
// thread and these natives never yield, so calls cannot interleave.
const w32 = new Int32Array(80);

function sha1(s: Int32Array, b: Int8Array, ofs: number) {
  const w = w32;
  for (let i = 0; i < 16; i++) w[i] = word(b, ofs + 4 * i);
  for (let i = 16; i < 80; i++) {
    const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
    w[i] = (x << 1) | (x >>> 31);
  }
  let a = s[0], bb = s[1], c = s[2], d = s[3], e = s[4];
  for (let i = 0; i < 80; i++) {
    let f: number, k: number;
    if (i < 20) { f = (bb & c) | (~bb & d); k = 0x5a827999; }
    else if (i < 40) { f = bb ^ c ^ d; k = 0x6ed9eba1; }
    else if (i < 60) { f = (bb & c) | (bb & d) | (c & d); k = 0x8f1bbcdc | 0; }
    else { f = bb ^ c ^ d; k = 0xca62c1d6 | 0; }
    const tmp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
    e = d; d = c; c = (bb << 30) | (bb >>> 2); bb = a; a = tmp;
  }
  s[0] = (s[0] + a) | 0; s[1] = (s[1] + bb) | 0; s[2] = (s[2] + c) | 0; s[3] = (s[3] + d) | 0; s[4] = (s[4] + e) | 0;
}

// RFC 1321's table, floor(abs(sin(i + 1)) * 2^32); Math.sin is not exact in every engine
const KMD5 = Int32Array.from([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);
const SMD5 = Uint8Array.from([7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]);

function md5(s: Int32Array, b: Int8Array, ofs: number) {
  const w = w32;
  for (let i = 0; i < 16; i++) {
    const p = ofs + 4 * i;
    w[i] = (b[p] & 255) | ((b[p + 1] & 255) << 8) | ((b[p + 2] & 255) << 16) | (b[p + 3] << 24);
  }
  let a = s[0], bb = s[1], c = s[2], d = s[3];
  for (let i = 0; i < 64; i++) {
    let f: number, g: number;
    if (i < 16) { f = (bb & c) | (~bb & d); g = i; }
    else if (i < 32) { f = (d & bb) | (~d & c); g = (5 * i + 1) & 15; }
    else if (i < 48) { f = bb ^ c ^ d; g = (3 * i + 5) & 15; }
    else { f = c ^ (bb | ~d); g = (7 * i) & 15; }
    const sum = (a + f + KMD5[i] + w[g]) | 0;
    const r = SMD5[((i >> 4) << 2) | (i & 3)];
    a = d; d = c; c = bb;
    bb = (bb + ((sum << r) | (sum >>> (32 - r)))) | 0;
  }
  s[0] = (s[0] + a) | 0; s[1] = (s[1] + bb) | 0; s[2] = (s[2] + c) | 0; s[3] = (s[3] + d) | 0;
}

const K256 = Int32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(s: Int32Array, b: Int8Array, ofs: number) {
  const w = w32;
  for (let i = 0; i < 16; i++) w[i] = word(b, ofs + 4 * i);
  for (let i = 16; i < 64; i++) {
    const x = w[i - 15], y = w[i - 2];
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    w[i] = (s0 + s1 + w[i - 7] + w[i - 16]) | 0;
  }
  let a = s[0], bb = s[1], c = s[2], d = s[3], e = s[4], f = s[5], g = s[6], h = s[7];
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const t2 = (S0 + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
  }
  s[0] = (s[0] + a) | 0; s[1] = (s[1] + bb) | 0; s[2] = (s[2] + c) | 0; s[3] = (s[3] + d) | 0;
  s[4] = (s[4] + e) | 0; s[5] = (s[5] + f) | 0; s[6] = (s[6] + g) | 0; s[7] = (s[7] + h) | 0;
}

export function sha256Bytes(input: Uint8Array): string {
  const size = Math.ceil((input.length + 9) / 64) * 64;
  const data = new Int8Array(size);
  data.set(input);
  data[input.length] = -128;
  let bits = BigInt(input.length) * 8n;
  for (let i = 0; i < 8; i++, bits >>= 8n) data[size - 1 - i] = Number(bits & 255n);
  const state = Int32Array.from([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  for (let offset = 0; offset < size; offset += 64) sha256(state, data, offset);
  return Array.from(state, (x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

// SHA-512 on 32-bit halves: hi and lo words in separate arrays
const K512 = (() => {
  const k = [
    "428a2f98d728ae22", "7137449123ef65cd", "b5c0fbcfec4d3b2f", "e9b5dba58189dbbc", "3956c25bf348b538", "59f111f1b605d019",
    "923f82a4af194f9b", "ab1c5ed5da6d8118", "d807aa98a3030242", "12835b0145706fbe", "243185be4ee4b28c", "550c7dc3d5ffb4e2",
    "72be5d74f27b896f", "80deb1fe3b1696b1", "9bdc06a725c71235", "c19bf174cf692694", "e49b69c19ef14ad2", "efbe4786384f25e3",
    "0fc19dc68b8cd5b5", "240ca1cc77ac9c65", "2de92c6f592b0275", "4a7484aa6ea6e483", "5cb0a9dcbd41fbd4", "76f988da831153b5",
    "983e5152ee66dfab", "a831c66d2db43210", "b00327c898fb213f", "bf597fc7beef0ee4", "c6e00bf33da88fc2", "d5a79147930aa725",
    "06ca6351e003826f", "142929670a0e6e70", "27b70a8546d22ffc", "2e1b21385c26c926", "4d2c6dfc5ac42aed", "53380d139d95b3df",
    "650a73548baf63de", "766a0abb3c77b2a8", "81c2c92e47edaee6", "92722c851482353b", "a2bfe8a14cf10364", "a81a664bbc423001",
    "c24b8b70d0f89791", "c76c51a30654be30", "d192e819d6ef5218", "d69906245565a910", "f40e35855771202a", "106aa07032bbd1b8",
    "19a4c116b8d2d0c8", "1e376c085141ab53", "2748774cdf8eeb99", "34b0bcb5e19b48a8", "391c0cb3c5c95a63", "4ed8aa4ae3418acb",
    "5b9cca4f7763e373", "682e6ff3d6b2b8a3", "748f82ee5defb2fc", "78a5636f43172f60", "84c87814a1f0ab72", "8cc702081a6439ec",
    "90befffa23631e28", "a4506cebde82bde9", "bef9a3f7b2c67915", "c67178f2e372532b", "ca273eceea26619c", "d186b8c721c0c207",
    "eada7dd6cde0eb1e", "f57d4f7fee6ed178", "06f067aa72176fba", "0a637dc5a2c898a6", "113f9804bef90dae", "1b710b35131c471b",
    "28db77f523047d84", "32caab7b40c72493", "3c9ebe0a15c9bebc", "431d67c49c100d4c", "4cc5d4becb3e42b6", "597f299cfc657e2a",
    "5fcb6fab3ad6faec", "6c44198c4a475817",
  ];
  const hi = new Int32Array(80), lo = new Int32Array(80);
  k.forEach((x, i) => { hi[i] = parseInt(x.slice(0, 8), 16) | 0; lo[i] = parseInt(x.slice(8), 16) | 0; });
  return { hi, lo };
})();
const wh = new Int32Array(80), wl = new Int32Array(80);
const sh = new Int32Array(8), sl = new Int32Array(8);

function sha512(s: BigInt64Array, b: Int8Array, ofs: number) {
  for (let i = 0; i < 16; i++) { wh[i] = word(b, ofs + 8 * i); wl[i] = word(b, ofs + 8 * i + 4); }
  for (let i = 16; i < 80; i++) {
    // s0 = rotr(x, 1) ^ rotr(x, 8) ^ (x >>> 7), s1 = rotr(y, 19) ^ rotr(y, 61) ^ (y >>> 6)
    const xh = wh[i - 15], xl = wl[i - 15], yh = wh[i - 2], yl = wl[i - 2];
    const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
    const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
    const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
    const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
    let l = (s0l >>> 0) + (s1l >>> 0) + (wl[i - 7] >>> 0) + (wl[i - 16] >>> 0);
    wl[i] = l | 0;
    wh[i] = (s0h + s1h + wh[i - 7] + wh[i - 16] + Math.floor(l / 4294967296)) | 0;
  }
  for (let i = 0; i < 8; i++) { const v = s[i]; sh[i] = Number(v >> 32n); sl[i] = Number(BigInt.asIntN(32, v)); }
  let ah = sh[0], al = sl[0], bh = sh[1], bl = sl[1], ch = sh[2], cl = sl[2], dh = sh[3], dl = sl[3];
  let eh = sh[4], el = sl[4], fh = sh[5], fl = sl[5], gh = sh[6], gl = sl[6], hh = sh[7], hl = sl[7];
  for (let i = 0; i < 80; i++) {
    // S1 = rotr(e, 14) ^ rotr(e, 18) ^ rotr(e, 41)
    const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
    const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
    const chh = (eh & fh) ^ (~eh & gh), chl = (el & fl) ^ (~el & gl);
    let l = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K512.lo[i] >>> 0) + (wl[i] >>> 0);
    const t1l = l | 0;
    const t1h = (hh + S1h + chh + K512.hi[i] + wh[i] + Math.floor(l / 4294967296)) | 0;
    // S0 = rotr(a, 28) ^ rotr(a, 34) ^ rotr(a, 39)
    const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
    const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
    const majh = (ah & bh) ^ (ah & ch) ^ (bh & ch), majl = (al & bl) ^ (al & cl) ^ (bl & cl);
    l = (S0l >>> 0) + (majl >>> 0);
    const t2l = l | 0;
    const t2h = (S0h + majh + Math.floor(l / 4294967296)) | 0;
    hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
    l = (dl >>> 0) + (t1l >>> 0);
    el = l | 0; eh = (dh + t1h + Math.floor(l / 4294967296)) | 0;
    dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
    l = (t1l >>> 0) + (t2l >>> 0);
    al = l | 0; ah = (t1h + t2h + Math.floor(l / 4294967296)) | 0;
  }
  const add = (i: number, h: number, lo: number) => {
    const l = (sl[i] >>> 0) + (lo >>> 0);
    const hi = (sh[i] + h + Math.floor(l / 4294967296)) | 0;
    s[i] = (BigInt(hi) << 32n) | BigInt(l >>> 0);
  };
  add(0, ah, al); add(1, bh, bl); add(2, ch, cl); add(3, dh, dl); add(4, eh, el); add(5, fh, fl); add(6, gh, gl); add(7, hh, hl);
}

// ---- SHA-3: Keccak-f[1600] on 32-bit halves of the 25 lanes -----------------

// (high, low) of each round
const KECCAK_RC = Int32Array.from([
  "0000000000000001", "0000000000008082", "800000000000808a", "8000000080008000", "000000000000808b", "0000000080000001",
  "8000000080008081", "8000000000008009", "000000000000008a", "0000000000000088", "0000000080008009", "000000008000000a",
  "000000008000808b", "800000000000008b", "8000000000008089", "8000000000008003", "8000000000008002", "8000000000000080",
  "000000000000800a", "800000008000000a", "8000000080008081", "8000000000008080", "0000000080000001", "8000000080008008",
].flatMap((x) => [parseInt(x.slice(0, 8), 16) | 0, parseInt(x.slice(8), 16) | 0]));

// a long[25] as little-endian int pairs: lane i is (s[2i], s[2i+1]) as (low, high)
function lanes(a: BigInt64Array): Int32Array {
  return new Int32Array(a.buffer, a.byteOffset, 50);
}

// Lanes are kept in locals, lane x + 5y as the halves l and h of that index.
function keccak(s: Int32Array) {
  let l0 = s[0], h0 = s[1], l1 = s[2], h1 = s[3], l2 = s[4], h2 = s[5], l3 = s[6], h3 = s[7], l4 = s[8], h4 = s[9];
  let l5 = s[10], h5 = s[11], l6 = s[12], h6 = s[13], l7 = s[14], h7 = s[15], l8 = s[16], h8 = s[17], l9 = s[18], h9 = s[19];
  let l10 = s[20], h10 = s[21], l11 = s[22], h11 = s[23], l12 = s[24], h12 = s[25], l13 = s[26], h13 = s[27], l14 = s[28], h14 = s[29];
  let l15 = s[30], h15 = s[31], l16 = s[32], h16 = s[33], l17 = s[34], h17 = s[35], l18 = s[36], h18 = s[37], l19 = s[38], h19 = s[39];
  let l20 = s[40], h20 = s[41], l21 = s[42], h21 = s[43], l22 = s[44], h22 = s[45], l23 = s[46], h23 = s[47], l24 = s[48], h24 = s[49];
  for (let round = 0; round < 48; round += 2) {
    // theta: D[x] = C[x-1] ^ rotl(C[x+1], 1)
    const cl0 = l0 ^ l5 ^ l10 ^ l15 ^ l20, ch0 = h0 ^ h5 ^ h10 ^ h15 ^ h20;
    const cl1 = l1 ^ l6 ^ l11 ^ l16 ^ l21, ch1 = h1 ^ h6 ^ h11 ^ h16 ^ h21;
    const cl2 = l2 ^ l7 ^ l12 ^ l17 ^ l22, ch2 = h2 ^ h7 ^ h12 ^ h17 ^ h22;
    const cl3 = l3 ^ l8 ^ l13 ^ l18 ^ l23, ch3 = h3 ^ h8 ^ h13 ^ h18 ^ h23;
    const cl4 = l4 ^ l9 ^ l14 ^ l19 ^ l24, ch4 = h4 ^ h9 ^ h14 ^ h19 ^ h24;
    const dl0 = cl4 ^ ((cl1 << 1) | (ch1 >>> 31)), dh0 = ch4 ^ ((ch1 << 1) | (cl1 >>> 31));
    const dl1 = cl0 ^ ((cl2 << 1) | (ch2 >>> 31)), dh1 = ch0 ^ ((ch2 << 1) | (cl2 >>> 31));
    const dl2 = cl1 ^ ((cl3 << 1) | (ch3 >>> 31)), dh2 = ch1 ^ ((ch3 << 1) | (cl3 >>> 31));
    const dl3 = cl2 ^ ((cl4 << 1) | (ch4 >>> 31)), dh3 = ch2 ^ ((ch4 << 1) | (cl4 >>> 31));
    const dl4 = cl3 ^ ((cl0 << 1) | (ch0 >>> 31)), dh4 = ch3 ^ ((ch0 << 1) | (cl0 >>> 31));
    // rho and pi
    const a0 = l0 ^ dl0, z0 = h0 ^ dh0;
    const bl0 = a0, bh0 = z0;
    const a1 = l1 ^ dl1, z1 = h1 ^ dh1;
    const bl10 = (a1 << 1) | (z1 >>> 31), bh10 = (z1 << 1) | (a1 >>> 31);
    const a2 = l2 ^ dl2, z2 = h2 ^ dh2;
    const bl20 = (z2 << 30) | (a2 >>> 2), bh20 = (a2 << 30) | (z2 >>> 2);
    const a3 = l3 ^ dl3, z3 = h3 ^ dh3;
    const bl5 = (a3 << 28) | (z3 >>> 4), bh5 = (z3 << 28) | (a3 >>> 4);
    const a4 = l4 ^ dl4, z4 = h4 ^ dh4;
    const bl15 = (a4 << 27) | (z4 >>> 5), bh15 = (z4 << 27) | (a4 >>> 5);
    const a5 = l5 ^ dl0, z5 = h5 ^ dh0;
    const bl16 = (z5 << 4) | (a5 >>> 28), bh16 = (a5 << 4) | (z5 >>> 28);
    const a6 = l6 ^ dl1, z6 = h6 ^ dh1;
    const bl1 = (z6 << 12) | (a6 >>> 20), bh1 = (a6 << 12) | (z6 >>> 20);
    const a7 = l7 ^ dl2, z7 = h7 ^ dh2;
    const bl11 = (a7 << 6) | (z7 >>> 26), bh11 = (z7 << 6) | (a7 >>> 26);
    const a8 = l8 ^ dl3, z8 = h8 ^ dh3;
    const bl21 = (z8 << 23) | (a8 >>> 9), bh21 = (a8 << 23) | (z8 >>> 9);
    const a9 = l9 ^ dl4, z9 = h9 ^ dh4;
    const bl6 = (a9 << 20) | (z9 >>> 12), bh6 = (z9 << 20) | (a9 >>> 12);
    const a10 = l10 ^ dl0, z10 = h10 ^ dh0;
    const bl7 = (a10 << 3) | (z10 >>> 29), bh7 = (z10 << 3) | (a10 >>> 29);
    const a11 = l11 ^ dl1, z11 = h11 ^ dh1;
    const bl17 = (a11 << 10) | (z11 >>> 22), bh17 = (z11 << 10) | (a11 >>> 22);
    const a12 = l12 ^ dl2, z12 = h12 ^ dh2;
    const bl2 = (z12 << 11) | (a12 >>> 21), bh2 = (a12 << 11) | (z12 >>> 21);
    const a13 = l13 ^ dl3, z13 = h13 ^ dh3;
    const bl12 = (a13 << 25) | (z13 >>> 7), bh12 = (z13 << 25) | (a13 >>> 7);
    const a14 = l14 ^ dl4, z14 = h14 ^ dh4;
    const bl22 = (z14 << 7) | (a14 >>> 25), bh22 = (a14 << 7) | (z14 >>> 25);
    const a15 = l15 ^ dl0, z15 = h15 ^ dh0;
    const bl23 = (z15 << 9) | (a15 >>> 23), bh23 = (a15 << 9) | (z15 >>> 23);
    const a16 = l16 ^ dl1, z16 = h16 ^ dh1;
    const bl8 = (z16 << 13) | (a16 >>> 19), bh8 = (a16 << 13) | (z16 >>> 19);
    const a17 = l17 ^ dl2, z17 = h17 ^ dh2;
    const bl18 = (a17 << 15) | (z17 >>> 17), bh18 = (z17 << 15) | (a17 >>> 17);
    const a18 = l18 ^ dl3, z18 = h18 ^ dh3;
    const bl3 = (a18 << 21) | (z18 >>> 11), bh3 = (z18 << 21) | (a18 >>> 11);
    const a19 = l19 ^ dl4, z19 = h19 ^ dh4;
    const bl13 = (a19 << 8) | (z19 >>> 24), bh13 = (z19 << 8) | (a19 >>> 24);
    const a20 = l20 ^ dl0, z20 = h20 ^ dh0;
    const bl14 = (a20 << 18) | (z20 >>> 14), bh14 = (z20 << 18) | (a20 >>> 14);
    const a21 = l21 ^ dl1, z21 = h21 ^ dh1;
    const bl24 = (a21 << 2) | (z21 >>> 30), bh24 = (z21 << 2) | (a21 >>> 30);
    const a22 = l22 ^ dl2, z22 = h22 ^ dh2;
    const bl9 = (z22 << 29) | (a22 >>> 3), bh9 = (a22 << 29) | (z22 >>> 3);
    const a23 = l23 ^ dl3, z23 = h23 ^ dh3;
    const bl19 = (z23 << 24) | (a23 >>> 8), bh19 = (a23 << 24) | (z23 >>> 8);
    const a24 = l24 ^ dl4, z24 = h24 ^ dh4;
    const bl4 = (a24 << 14) | (z24 >>> 18), bh4 = (z24 << 14) | (a24 >>> 18);
    // chi, then iota
    l0 = bl0 ^ (~bl1 & bl2); h0 = bh0 ^ (~bh1 & bh2);
    l1 = bl1 ^ (~bl2 & bl3); h1 = bh1 ^ (~bh2 & bh3);
    l2 = bl2 ^ (~bl3 & bl4); h2 = bh2 ^ (~bh3 & bh4);
    l3 = bl3 ^ (~bl4 & bl0); h3 = bh3 ^ (~bh4 & bh0);
    l4 = bl4 ^ (~bl0 & bl1); h4 = bh4 ^ (~bh0 & bh1);
    l5 = bl5 ^ (~bl6 & bl7); h5 = bh5 ^ (~bh6 & bh7);
    l6 = bl6 ^ (~bl7 & bl8); h6 = bh6 ^ (~bh7 & bh8);
    l7 = bl7 ^ (~bl8 & bl9); h7 = bh7 ^ (~bh8 & bh9);
    l8 = bl8 ^ (~bl9 & bl5); h8 = bh8 ^ (~bh9 & bh5);
    l9 = bl9 ^ (~bl5 & bl6); h9 = bh9 ^ (~bh5 & bh6);
    l10 = bl10 ^ (~bl11 & bl12); h10 = bh10 ^ (~bh11 & bh12);
    l11 = bl11 ^ (~bl12 & bl13); h11 = bh11 ^ (~bh12 & bh13);
    l12 = bl12 ^ (~bl13 & bl14); h12 = bh12 ^ (~bh13 & bh14);
    l13 = bl13 ^ (~bl14 & bl10); h13 = bh13 ^ (~bh14 & bh10);
    l14 = bl14 ^ (~bl10 & bl11); h14 = bh14 ^ (~bh10 & bh11);
    l15 = bl15 ^ (~bl16 & bl17); h15 = bh15 ^ (~bh16 & bh17);
    l16 = bl16 ^ (~bl17 & bl18); h16 = bh16 ^ (~bh17 & bh18);
    l17 = bl17 ^ (~bl18 & bl19); h17 = bh17 ^ (~bh18 & bh19);
    l18 = bl18 ^ (~bl19 & bl15); h18 = bh18 ^ (~bh19 & bh15);
    l19 = bl19 ^ (~bl15 & bl16); h19 = bh19 ^ (~bh15 & bh16);
    l20 = bl20 ^ (~bl21 & bl22); h20 = bh20 ^ (~bh21 & bh22);
    l21 = bl21 ^ (~bl22 & bl23); h21 = bh21 ^ (~bh22 & bh23);
    l22 = bl22 ^ (~bl23 & bl24); h22 = bh22 ^ (~bh23 & bh24);
    l23 = bl23 ^ (~bl24 & bl20); h23 = bh23 ^ (~bh24 & bh20);
    l24 = bl24 ^ (~bl20 & bl21); h24 = bh24 ^ (~bh20 & bh21);
    l0 ^= KECCAK_RC[round + 1];
    h0 ^= KECCAK_RC[round];
  }
  s[0] = l0; s[1] = h0; s[2] = l1; s[3] = h1; s[4] = l2; s[5] = h2; s[6] = l3; s[7] = h3; s[8] = l4; s[9] = h4;
  s[10] = l5; s[11] = h5; s[12] = l6; s[13] = h6; s[14] = l7; s[15] = h7; s[16] = l8; s[17] = h8; s[18] = l9; s[19] = h9;
  s[20] = l10; s[21] = h10; s[22] = l11; s[23] = h11; s[24] = l12; s[25] = h12; s[26] = l13; s[27] = h13; s[28] = l14; s[29] = h14;
  s[30] = l15; s[31] = h15; s[32] = l16; s[33] = h16; s[34] = l17; s[35] = h17; s[36] = l18; s[37] = h18; s[38] = l19; s[39] = h19;
  s[40] = l20; s[41] = h20; s[42] = l21; s[43] = h21; s[44] = l22; s[45] = h22; s[46] = l23; s[47] = h23; s[48] = l24; s[49] = h24;
}

// SHA3.implCompress0: XORs a block into the state, little-endian, then permutes
function sha3(s: Int32Array, block: number, b: Int8Array, ofs: number) {
  for (let i = 0; i < block / 4; i++, ofs += 4) {
    s[i] ^= (b[ofs] & 255) | ((b[ofs + 1] & 255) << 8) | ((b[ofs + 2] & 255) << 16) | (b[ofs + 3] << 24);
  }
  keccak(s);
}

// ---- BigInteger: big-endian int[] magnitudes as one BigInt -----------------

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

function toBig(a: Int32Array, from: number, len: number): bigint {
  if (len === 0) return 0n;
  let s = "0x";
  for (let i = from; i < from + len; i++) {
    const w = a[i];
    s += HEX[w >>> 24] + HEX[(w >>> 16) & 255] + HEX[(w >>> 8) & 255] + HEX[w & 255];
  }
  return BigInt(s);
}

// writes x's low len words into a[from..from+len), big-endian
function fromBig(x: bigint, a: Int32Array, from: number, len: number) {
  const s = x.toString(16);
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

// -n^-1 mod 2^(32 len) for Montgomery reduction, from inv = -n^-1 mod 2^64
const negInverses = new WeakMap<Int32Array, { n: bigint; bits: bigint; v: bigint }>();
function negInverse(nArr: Int32Array, n: bigint, bits: bigint, inv: bigint): bigint {
  const hit = negInverses.get(nArr);
  if (hit && hit.n === n && hit.bits === bits) return hit.v;
  // Newton's iteration doubles the correct low bits of n^-1 each step
  let y = BigInt.asUintN(64, -inv), have = 64n;
  while (have < bits) {
    have *= 2n;
    y = BigInt.asUintN(Number(have), y * (2n - n * y));
  }
  const v = BigInt.asUintN(Number(bits), -y);
  negInverses.set(nArr, { n, bits, v });
  return v;
}

function montgomery(a: bigint, b: bigint, nArr: Int32Array, len: number, inv: bigint, product: JArray): JArray {
  const n = toBig(nArr, 0, len);
  const bits = BigInt(32 * len);
  const T = a * b;
  const m = BigInt.asUintN(32 * len, BigInt.asUintN(32 * len, T) * negInverse(nArr, n, bits, inv));
  let r = (T + m * n) >> bits;
  if (r >= n) r -= n;
  const p = product.a as Int32Array;
  fromBig(r, p, 0, len);
  // the Java version leaves the rest of a 2 len product zero
  p.fill(0, len, Math.min(p.length, 2 * len));
  return product;
}

// Each digest's compression function over one block of buf.
type Compress = (t: JThread, self: JObject, buf: Int8Array, ofs: number) => void;
const COMPRESS: Record<string, Compress> = {
  [MD5]: (t, self, buf, ofs) => md5(state(t, self, MD5).a as Int32Array, buf, ofs),
  [SHA1]: (t, self, buf, ofs) => sha1(state(t, self, SHA1).a as Int32Array, buf, ofs),
  [SHA2]: (t, self, buf, ofs) => sha256(state(t, self, SHA2).a as Int32Array, buf, ofs),
  [SHA5]: (t, self, buf, ofs) => sha512(state(t, self, SHA5).a as BigInt64Array, buf, ofs),
  [SHA3]: (t, self, buf, ofs) =>
    sha3(lanes(state(t, self, SHA3).a as BigInt64Array), field(t, self, DIGEST, "blockSize") as number, buf, ofs),
};

// the compression of a digest's class, or of the one it extends
const compressors = new WeakMap<JClass, Compress | null>();
function compressorOf(cls: JClass): Compress | null {
  let f = compressors.get(cls);
  if (f === undefined) {
    f = null;
    for (let c: JClass | null = cls; c && !f; c = c.superclass) f = COMPRESS[c.name] ?? null;
    compressors.set(cls, f);
  }
  return f;
}

// DigestBase.implCompressMultiBlock0 for the digests with no native compression
function* compressEach(t: JThread, self: JObject, buf: JArray, ofs: number, limit: number, size: number): NativeGen {
  for (; ofs <= limit; ofs += size) yield t.callVirtual(self, "implCompress", "([BI)V", buf, ofs);
  return ofs;
}

export const intrinsics: Natives = {
  "java/lang/Math.multiplyHigh(JJ)J": (_t, [x, y]) => ((x as bigint) * (y as bigint)) >> 64n,
  "java/lang/Math.unsignedMultiplyHigh(JJ)J": (_t, [x, y]) =>
    BigInt.asIntN(64, (BigInt.asUintN(64, x as bigint) * BigInt.asUintN(64, y as bigint)) >> 64n),
  ...Object.fromEntries(Object.entries(COMPRESS).map(([cls, compress]) => [
    `${cls}.implCompress0([BI)V`,
    (t: JThread, [self, buf, ofs]: any[]) => compress(t, self, (buf as JArray).a as Int8Array, ofs),
  ])),
  [`${DIGEST}.implCompressMultiBlock0([BII)I`]: (t, [self, buf, ofs, limit]) => {
    const size = field(t, self, DIGEST, "blockSize") as number;
    const compress = compressorOf((self as JObject).cls);
    if (!compress) return compressEach(t, self, buf, ofs, limit, size);
    const data = (buf as JArray).a as Int8Array;
    for (; ofs <= limit; ofs += size) compress(t, self, data, ofs);
    return ofs;
  },
  // not a HotSpot intrinsic: SHAKE output calls it for every block it squeezes
  [`${SHA3}.keccak([J)V`]: (_t, [a]) => keccak(lanes((a as JArray).a as BigInt64Array)),
  [`${SHA3}Parallel.doubleKeccak([J[J)I`]: (_t, [a, b]) => {
    keccak(lanes((a as JArray).a as BigInt64Array));
    keccak(lanes((b as JArray).a as BigInt64Array));
    return 1;
  },

  [`${BI}.implMontgomeryMultiply([I[I[IIJ[I)[I`]: (_t, [a, b, n, len, inv, product]) =>
    montgomery(toBig(a.a, 0, len), toBig(b.a, 0, len), n.a, len, inv, product),
  [`${BI}.implMontgomerySquare([I[IIJ[I)[I`]: (_t, [a, n, len, inv, product]) => {
    const x = toBig(a.a, 0, len);
    return montgomery(x, x, n.a, len, inv, product);
  },
  [`${BI}.implMultiplyToLen([II[II[I)[I`]: (_t, [x, xlen, y, ylen, z]) => {
    fromBig(toBig(x.a, 0, xlen) * toBig(y.a, 0, ylen), z.a, 0, xlen + ylen);
    return z;
  },
  [`${BI}.implSquareToLen([II[II)[I`]: (_t, [x, len, z, zlen]) => {
    const v = toBig(x.a, 0, len);
    fromBig(v * v, z.a, 0, zlen);
    return z;
  },
  // out[...] += in[0..len) * k, ending offset words from out's end; returns the carry
  [`${BI}.implMulAdd([I[IIII)I`]: (_t, [out, inp, offset, len, k]) => {
    const o = out.a as Int32Array;
    const end = o.length - offset;
    const sum = toBig(inp.a, 0, len) * BigInt(k >>> 0) + toBig(o, end - len, len);
    fromBig(sum, o, end - len, len);
    return Number(BigInt.asIntN(32, sum >> BigInt(32 * len)));
  },
};
