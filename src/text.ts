// JS strings from the bytes of Java strings. A short loop beats the call into
// a TextDecoder, which is many times faster on long text.

const SHORT = 24, CHUNK = 4096;
const utf8 = new TextDecoder();
const utf16 = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true });

function fromUnits(units: Uint8Array | Uint16Array): string {
  let s = "";
  for (let i = 0; i < units.length; i += CHUNK) s += String.fromCharCode.apply(null, units.subarray(i, i + CHUNK) as unknown as number[]);
  return s;
}

function isAscii(b: Int8Array): boolean {
  let i = 0;
  if ((b.byteOffset & 3) === 0) {
    const words = new Int32Array(b.buffer, b.byteOffset, b.length >> 2);
    let bits = 0;
    for (; i < words.length; i++) bits |= words[i];
    if (bits & 0x80808080) return false;
    i <<= 2;
  }
  for (; i < b.length; i++) if (b[i] < 0) return false;
  return true;
}

export function latin1Text(b: Int8Array): string {
  if (b.length < SHORT) {
    let s = "";
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i] & 0xff);
    return s;
  }
  if (isAscii(b)) return utf8.decode(b as Int8Array<ArrayBuffer>);
  return fromUnits(new Uint8Array(b.buffer, b.byteOffset, b.length));
}

export function utf16Text(b: Int8Array): string {
  if (b.length < SHORT * 2) {
    let s = "";
    for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] & 0xff) | ((b[i + 1] & 0xff) << 8));
    return s;
  }
  try {
    return utf16.decode(b as Int8Array<ArrayBuffer>);
  } catch {
    // unpaired surrogates, which a decoder refuses and Java keeps
    return fromUnits(new Uint16Array(b.byteOffset & 1 ? b.slice().buffer : b.buffer, b.byteOffset & 1 ? 0 : b.byteOffset, b.length >> 1));
  }
}
