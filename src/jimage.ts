import type { VFS } from "./fs.ts";

// A jlink image's index: the header, hash tables, locations and strings.
class ImageIndex {
  readonly bytes: Uint8Array;
  private readonly view: DataView;
  private readonly count: number;
  private readonly locations: number;
  private readonly strings: number;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.count = this.view.getUint32(16, true);
    this.locations = 28 + this.count * 8;
    this.strings = this.locations + this.view.getUint32(20, true);
  }

  // The index's size from the image's first 28 bytes, or -1 if they are not a jimage header.
  static size(header: Uint8Array | null): number {
    if (!header || header.length !== 28) return -1;
    const h = new DataView(header.buffer, header.byteOffset, header.byteLength);
    if (h.getUint32(0, true) !== 0xcafedada || h.getUint32(4, true) !== 0x10000) return -1;
    return 28 + h.getUint32(16, true) * 8 + h.getUint32(20, true) + h.getUint32(24, true);
  }

  // the attributes of the location at off in the locations table
  attrs(off: number): number[] {
    let p = this.locations + off;
    const attrs = Array<number>(8).fill(0);
    while (this.bytes[p] > 7) {
      const b = this.bytes[p++];
      let value = 0;
      for (let n = (b & 7) + 1; n > 0; n--) value = value * 256 + this.bytes[p++];
      attrs[b >> 3] = value;
    }
    return attrs;
  }

  // the attributes of the location named name, as ImageLocation.getFullName gives it
  find(name: string): number[] | null {
    const utf = modifiedUtf8(name);
    // ImageStringsReader.hashCode
    const hash = (seed: number) => {
      for (const b of utf) seed = Math.imul(seed, 0x01000193) ^ b;
      return (seed & 0x7fffffff) % this.count;
    };
    const redirect = this.view.getInt32(28 + hash(0x01000193) * 4, true);
    if (!redirect) return null;
    const slot = redirect < 0 ? -redirect - 1 : hash(redirect);
    const a = this.attrs(this.view.getUint32(28 + this.count * 4 + slot * 4, true));
    const actual = `${a[1] ? `/${this.str(a[1])}/` : ""}${a[2] ? this.str(a[2]) + "/" : ""}${this.str(a[3])}${a[4] ? "." + this.str(a[4]) : ""}`;
    return actual === name ? a : null;
  }

  str(off: number): string {
    if (!off) return "";
    let value = "";
    for (let i = this.strings + off; this.bytes[i]; i++) {
      const b = this.bytes[i];
      if (b < 0x80) value += String.fromCharCode(b);
      else if (b < 0xe0) value += String.fromCharCode(((b & 31) << 6) | (this.bytes[++i] & 63));
      else value += String.fromCharCode(((b & 15) << 12) | ((this.bytes[++i] & 63) << 6) | (this.bytes[++i] & 63));
    }
    return value;
  }
}

// Uncompressed jlink image. Only the index is kept in memory.
export class JImage {
  private readonly index: ImageIndex;
  private readonly fs: VFS;
  private readonly path: string;

  constructor(fs: VFS, path: string) {
    this.fs = fs;
    this.path = path;
    const header = fs.readRange(path, 0, 28);
    if (!header || header.length !== 28) throw new Error(`cannot read image header: ${path}`);
    const size = ImageIndex.size(header);
    if (size < 0) throw new Error(`invalid image: ${path}`);
    const index = fs.readRange(path, 0, size);
    if (!index || index.length !== size) throw new Error(`cannot read image index: ${path}`);
    this.index = new ImageIndex(index);
  }

  // the size in bytes of a resource, or -1 when the image has none of that name
  size(module: string, name: string): number {
    return this.index.find(`/${module}/${name}`)?.[7] ?? -1;
  }

  read(module: string, name: string): Uint8Array | null {
    const full = `/${module}/${name}`;
    const attrs = this.index.find(full);
    if (!attrs) return null;
    if (attrs[6]) throw new Error("compressed jimage resource");
    const data = this.fs.readRange(this.path, this.index.bytes.length + attrs[5], attrs[7]);
    // a host may leave out the image file of a module its pages never load
    if (!data) return null;
    if (data.length !== attrs[7]) throw new Error(`cannot read image resource: ${full}`);
    return data;
  }
}

// A word of the /modules and /packages directory resources that names
// modules, and what goes there once all of them are left out.
interface DirWord {
  at: number;
  modules: string[];
  words: number[];
}

// The /modules and /packages directories of an image name each module in it.
// A host may leave out the image file of a module; hide() rewrites the words
// naming it, so jrt:/ lists it nowhere, as an image linked without it, and
// programs walking the image do not fail on its files. A read of one of its
// files by name still fails.
export class ModuleDirs {
  private readonly words: DirWord[];

  private constructor(words: DirWord[]) {
    this.words = words;
  }

  // read reads bytes of the image file; empty if they are not an image ImageReader can walk
  static read(read: (off: number, len: number) => Uint8Array | null): ModuleDirs {
    const words: DirWord[] = [];
    const size = ImageIndex.size(read(0, 28));
    const bytes = size < 0 ? null : read(0, size);
    if (!bytes || bytes.length !== size) return new ModuleDirs(words);
    const index = new ImageIndex(bytes);
    // a directory resource as the file offset of its words and their values
    const content = (a: number[] | null) => {
      if (!a || a[6]) return null;
      const at = size + a[5], data = read(at, a[7]);
      if (!data || data.length !== a[7]) return null;
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      return { at, list: Array.from({ length: data.length >> 2 }, (_, i) => dv.getUint32(i * 4, true)) };
    };
    // /modules: the location offset of each /modules/<module>
    const modules = content(index.find("/modules"));
    const packages = content(index.find("/packages"));
    if (!modules || !packages) return new ModuleDirs(words);
    const names = modules.list.map((off) => index.str(index.attrs(off)[3]));
    const base = modules.list[names.indexOf("java.base")];
    if (base === undefined) return new ModuleDirs(words);
    // ImageReader makes each directory once, so a repeat of java.base adds nothing
    names.forEach((m, i) => m !== "java.base" && words.push({ at: modules.at + i * 4, modules: [m], words: [base] }));
    // /packages: the location offset of each /packages/<package>, whose
    // content is [empty flag, module name] pairs. A pair with the empty
    // string (offset 0) names no module, and a repeated package adds nothing.
    let kept = -1;
    const orphans: DirWord[] = [];
    packages.list.forEach((off, i) => {
      const pkg = content(index.attrs(off));
      if (!pkg) return;
      const mods: string[] = [];
      for (let j = 0; j + 1 < pkg.list.length; j += 2) {
        const m = index.str(pkg.list[j + 1]);
        mods.push(m);
        if (m !== "java.base") words.push({ at: pkg.at + j * 4, modules: [m], words: [1, 0] });
      }
      if (mods.includes("java.base")) kept = kept < 0 ? off : kept;
      else orphans.push({ at: packages.at + i * 4, modules: mods, words: [] });
    });
    if (kept >= 0) for (const o of orphans) words.push({ ...o, words: [kept] });
    return new ModuleDirs(words.sort((a, b) => a.at - b.at));
  }

  // data, the bytes of the image at off, with the words naming modules that
  // are missing rewritten in a copy
  hide(off: number, data: Uint8Array, missing: (module: string) => boolean): Uint8Array {
    const end = off + data.length;
    let lo = 0, hi = this.words.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.words[mid].at + 8 <= off) lo = mid + 1;
      else hi = mid;
    }
    let out = data;
    for (let k = lo; k < this.words.length && this.words[k].at < end; k++) {
      const w = this.words[k];
      if (!w.modules.every(missing)) continue;
      if (out === data) out = data.slice();
      for (let i = 0; i < w.words.length * 4; i++) {
        const p = w.at + i - off;
        if (p >= 0 && p < out.length) out[p] = (w.words[i >> 2] >>> ((i & 3) * 8)) & 255;
      }
    }
    return out;
  }
}

function modifiedUtf8(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 0 && c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}
