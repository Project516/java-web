// Base64.Encoder.encodeBlock and Decoder.decodeBlock, intrinsics in HotSpot.
// Their callers have sized the destination.

import type { JArray } from "../runtime.ts";
import type { Natives } from "./util.ts";

const codes = (last: string) =>
  Int8Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789" + last, (c) => c.charCodeAt(0));
const TO = [codes("+/"), codes("-_")];
// the value of each byte, or -1
const FROM = TO.map((to) => {
  const from = new Int32Array(256).fill(-1);
  to.forEach((c, i) => (from[c] = i));
  return from;
});

const bytes = (a: any) => (a as JArray).a as Int8Array;

// whole 3-byte groups from sp up to sl
function encode(src: Int8Array, sp: number, sl: number, dst: Int8Array, dp: number, to: Int8Array) {
  while (sp < sl) {
    const bits = ((src[sp] & 255) << 16) | ((src[sp + 1] & 255) << 8) | (src[sp + 2] & 255);
    sp += 3;
    dst[dp++] = to[bits >>> 18];
    dst[dp++] = to[(bits >>> 12) & 63];
    dst[dp++] = to[(bits >>> 6) & 63];
    dst[dp++] = to[bits & 63];
  }
}

// whole 4-character groups up to the first with a byte outside the alphabet;
// returns the bytes written
function decode(src: Int8Array, sp: number, sl: number, dst: Int8Array, dp: number, from: Int32Array): number {
  const start = dp;
  for (const end = sp + ((sl - sp) & ~3); sp < end; sp += 4) {
    const bits = (from[src[sp] & 255] << 18) | (from[src[sp + 1] & 255] << 12) |
      (from[src[sp + 2] & 255] << 6) | from[src[sp + 3] & 255];
    if (bits < 0) break;
    dst[dp++] = bits >> 16;
    dst[dp++] = bits >> 8;
    dst[dp++] = bits;
  }
  return dp - start;
}

export const intrinsics: Natives = {
  "java/util/Base64$Encoder.encodeBlock([BII[BIZ)V": (_t, [, src, sp, sl, dst, dp, url]) =>
    encode(bytes(src), sp, sl, bytes(dst), dp, TO[url]),
  "java/util/Base64$Decoder.decodeBlock([BII[BIZZ)I": (_t, [, src, sp, sl, dst, dp, url]) =>
    decode(bytes(src), sp, sl, bytes(dst), dp, FROM[url]),
};
