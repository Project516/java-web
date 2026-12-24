// A snapshot image as bytes, for the one dist/ ships: a u32 length, the image
// as JSON, then from the next multiple of 8 the typed arrays it holds, each at
// such a multiple. What JSON cannot say is an object with a "$" the records of
// snapshot.ts do not use: B a typed array, I a bigint, D a number that is not
// finite or is -0, U undefined, Q a record the image holds more than once,
// which "shared" has: the restore must make one object of it.

import type { SnapshotImage } from "./snapshot.ts";

const TYPES = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView, ArrayBuffer];
const align = (n: number) => (n + 7) & ~7;

export function encodeImage(image: SnapshotImage): Uint8Array {
  const index = new Map<object, number>();
  const blobs: [type: number, at: number, size: number][] = [];
  const data: Uint8Array[] = [];
  let end = 0;
  const seen = new Set<object>(), shared: object[] = [], at = new Map<object, number>();
  // no deeper than the image nests, which snapshot.ts bounds
  const count = (v: any) => {
    if (v === null || typeof v !== "object" || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return;
    if (!seen.has(v)) {
      seen.add(v);
      for (const x of Object.values(v)) count(x);
    } else if (!at.has(v)) at.set(v, shared.push(v) - 1);
  };
  count(image);
  const json = JSON.stringify({ shared, image }, function (this: any, k: string) {
    // not the second argument, which is after toJSON (a Buffer has one)
    const v = this[k];
    if (v === undefined) return { $: "U" };
    if (typeof v === "bigint") return { $: "I", v: String(v) };
    if (typeof v === "number" && (!Number.isFinite(v) || Object.is(v, -0))) return { $: "D", v: Object.is(v, -0) ? "-0" : String(v) };
    if (!ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer)) {
      const i = this === shared ? undefined : at.get(v);
      return i === undefined ? v : { $: "Q", i };
    }
    let i = index.get(v);
    if (i === undefined) {
      const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      const type = TYPES.findIndex((t) => v instanceof t);
      if (type < 0) throw new Error(`snapshot: cannot encode ${v.constructor.name}`);
      index.set(v, (i = blobs.length));
      blobs.push([type, end, bytes.length]);
      data.push(bytes);
      end = align(end + bytes.length);
    }
    return { $: "B", i };
  });
  const head = new TextEncoder().encode(`{"blobs":${JSON.stringify(blobs)},${json.slice(1)}`);
  const start = align(4 + head.length);
  const out = new Uint8Array(start + end);
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  data.forEach((d, i) => out.set(d, start + blobs[i][1]));
  return out;
}

// The typed arrays are views of a copy of bytes. The other markers stay for
// the restore to read as it goes, which spares a walk of the whole image.
export function decodeImage(bytes: Uint8Array): SnapshotImage {
  const buf = new Uint8Array(bytes).buffer;
  const length = new DataView(buf).getUint32(0);
  const { blobs, shared, image } = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, length)));
  const start = align(4 + length);
  const views = (blobs as [number, number, number][]).map(([type, at, size]) => {
    const t: any = TYPES[type];
    if (t === ArrayBuffer) return buf.slice(start + at, start + at + size);
    return new t(buf, start + at, size / (t.BYTES_PER_ELEMENT ?? 1));
  });
  // what the restore reads without decoding it
  for (const r of image.classes) if (r.bytes) r.bytes = views[r.bytes.i];
  image.vm.mem.bytes = views[image.vm.mem.bytes.i];
  image.blobs = views;
  image.shared = shared;
  return image;
}
