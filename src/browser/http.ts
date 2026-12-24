// Read-only VFS backend over HTTP for use inside a Web Worker, where
// synchronous XHR is allowed. An optional index (from the boot pack) answers
// stat/list without requests, and preloaded file contents skip the network.

import type { Backend, Stat } from "../fs.ts";
import { ModuleDirs } from "../jimage.ts";

export interface Pack {
  files: Map<string, Uint8Array>;
  // path -> size, or -1 for directories
  index: PackIndex | null;
  // path -> name of the lazily fetched pack that holds it
  lazy: Map<string, string>;
  // path -> the image file holding it and its offset there
  offsets: Map<string, { image: string; at: number }>;
  // path -> where the bytes from each start on are, for a file split across
  // image files, sorted by start; offsets has the first part
  parts: Map<string, { start: number; image: string; at: number }[]>;
  // path -> parts of a file read in ranges (the JDK image), as [offset, bytes]
  // sorted by offset
  ranges: Map<string, [number, Uint8Array][]>;
  // path -> the lazily fetched packs with more parts of it, and their
  // [start, end) offsets in pairs
  lazyRanges: Map<string, { name: string; spans: number[] }[]>;
  // path -> [start, end) of a jimage's directory resources
  dirs: Map<string, [number, number]>;
}

const utf8 = new TextDecoder();

// Pack layout: repeated [u16 path length][path][u32 size][bytes]. In the boot
// pack, "/index.prefix" holds prefix-coded "d path" and "f path size
// [image:offset] [pack]" lines. A file with an offset is read in ranges from
// an image, and a "p path start image:offset" line after it says the
// file's bytes from start on are in another one. A "t path start end"
// line says bytes [start, end) of a jimage are its directory resources
// (ModuleDirs). A named pack is
// <name>.pack next to it and is fetched whole the first time one of its files
// is read. An entry named
// "@<offset>:<path>" holds part of a file read in ranges, and one named
// "@lazy:<pack>:<path>" lists, as u32 start and end pairs, the parts of it
// that pack holds. An image is a folder of files of IMAGE_PART bytes,
// <image>/<n>.pack, each fetched whole: a static host can compress those, but
// not a range of a larger file.
export function parsePack(buf: ArrayBuffer): Pack {
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const files = new Map<string, Uint8Array>();
  for (let p = 0; p < buf.byteLength;) {
    const n = dv.getUint16(p);
    const path = utf8.decode(u8.subarray(p + 2, p + 2 + n));
    p += 2 + n;
    const size = dv.getUint32(p);
    files.set(path, u8.subarray(p + 4, p + 4 + size));
    p += 4 + size;
  }
  const pack: Pack = { files, index: null, lazy: new Map(), offsets: new Map(), parts: new Map(), ranges: new Map(), lazyRanges: new Map(), dirs: new Map() };
  for (const [p, data] of files) {
    if (p[0] !== "@") continue;
    files.delete(p);
    const colon = p.indexOf(":");
    if (p.startsWith("@lazy:")) {
      const at = p.indexOf(":", 6);
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const spans = Array.from({ length: data.length / 4 }, (_, i) => dv.getUint32(i * 4));
      const path = p.slice(at + 1);
      let lazy = pack.lazyRanges.get(path);
      if (!lazy) pack.lazyRanges.set(path, (lazy = []));
      lazy.push({ name: p.slice(6, at), spans });
    } else {
      const path = p.slice(colon + 1);
      let parts = pack.ranges.get(path);
      if (!parts) pack.ranges.set(path, (parts = []));
      parts.push([Number(p.slice(1, colon)), data]);
    }
  }
  for (const parts of pack.ranges.values()) parts.sort((a, b) => a[0] - b[0]);
  const raw = files.get("/index.prefix") ?? files.get("/index.txt");
  if (raw) {
    pack.index = new PackIndex();
    addIndex(pack, utf8.decode(raw), files.has("/index.prefix"));
    files.delete("/index.txt");
    files.delete("/index.prefix");
  }
  return pack;
}

export function addPack(pack: Pack, more: Pack) {
  for (const [p, d] of more.files) pack.files.set(p, d);
  for (const [p, parts] of more.ranges) {
    const all = [...(pack.ranges.get(p) ?? []), ...parts].sort((a, b) => a[0] - b[0]);
    pack.ranges.set(p, all);
  }
}

// Bytes [off, off + len) of path if one packed part holds them all.
export function packedRange(pack: Pack, path: string, off: number, len: number): Uint8Array | undefined {
  const parts = pack.ranges.get(path);
  if (!parts) return undefined;
  let lo = 0, hi = parts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (parts[mid][0] <= off) lo = mid;
    else hi = mid - 1;
  }
  const [start, data] = parts[lo];
  return start <= off && off + len <= start + data.length ? data.subarray(off - start, off - start + len) : undefined;
}

// The lazy pack holding byte off of path, if it has not been added yet.
function lazyRangePack(pack: Pack, path: string, off: number): string | undefined {
  for (const lazy of pack.lazyRanges.get(path) ?? []) {
    for (let i = 0; i < lazy.spans.length; i += 2) if (lazy.spans[i] <= off && off < lazy.spans[i + 1]) return lazy.name;
  }
  return undefined;
}

// A pack's index, with each directory's names listed once they are asked for.
export class PackIndex extends Map<string, number> {
  // directory -> names in it, built for the entries there were at the time
  private dirs: Map<string, string[]> | null = null;
  private dirsSize = 0;

  constructor() {
    super([["/", -1]]);
  }

  // The names in each directory. Entries are only ever added, so a change in
  // size means new ones.
  children(): Map<string, string[]> {
    if (this.dirs && this.dirsSize === this.size) return this.dirs;
    const dirs = new Map<string, string[]>();
    for (const p of this.keys()) {
      if (p === "/") continue;
      const i = p.lastIndexOf("/");
      const parent = i === 0 ? "/" : p.slice(0, i);
      let names = dirs.get(parent);
      if (!names) dirs.set(parent, (names = []));
      names.push(p.slice(i + 1));
    }
    this.dirs = dirs;
    this.dirsSize = this.size;
    return dirs;
  }

}

// Adds index lines to a pack that has an index. Runs on every start, so it
// scans with indexOf rather than split and regexes.
export function addIndex(pack: Pack, text: string, prefix = false) {
  const index = pack.index!;
  const images = new Map<string, string>();
  let previous = "";
  for (let s = 0; s < text.length;) {
    let e = text.indexOf("\n", s);
    if (e < 0) e = text.length;
    let line = text.slice(s, e);
    s = e + 1;
    if (prefix) {
      const space = line.indexOf(" ");
      line = previous.slice(0, +line.slice(0, space)) + line.slice(space + 1);
      previous = line;
    }
    const a = line.indexOf(" ", 2);
    const path = a < 0 ? line.slice(2) : line.slice(2, a);
    if (line[0] === "d") index.set(path, -1);
    else if (line[0] === "f") {
      let b = line.indexOf(" ", a + 1);
      if (b < 0) b = line.length;
      index.set(path, +line.slice(a + 1, b));
      if (b === line.length) continue;
      let c = line.indexOf(" ", b + 1);
      if (c < 0) c = line.length;
      const colon = line.lastIndexOf(":", c);
      if (colon > b) {
        const module = line.slice(b + 1, colon);
        let image = images.get(module);
        if (image === undefined) images.set(module, (image = `/${module}`));
        pack.offsets.set(path, { image, at: +line.slice(colon + 1, c) });
        if (c === line.length) continue;
        b = c;
      }
      pack.lazy.set(path, line.slice(b + 1));
    } else if (line[0] === "t") {
      const b = line.indexOf(" ", a + 1);
      pack.dirs.set(path, [+line.slice(a + 1, b), +line.slice(b + 1)]);
    } else if (line[0] === "p") {
      const b = line.indexOf(" ", a + 1), colon = line.lastIndexOf(":");
      const name = line.slice(b + 1, colon);
      let image = images.get(name);
      if (image === undefined) images.set(name, (image = `/${name}`));
      let parts = pack.parts.get(path);
      if (!parts) pack.parts.set(path, (parts = []));
      parts.push({ start: +line.slice(a + 1, b), image, at: +line.slice(colon + 1) });
    }
  }
}

// Where byte off of a file read in ranges is: the image, the offset
// there, and how many bytes from off on that part of the file holds.
export function imagePart(pack: Pack, path: string, off: number): { image: string; at: number; len: number } | undefined {
  const first = pack.offsets.get(path);
  if (!first) return undefined;
  let { image, at } = first, start = 0, end = pack.index!.get(path)!;
  for (const p of pack.parts.get(path) ?? []) {
    if (p.start > off) {
      end = p.start;
      break;
    }
    ({ image, at, start } = p);
  }
  return { image, at: at + off - start, len: end - off };
}

// The size of the files an image is cut into. Smaller ones cost a page more
// round trips, and larger ones more bytes it does not need.
export const IMAGE_PART = 256 << 10;
export const imageFile = (image: string, part: number) => `${image}/${part}.pack`;

const BLOCK = 64 << 10;
// small files fetched ahead that may wait unread
const MAX_AHEAD = 64;

// the file in a directory on the server that lists it, for list() and stat()
export const LISTING = "java-web.list";

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function compressed(xhr: XMLHttpRequest): boolean {
  const enc = xhr.getResponseHeader("Content-Encoding");
  return !!enc && enc !== "identity";
}

// Whether a 206 holds exactly the bytes asked for. Headers a cross-origin
// server does not expose read as null and are not checked.
function rangeOk(xhr: XMLHttpRequest, start: number, got: number): boolean {
  if (compressed(xhr)) return false;
  const range = xhr.getResponseHeader("Content-Range");
  if (range === null) return true;
  const m = /^bytes (\d+)-(\d+)\//.exec(range);
  return m !== null && Number(m[1]) === start && Number(m[2]) - start + 1 === got;
}

export class HttpBackend implements Backend {
  readonly writable = false;
  private readonly base: string;
  private readonly pack: Pack;
  private cache = new Map<string, Uint8Array | null>();
  private stats = new Map<string, Stat | null>();

  private fetchedPacks = new Set<string>();
  // 64 KB blocks of files read in parts, by path
  private blocks = new Map<string, Map<number, Uint8Array>>();
  // the files of each image fetched so far, by number
  private images = new Map<string, Map<number, Uint8Array>>();
  // images and files read in ranges that the server does not have
  private missing = new Set<string>();
  // directory listings by path, null where the server has none
  private listings = new Map<string, string[] | null>();
  // the directory whose listing turns on listings for it and the directories below it
  private readonly listingRoot: string;
  private moduleDirs: ModuleDirs | undefined;
  // images the server answered a HEAD request for
  private served = new Set<string>();
  // small files fetched ahead that nothing has read yet, those still to ask for, and the requests under way
  private ahead = new Set<string>();
  private aheadQueue: string[] = [];
  private aheadBusy = 0;

  constructor(base: string, pack: Pack = { files: new Map(), index: null, lazy: new Map(), offsets: new Map(), parts: new Map(), ranges: new Map(), lazyRanges: new Map(), dirs: new Map() }, listingRoot = "/") {
    this.base = base.endsWith("/") ? base.slice(0, -1) : base;
    this.pack = pack;
    this.listingRoot = listingRoot;
  }

  private request(method: string, path: string): XMLHttpRequest | null {
    const xhr = new XMLHttpRequest();
    xhr.open(method, this.base + encodePath(path), false);
    if (method === "GET") xhr.responseType = "arraybuffer";
    try {
      xhr.send();
    } catch {
      return null;
    }
    return xhr.status === 200 ? xhr : null;
  }

  stat(path: string): Stat | null {
    const idx = this.pack.index;
    if (idx) {
      const size = idx.get(path);
      return size === undefined ? null : { dir: size < 0, size: Math.max(size, 0), mtime: 0 };
    }
    if (path === "/") return { dir: true, size: 0, mtime: 0 };
    if (this.stats.has(path)) return this.stats.get(path)!;
    const known = this.cache.get(path);
    let st: Stat | null = null;
    const slash = path.lastIndexOf("/");
    const siblings = known || path.endsWith(".class") ? null : this.listing(path.slice(0, slash) || "/");
    if (known) st = { dir: false, size: known.length, mtime: 0 };
    else if (siblings) {
      // the listing of the parent says what is there
      const name = path.slice(slash + 1);
      if (siblings.includes(name + "/")) st = { dir: true, size: 0, mtime: 0 };
      else if (siblings.includes(name)) st = this.fileStat(path);
    } else if (path.endsWith(".class")) {
      const data = this.read(path);
      if (data) st = { dir: false, size: data.length, mtime: 0 };
    } else {
      // HTTP cannot tell us about directories. An extensionless path that is
      // missing, or answered with an HTML page (a server's directory index),
      // is taken to be one, so class folders work on the classpath.
      const bare = !path.slice(slash + 1).includes(".");
      st = this.fileStat(path, bare);
    }
    this.stats.set(path, st);
    return st;
  }

  // A file's size from a HEAD request. With bare, a missing path or an HTML
  // page (a server's directory index) is taken for a directory.
  private fileStat(path: string, bare = false): Stat | null {
    const xhr = this.request("HEAD", path);
    if (bare && (!xhr || xhr.getResponseHeader("Content-Type")?.startsWith("text/html"))) return { dir: true, size: 0, mtime: 0 };
    if (!xhr) return null;
    if (compressed(xhr)) {
      // the length is of the compressed body, so read the file to size it
      const data = this.read(path);
      return data && { dir: false, size: data.length, mtime: 0 };
    }
    const size = Number(xhr.getResponseHeader("Content-Length") ?? 0);
    if (size > 0 && size <= BLOCK) this.fetchAhead(path);
    return { dir: false, size, mtime: 0 };
  }

  // A program that asks for a small file mostly reads it later: javac sizes all
  // its sources and then opens each. They are fetched meanwhile, a few at a
  // time, until too many wait unread. A read before then asks for the file itself.
  private fetchAhead(path: string) {
    if (this.ahead.size >= MAX_AHEAD) return;
    this.ahead.add(path);
    this.aheadQueue.push(path);
    if (this.aheadBusy < 4) void this.fetchQueued();
  }

  private async fetchQueued() {
    this.aheadBusy++;
    for (let path; (path = this.aheadQueue.shift()) !== undefined;) {
      if (this.cache.has(path)) continue;
      let data: Uint8Array | null = null;
      try {
        const res = await fetch(this.base + encodePath(path));
        if (res.ok) data = new Uint8Array(await res.arrayBuffer());
      } catch {
        // the read reports it
      }
      // nothing waits for a reader when it failed, or is not the small file the server announced
      if (!data || data.length > BLOCK) this.ahead.delete(path);
      else if (!this.cache.has(path)) this.cache.set(path, data);
    }
    this.aheadBusy--;
  }

  // The names in dir from its listing file, LISTING, as `ls -p` writes it:
  // one per line, directories ending in "/". Null when the server has none.
  // Only a site with a listing at listingRoot is asked for others, and only
  // for directories below it, so other sites see no extra requests.
  private listing(dir: string): string[] | null {
    let names = this.listings.get(dir);
    if (names !== undefined) return names;
    const root = this.listingRoot;
    if (dir !== root && (!dir.startsWith(root === "/" ? "/" : `${root}/`) || this.listing(root) === null)) return null;
    const xhr = this.request("GET", `${dir === "/" ? "" : dir}/${LISTING}`);
    names = null;
    if (xhr && !xhr.getResponseHeader("Content-Type")?.startsWith("text/html")) {
      names = new TextDecoder().decode(xhr.response as ArrayBuffer).split("\n")
        .map((n) => n.replace(/\r$/, "")).filter((n) => n !== "" && n !== LISTING);
    }
    this.listings.set(dir, names);
    return names;
  }

  read(path: string): Uint8Array | null {
    const packed = this.pack.files.get(path);
    if (packed) return packed;
    // before lazy: a module's lazy entries appear once its index is parsed
    if (this.pack.index && !this.pack.index.has(path)) return null;
    const name = this.pack.lazy.get(path);
    if (name !== undefined && !this.fetchedPacks.has(name)) {
      this.fetchedPacks.add(name);
      const xhr = this.request("GET", `/${name}.pack`);
      if (xhr) addPack(this.pack, parsePack(xhr.response as ArrayBuffer));
      return this.read(path);
    }
    this.ahead.delete(path);
    if (this.cache.has(path)) return this.cache.get(path)!;
    const at = this.pack.offsets.get(path);
    if (at !== undefined) return this.readRange(path, 0, this.pack.index!.get(path)!);
    const xhr = this.request("GET", path);
    const data = xhr ? new Uint8Array(xhr.response as ArrayBuffer) : null;
    this.cache.set(path, data);
    return data;
  }

  readRange(path: string, off: number, len: number): Uint8Array | null {
    this.ahead.delete(path);
    const data = this.range(path, off, len);
    const dirs = this.pack.dirs.get(path);
    if (!data || !dirs || off + data.length <= dirs[0] || off >= dirs[1]) return data;
    this.moduleDirs ??= ModuleDirs.read((o, n) => this.range(path, o, n));
    return this.moduleDirs.hide(off, data, (m) => this.imageMissing(path, `/${m}`));
  }

  // Asks for the first file of every module image, without blocking, so the first listing
  // of the module folders does not wait on one request per module in turn.
  // imageMissing asks for any still unanswered. Only a few at a time: over
  // HTTP/1.1 a synchronous request would otherwise wait for all of them.
  checkImages(): Promise<void> {
    const images = new Set<string>();
    for (const path of this.pack.dirs.keys()) for (const p of this.pack.parts.get(path) ?? []) images.add(p.image);
    const rest = images.values();
    const ask = async () => {
      for (const image of rest) {
        await fetch(this.base + encodePath(imageFile(image, 0)), { method: "HEAD" }).then((r) => this.answered(image, r.status), () => {});
      }
    };
    return Promise.all([ask(), ask(), ask(), ask()]).then(() => {});
  }

  // Whether the server lacks the image of a module of the image at path,
  // asked once.
  private imageMissing(path: string, image: string): boolean {
    if (!this.pack.parts.get(path)?.some((p) => p.image === image)) return false;
    if (this.missing.has(image)) return true;
    if (this.images.has(image) || this.served.has(image)) return false;
    const xhr = new XMLHttpRequest();
    xhr.open("HEAD", this.base + encodePath(imageFile(image, 0)), false);
    try {
      xhr.send();
    } catch {
      return false;
    }
    this.answered(image, xhr.status);
    return this.missing.has(image);
  }

  private answered(image: string, status: number) {
    if (status !== 404) this.served.add(image);
    else if (!this.missing.has(image)) {
      this.missing.add(image);
      console.warn(`java-web: ${this.base}${image} is missing, so the classes in it do not load`);
    }
  }

  // Fetches missing 64 KB blocks with Range requests, each run of them in
  // one request. A server that ignores Range sends the whole file instead.
  private range(path: string, off: number, len: number): Uint8Array | null {
    const whole = this.pack.files.get(path) ?? this.cache.get(path);
    if (whole) return whole.subarray(off, off + len);
    if (len === 0) return new Uint8Array(0);
    const part = packedRange(this.pack, path, off, len);
    if (part) return part;
    const lazy = lazyRangePack(this.pack, path, off);
    if (lazy !== undefined && !this.fetchedPacks.has(lazy)) {
      this.fetchedPacks.add(lazy);
      const xhr = this.request("GET", `/${lazy}.pack`);
      if (xhr) addPack(this.pack, parsePack(xhr.response as ArrayBuffer));
      return this.range(path, off, len);
    }
    const at = this.pack.index ? imagePart(this.pack, path, off) : undefined;
    if (at !== undefined) {
      if (len <= at.len || at.len <= 0) return this.imageRange(at.image, at.at, len);
      const head = this.imageRange(at.image, at.at, at.len);
      const rest = head && this.range(path, off + at.len, len - at.len);
      if (!head || !rest) return null;
      const out = new Uint8Array(len);
      out.set(head);
      out.set(rest, head.length);
      return out;
    }
    if (this.missing.has(path)) return null;
    let blocks = this.blocks.get(path);
    if (!blocks) this.blocks.set(path, (blocks = new Map()));
    const first = Math.floor(off / BLOCK), last = Math.floor((off + len - 1) / BLOCK);
    for (let b = first; b <= last; b++) {
      if (blocks.has(b)) continue;
      let end = b;
      while (end < last && !blocks.has(end + 1)) end++;
      const xhr = new XMLHttpRequest();
      xhr.open("GET", this.base + encodePath(path), false);
      xhr.responseType = "arraybuffer";
      xhr.setRequestHeader("Range", `bytes=${b * BLOCK}-${(end + 1) * BLOCK - 1}`);
      try {
        xhr.send();
      } catch {
        // a compressed range fails to decode
        return this.readWhole(path, off, len);
      }
      const data = new Uint8Array(xhr.response as ArrayBuffer);
      if (xhr.status === 200) {
        this.cache.set(path, data);
        this.blocks.delete(path);
        return data.subarray(off, off + len);
      }
      if (xhr.status === 404) {
        this.missing.add(path);
        console.warn(`java-web: ${this.base}${path} is missing, so the classes in it do not load`);
      }
      if (xhr.status !== 206) return null;
      if (!rangeOk(xhr, b * BLOCK, data.length)) return this.readWhole(path, off, len);
      for (let i = b; i <= end; i++) blocks.set(i, data.subarray((i - b) * BLOCK, (i - b + 1) * BLOCK));
      b = end;
    }
    const out = new Uint8Array(len);
    for (let b = first, at = 0; b <= last; b++) {
      const block = blocks.get(b)!;
      const from = b === first ? off - b * BLOCK : 0;
      const part = block.subarray(from, Math.min(block.length, from + len - at));
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  private imageRange(image: string, off: number, len: number): Uint8Array | null {
    const out = new Uint8Array(len);
    for (let at = 0; at < len;) {
      const n = Math.floor((off + at) / IMAGE_PART);
      const from = off + at - n * IMAGE_PART;
      const bytes = this.fetchPart(image, n)?.subarray(from, from + len - at);
      if (!bytes?.length) return null;
      out.set(bytes, at);
      at += bytes.length;
    }
    return out;
  }

  private fetchPart(image: string, n: number): Uint8Array | null {
    const known = this.images.get(image)?.get(n);
    if (known) return known;
    if (this.missing.has(image)) return null;
    const xhr = new XMLHttpRequest();
    xhr.open("GET", this.base + encodePath(imageFile(image, n)), false);
    xhr.responseType = "arraybuffer";
    try {
      xhr.send();
    } catch {
      return null;
    }
    if (xhr.status === 404) this.answered(image, 404);
    if (xhr.status !== 200) return null;
    const data = new Uint8Array(xhr.response as ArrayBuffer);
    let parts = this.images.get(image);
    if (!parts) this.images.set(image, (parts = new Map()));
    parts.set(n, data);
    return data;
  }

  // When ranges of a file come back wrong, reads all of it once: a whole
  // response decodes correctly even from a host that compresses it. A range
  // that fails to decode throws as a network error does, so a failed read
  // here is taken as the network's, and later reads try again.
  private readWhole(path: string, off: number, len: number): Uint8Array | null {
    const xhr = this.request("GET", path);
    if (!xhr) return null;
    console.warn(`java-web: range reads of ${this.base}${path} came back compressed or wrong, so it is read whole. Serve it without compression (as .jar files are on GitHub Pages).`);
    const data = new Uint8Array(xhr.response as ArrayBuffer);
    this.cache.set(path, data);
    this.blocks.delete(path);
    return data.subarray(off, off + len);
  }

  list(path: string): string[] | null {
    if (this.pack.index) return listIndex(this.pack.index, path);
    return this.listing(path)?.map((n) => (n.endsWith("/") ? n.slice(0, -1) : n)) ?? null;
  }
}

// The names in a directory of a pack index, or null if path is not one.
export function listIndex(idx: PackIndex, path: string): string[] | null {
  if (idx.get(path) !== -1) return null;
  return [...(idx.children().get(path) ?? [])];
}
