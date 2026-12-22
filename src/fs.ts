// Virtual file system the Java side sees. Paths are absolute and use "/".

import { sha256Bytes } from "./natives/crypto.ts";

export interface Space {
  bsize: bigint;
  blocks: bigint;
  bfree: bigint;
  bavail: bigint;
}

export interface Stat {
  dir: boolean;
  size: number;
  mtime: number;
  // the modification time in nanoseconds, when it was set with more precision
  // than mtime keeps
  mtimeNs?: bigint;
  // the access time, when the backend keeps one (mtime otherwise), and in nanoseconds
  atime?: number;
  atimeNs?: bigint;
  // permission and special bits, when the backend can report them
  mode?: number;
  // a socket, FIFO or device on the host, which cannot be opened here
  special?: boolean;
  // a character device; it streams and is never read whole
  device?: boolean;
  // lstat of a symbolic link: the length of its target, which is also its size
  link?: number;
  // the host's inode number and link count, so hard links and links to a file share a key
  ino?: number;
  nlink?: number;
}

// The same in every mount layout, so SecureRandom and the like work in the
// browser too. Host devices are never touched.
const DEVICES = new Set(["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"]);

// Errors carry an errno name in `code`, as Node's do.
export interface FileHandle {
  size(): number;
  ino(): number;
  read(dst: Uint8Array, off: number, len: number, pos: number): number;
  write(src: Uint8Array, pos: number): void;
  truncate(size: number): void;
  // waits until the disk has the file's bytes, and its times too unless dataOnly
  sync?(dataOnly: boolean): void;
  close(): void;
}

export interface Backend {
  readonly writable: boolean;
  openFile?(path: string, write: boolean, truncate: boolean, readable: boolean): FileHandle;
  // A host backend can follow symlinks before resolving parent components.
  resolvePath?(path: string): string | null;
  stat(path: string): Stat | null;
  read(path: string): Uint8Array | null;
  // bytes [off, off + len) of a file, for backends that can read part of one
  readRange?(path: string, off: number, len: number): Uint8Array | null;
  canReadRange?(path: string): boolean;
  list(path: string): string[] | null;
  write?(path: string, data: Uint8Array): boolean;
  // the errno code (such as "ENOSPC") of the last failed write to path
  writeError?(path: string): string | undefined;
  mkdir?(path: string): boolean;
  remove?(path: string): boolean;
  rename?(from: string, to: string): boolean;
  // the file system holding path: block size and block counts, as statvfs gives them
  space?(path: string): Space | null;
  // sets the modification time, and the access time when given, in milliseconds since the epoch
  setMtime?(path: string, ms: number, noFollow?: boolean, atimeMs?: number): boolean;
  // whether the host refuses to write the file, or to create it when it is missing
  denied?(path: string): boolean;
  // which file path names, kept across writes and renames, so a descriptor can
  // tell the file it opened from one renamed over it or created after an unlink
  identity?(path: string): number | undefined;
  // sets the permission bits to f(current bits)
  chmod?(path: string, f: (mode: number) => number): boolean;
  chmodError?(path: string): string | undefined;
  // whether the host allows reading (4) and executing (1), as access(2)
  access?(path: string, mode: number): boolean;
  // symbolic and hard links, for a host that has them; failures return the errno code
  lstat?(path: string): Stat | null;
  readlink?(path: string): { target: string } | { code: string };
  symlink?(target: string, path: string): string | undefined;
  link?(existing: string, path: string): string | undefined;
  // the path with every link resolved, where the missing tail stays as written
  realpath?(path: string): string | null;
  // reports changes others make to a directory's entries (name "" is the directory itself); returns what stops it
  watch?(path: string, onEvent: (name: string, event: "create" | "modify" | "delete") => void): (() => void) | null;
  // changes whenever the entry's content or times do, "" when it is missing, undefined when it cannot be read
  signature?(path: string): string | undefined;
}

export interface WarmTrace {
  reads: [string, string][];
  missing: string[];
  lists: [string, string[] | null][];
}

const TRACE_LIMIT = 128 << 10;

function digest(data: Uint8Array): string {
  return sha256Bytes(data);
}

export function normalize(path: string): string {
  if (path.length > 1 && path[0] === "/" && !path.endsWith("/") && !path.endsWith("/.") && !path.endsWith("/..") &&
    !path.includes("//") && !path.includes("/./") && !path.includes("/../")) return path;
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return "/" + out.join("/");
}

export class VFS {
  // path -> the time a VM set, and the mtime the backend reported right after
  private setTimes = new Map<string, { ms: number; ns: bigint; atime?: { ms: number; ns: bigint } }>();
  private mounts: { prefix: string; backend: Backend }[] = [];
  private hidden: string[] = [];
  private warmTrace: WarmTrace | null = null;
  private warmTraceSize = 0;
  private warmTraceTooLarge = false;
  // paths the VM itself changed while tracing: saved as they are at save time
  private warmChanged: Set<string> | null = null;

  beginWarmTrace(): boolean {
    if (this.warmTrace) return false;
    this.warmTrace = { reads: [], missing: [], lists: [] };
    this.warmChanged = new Set();
    this.warmTraceSize = 0;
    this.warmTraceTooLarge = false;
    return true;
  }

  endWarmTrace(): WarmTrace | null {
    const trace = this.warmTraceTooLarge ? null : this.warmTrace;
    this.warmTrace = null;
    this.warmChanged = null;
    this.warmTraceTooLarge = false;
    return trace;
  }

  // What the traced paths hold now. A later start checks against this, so a
  // file the warm-up wrote itself (javac's output) does not count as changed.
  peekWarmTrace(): WarmTrace | null {
    if (!this.warmTrace || this.warmTraceTooLarge) return null;
    const changed = this.warmChanged!;
    const touched = (p: string) => changed.has(p) || [...changed].some((c) => c.startsWith(p === "/" ? "/" : p + "/"));
    const trace: WarmTrace = { reads: [], missing: [], lists: [] };
    const tracing = this.warmTrace;
    this.warmTrace = null;
    try {
      for (const [p, hash] of tracing.reads) {
        if (!changed.has(p)) trace.reads.push([p, hash]);
        else {
          const now = this.read(p);
          if (now) trace.reads.push([p, digest(now)]);
          else trace.missing.push(p);
        }
      }
      for (const p of tracing.missing) {
        const now = changed.has(p) ? this.read(p) : null;
        if (now) trace.reads.push([p, digest(now)]);
        // a directory the warm-up made itself needs no check
        else if (!changed.has(p) || !this.stat(p)) trace.missing.push(p);
      }
      for (const [p, names] of tracing.lists) trace.lists.push([p, touched(p) ? this.list(p) : names]);
    } finally {
      this.warmTrace = tracing;
    }
    return trace;
  }

  recordWarmFile(path: string) {
    if (!this.warmTrace || path === "/jdk" || path.startsWith("/jdk/")) return;
    if (!this.read(path)) this.warmTraceTooLarge = true;
  }

  private traceMissing(path: string) {
    if (!this.warmTrace || this.warmTraceTooLarge) return;
    path = normalize(path);
    if (path === "/jdk" || path.startsWith("/jdk/")) return;
    if (this.warmTrace.missing.includes(path)) return;
    this.warmTraceSize += path.length;
    if (this.warmTraceSize > TRACE_LIMIT) this.warmTraceTooLarge = true;
    this.warmTrace.missing.push(path);
  }

  private traceRead(path: string, data: Uint8Array | null) {
    if (!this.warmTrace || this.warmTraceTooLarge) return;
    path = normalize(path);
    if (!data) return this.traceMissing(path);
    if (path === "/jdk" || path.startsWith("/jdk/")) return;
    const reads = this.warmTrace.reads;
    const old = reads.find(([p]) => p === path);
    const hash = digest(data);
    // a file that changed while the warm-up ran cannot be checked later
    if (old) {
      if (old[1] !== hash) this.warmTraceTooLarge = true;
      return;
    }
    this.warmTraceSize += path.length + hash.length;
    if (this.warmTraceSize > TRACE_LIMIT) { this.warmTraceTooLarge = true; return; }
    reads.push([path, hash]);
  }

  warmTraceMismatch(trace: WarmTrace): string | null {
    for (const [path, hash] of trace.reads) {
      if (this.warmTraceDigest(path) !== hash) return `file changed: ${path}`;
    }
    for (const path of trace.missing) if (this.stat(path) !== null) return `path appeared: ${path}`;
    for (const [path, names] of trace.lists) {
      const now = this.list(path);
      if (now === null ? names !== null : names === null || now.length !== names.length || now.some((n, i) => n !== names[i])) return `directory changed: ${path}`;
    }
    return null;
  }

  private warmTraceDigest(path: string): string | null {
    const data = this.read(path);
    return data ? digest(data) : null;
  }

  private watchers = new Set<(path: string, event: "create" | "modify" | "delete") => void>();

  watchChanges(watcher: (path: string, event: "create" | "modify" | "delete") => void): () => void {
    this.watchers.add(watcher);
    return () => this.watchers.delete(watcher);
  }

  private changed(path: string, event: "create" | "modify" | "delete") {
    this.changedNormalized(normalize(path), event);
  }

  private changedNormalized(path: string, event: "create" | "modify" | "delete") {
    for (const watcher of this.watchers) watcher(path, event);
    this.warmChanged?.add(path);
    if (this.hostWatches.size === 0) return;
    const watch = this.hostWatches.get(parentOf(path));
    if (!watch) return;
    const name = path.slice(path.lastIndexOf("/") + 1);
    const signature = this.signature(path);
    if (signature === undefined) watch.own.delete(name);
    else watch.own.set(name, signature);
  }

  // Host directories being watched: the entries as the VM last left them, so
  // that only changes others make reach watchers a second time.
  private hostWatches = new Map<string, { stop: () => void; refs: number; own: Map<string, string> }>();

  private signature(path: string): string | undefined {
    const r = this.resolve(path);
    if (!r) return "";
    return r[0].signature ? r[0].signature(r[1]) : "";
  }

  // Starts reporting what others do to a directory on a host backend, as
  // inotify does; the VM's own changes already reach watchers. Returns what stops it.
  watchDirectory(path: string): () => void {
    const dir = normalize(path);
    let watch = this.hostWatches.get(dir);
    if (!watch) {
      const r = this.resolve(dir);
      const stop = r?.[0].watch?.(r[1], (name, event) => this.hostChanged(dir, name, event));
      if (!stop) return () => {};
      watch = { stop, refs: 0, own: new Map() };
      this.hostWatches.set(dir, watch);
    }
    const w = watch;
    w.refs++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--w.refs === 0) {
        w.stop();
        if (this.hostWatches.get(dir) === w) this.hostWatches.delete(dir);
      }
    };
  }

  private hostChanged(dir: string, name: string, event: "create" | "modify" | "delete") {
    const watch = this.hostWatches.get(dir);
    if (!watch) return;
    const path = name === "" ? dir : (dir === "/" ? "" : dir) + "/" + name;
    const signature = name === "" ? undefined : this.signature(path);
    if (signature !== undefined && watch.own.get(name) === signature) return;
    for (const watcher of this.watchers) watcher(path, event);
  }

  resolvePath(path: string): string {
    const normalized = normalize(path);
    if (!path.includes("/..")) return normalized;
    const r = this.resolve(normalized);
    if (!r?.[0].resolvePath) return normalized;
    const prefix = r[1] === "/" && normalized !== "/" ? normalized : normalized.slice(0, normalized.length - r[1].length);
    const raw = prefix === "" ? path : path.startsWith(prefix + "/") ? path.slice(prefix.length) : r[1];
    const resolved = r[0].resolvePath(raw);
    return resolved === null ? normalized : normalize(prefix + resolved);
  }

  mount(prefix: string, backend: Backend) {
    prefix = normalize(prefix);
    this.mounts.push({ prefix, backend });
    this.mounts.sort((a, b) => b.prefix.length - a.prefix.length);
  }

  // Leaves a tree out, as if it were not there.
  hide(path: string) {
    this.hidden.push(normalize(path));
  }

  private isHidden(path: string): boolean {
    return this.hidden.some((h) => path === h || path.startsWith(h + "/"));
  }

  private resolve(path: string): [Backend, string] | null {
    path = normalize(path);
    if (this.hidden.length && this.isHidden(path)) return null;
    for (const { prefix, backend } of this.mounts) {
      if (prefix === "/") return [backend, path];
      if (path === prefix) return [backend, "/"];
      if (path.startsWith(prefix + "/")) return [backend, path.slice(prefix.length)];
    }
    return null;
  }

  // mount points directly under path show up as directories
  private mountsUnder(path: string): string[] {
    const p = normalize(path);
    const names: string[] = [];
    for (const { prefix } of this.mounts) {
      if (prefix === p || prefix === "/") continue;
      const parent = prefix.slice(0, prefix.lastIndexOf("/")) || "/";
      if (parent === p) names.push(prefix.slice(prefix.lastIndexOf("/") + 1));
    }
    return names;
  }

  identity(path: string): number | undefined {
    const r = this.resolve(path);
    return r ? r[0].identity?.(r[1]) : undefined;
  }

  stat(path: string): Stat | null {
    const n = normalize(path);
    if (DEVICES.has(n)) return { dir: false, size: 0, mtime: 0, device: true };
    if (n === "/dev") return { dir: true, size: 0, mtime: 0 };
    if (this.hidden.length && this.isHidden(n)) return null;
    const r = this.resolve(path);
    const s = r ? r[0].stat(r[1]) : null;
    if (s) {
      const set = this.setTimes.get(n);
      if (set?.ms === s.mtime) {
        const atime = set.atime && set.atime.ms === s.atime ? { atimeNs: set.atime.ns } : {};
        return { ...s, mtimeNs: set.ns, ...atime };
      }
      if (set) this.setTimes.delete(n);
      return s;
    }
    if (normalize(path) === "/" || this.mountsUnder(path).length > 0 || this.isMountPoint(path)) {
      return { dir: true, size: 0, mtime: 0 };
    }
    this.traceMissing(n);
    return null;
  }

  private isMountPoint(path: string) {
    const p = normalize(path);
    return this.mounts.some((m) => m.prefix === p);
  }

  read(path: string): Uint8Array | null {
    if (DEVICES.has(normalize(path))) return null;
    const r = this.resolve(path);
    const data = r ? r[0].read(r[1]) : null;
    this.traceRead(path, data);
    return data;
  }

  canOpenFile(path: string, write: boolean): boolean {
    const r = this.resolve(path);
    return !!r && (!write || r[0].writable) && !!r[0].openFile;
  }

  openFile(path: string, write: boolean, truncate: boolean, readable: boolean): FileHandle | undefined {
    const r = this.resolve(path);
    if (!r || ((write || truncate) && !r[0].writable) || !r[0].openFile) return undefined;
    const h = r[0].openFile(r[1], write, truncate, readable);
    // writes through the handle are changes watchers see, as writes through VFS.write are
    const changed = normalize(path);
    return {
      size: () => h.size(),
      ino: () => h.ino(),
      read: (dst, off, len, pos) => h.read(dst, off, len, pos),
      sync: (dataOnly) => h.sync?.(dataOnly),
      close: () => h.close(),
      write: (src, pos) => { h.write(src, pos); this.changedNormalized(changed, "modify"); },
      truncate: (size) => { h.truncate(size); this.changedNormalized(changed, "modify"); },
    };
  }

  canReadRange(path: string): boolean {
    const r = this.resolve(path);
    return !!r && !!r[0].readRange && (r[0].canReadRange?.(r[1]) ?? true);
  }

  readRange(path: string, off: number, len: number): Uint8Array | null {
    const r = this.resolve(path);
    const data = r?.[0].readRange?.(r[1], off, len) ?? null;
    if (this.warmTrace && !path.startsWith("/jdk/") && !this.warmTrace.reads.some(([p]) => p === normalize(path))) this.traceRead(path, r?.[0].read(r[1]) ?? null);
    return data;
  }

  list(path: string): string[] | null {
    const r = this.resolve(path);
    const own = r ? r[0].list(r[1]) : null;
    const extra = this.mountsUnder(path);
    if (!own && extra.length === 0) {
      const absent = this.stat(path)?.dir ? [] : null;
      this.traceList(path, absent);
      return absent;
    }
    const names = [...new Set([...(own ?? []), ...extra])];
    if (!this.hidden.length) {
      this.traceList(path, names);
      return names;
    }
    const dir = normalize(path);
    const visible = names.filter((name) => !this.isHidden(dir === "/" ? `/${name}` : `${dir}/${name}`));
    this.traceList(path, visible);
    return visible;
  }

  private traceList(path: string, names: string[] | null) {
    if (!this.warmTrace || this.warmTraceTooLarge) return;
    path = normalize(path);
    if (path === "/jdk" || path.startsWith("/jdk/")) return;
    if (this.warmTrace.lists.some(([p]) => p === path)) return;
    this.warmTraceSize += path.length + (names?.reduce((n, x) => n + x.length, 0) ?? 0);
    if (this.warmTraceSize > TRACE_LIMIT) { this.warmTraceTooLarge = true; return; }
    this.warmTrace.lists.push([path, names?.slice() ?? null]);
  }

  write(path: string, data: Uint8Array): boolean {
    const r = this.resolve(path);
    if (!r || !r[0].writable) return false;
    const exists = !!r[0].stat(r[1]);
    if (!r[0].write?.(r[1], data)) return false;
    this.changed(path, exists ? "modify" : "create");
    return true;
  }

  writeError(path: string): string | undefined {
    const r = this.resolve(path);
    return r?.[0].writeError?.(r[1]);
  }

  mkdir(path: string): boolean {
    const r = this.resolve(path);
    if (!r || !r[0].writable || !r[0].mkdir?.(r[1])) return false;
    this.changed(path, "create");
    return true;
  }

  remove(path: string): boolean {
    const r = this.resolve(path);
    if (!r || !r[0].writable || !r[0].remove?.(r[1])) return false;
    this.setTimes.delete(normalize(path));
    this.changed(path, "delete");
    return true;
  }

  // whether paths can go through this one: a directory, or a link that may lead to one
  holdsPaths(path: string): boolean {
    const st = this.lstat(path);
    return !!st && (st.dir || st.link !== undefined);
  }

  rename(from: string, to: string): boolean {
    const a = this.resolve(from), b = this.resolve(to);
    if (!a || !b || a[0] !== b[0] || !a[0].writable) return false;
    const tree = this.setTimes.size > 0 && this.holdsPaths(from);
    if (!a[0].rename?.(a[1], b[1])) return false;
    this.changed(from, "delete");
    this.changed(to, "create");
    // set times move with the files, which keep their times
    const src = normalize(from), dst = normalize(to);
    if (!tree) {
      const set = this.setTimes.get(src);
      this.setTimes.delete(src);
      if (set) this.setTimes.set(dst, set);
      else this.setTimes.delete(dst);
      return true;
    }
    const under = (p: string, root: string) => p === root || p.startsWith(root + "/");
    const moved = [...this.setTimes].filter(([p]) => under(p, src));
    for (const p of [...this.setTimes.keys()]) if (under(p, src) || under(p, dst)) this.setTimes.delete(p);
    for (const [p, set] of moved) this.setTimes.set(dst + p.slice(src.length), set);
    return true;
  }

  writable(path: string): boolean {
    const r = this.resolve(path);
    return !!r && r[0].writable;
  }

  // like stat, but a symbolic link reports itself
  lstat(path: string): Stat | null {
    const r = this.resolve(path);
    return (r && r[0].lstat?.(r[1])) || this.stat(path);
  }

  readlink(path: string): { target: string } | { code: string } {
    const r = this.resolve(path);
    return r?.[0].readlink?.(r[1]) ?? { code: this.stat(path) ? "EINVAL" : "ENOENT" };
  }

  // undefined on success, else the errno code; ENOSYS where the backend has no links
  symlink(target: string, path: string): string | undefined {
    const r = this.resolve(path);
    if (!r || !r[0].writable || !r[0].symlink) return "ENOSYS";
    const code = r[0].symlink(target, r[1]);
    if (!code) this.changed(path, "create");
    return code;
  }

  link(existing: string, path: string): string | undefined {
    const a = this.resolve(existing), b = this.resolve(path);
    if (!a || !b || a[0] !== b[0] || !b[0].writable || !b[0].link) return "ENOSYS";
    const code = b[0].link(a[1], b[1]);
    if (!code) this.changed(path, "create");
    return code;
  }

  realpath(path: string): string | null {
    const r = this.resolve(path);
    if (!r?.[0].realpath) return null;
    const real = r[0].realpath(r[1]);
    if (real === null) return null;
    const n = normalize(path);
    // a mount point itself maps to "/" in its backend
    const base = n.slice(0, n.length - (r[1] === "/" ? 0 : r[1].length));
    return normalize(base + real);
  }

  // A file system without its own figures reports 4 KB blocks and no space,
  // as Linux does for virtual file systems such as /proc.
  space(path: string): Space {
    const r = this.resolve(path);
    return (r && r[0].space?.(r[1])) ?? { bsize: 4096n, blocks: 0n, bfree: 0n, bavail: 0n };
  }

  // ns, when given, is the exact time asked for. Hosts keep times as floating
  // point seconds or milliseconds, which lose nanoseconds, so stat reports ns
  // for as long as the file keeps the time this set.
  setMtime(path: string, ms: number, ns?: bigint, noFollow = false, atime?: { ms: number; ns: bigint }): boolean {
    const r = this.resolve(path);
    if (!r || !r[0].writable || !r[0].setMtime?.(r[1], ms, noFollow, atime?.ms)) return false;
    this.changed(path, "modify");
    if (noFollow) return true;
    const n = normalize(path);
    const st = ns === undefined ? null : r[0].stat(r[1]);
    // only a time the host kept, give or take its rounding; a host can clamp it
    if (st && Math.abs(st.mtime - ms) < 1) {
      const kept = atime && st.atime !== undefined && Math.abs(st.atime - atime.ms) < 1;
      this.setTimes.set(n, { ms: st.mtime, ns: ns!, ...(kept ? { atime: { ms: st.atime!, ns: atime.ns } } : {}) });
    } else this.setTimes.delete(n);
    return true;
  }

  denied(path: string): boolean {
    const r = this.resolve(path);
    return !!r && r[0].writable && !!r[0].denied?.(r[1]);
  }

  // undefined when the backend has no permission bits
  chmod(path: string, f: (mode: number) => number): boolean | undefined {
    if (DEVICES.has(normalize(path))) return false;
    const r = this.resolve(path);
    if (!r || !r[0].chmod) return undefined;
    return r[0].writable && r[0].chmod(r[1], f);
  }

  chmodError(path: string): string | undefined {
    const r = this.resolve(path);
    return r?.[0].chmodError?.(r[1]);
  }

  // access(2) on an existing path: mode is 4 read, 2 write, 1 execute
  access(path: string, mode: number): boolean {
    if (DEVICES.has(normalize(path))) return true;
    const r = this.resolve(path);
    if (!r) return false;
    if (mode & 2 && (!r[0].writable || r[0].denied?.(r[1]))) return false;
    return !(mode & 5) || (r[0].access?.(r[1], mode & 5) ?? true);
  }
}

// Writable in-memory tree, for /tmp, /files and strings added by the page.
export interface MemoryEntry {
  data: Uint8Array;
  mtime: number;
  // Backend.identity; given on first use to entries read back from IndexedDB
  id?: number;
}

let nextFileId = 1;

export class MemoryBackend implements Backend {
  readonly writable = true;
  private files = new Map<string, MemoryEntry>();
  // each directory and the names in it
  private dirs = new Map<string, Set<string>>([["/", new Set()]]);
  // told about every change: a file entry, "dir" for a new directory, null when removed
  onChange: ((path: string, entry: MemoryEntry | "dir" | null) => void) | null = null;

  private changed(path: string, entry: MemoryEntry | "dir" | null) {
    this.onChange?.(path, entry);
  }

  private setFile(path: string, entry: MemoryEntry) {
    this.files.set(path, entry);
    this.dirs.get(parentOf(path))!.add(nameOf(path));
    this.changed(path, entry);
  }

  private addDir(path: string) {
    this.dirs.set(path, new Set());
    this.dirs.get(parentOf(path))!.add(nameOf(path));
    this.changed(path, "dir");
  }

  stat(path: string): Stat | null {
    const f = this.files.get(path);
    if (f) return { dir: false, size: f.data.length, mtime: f.mtime };
    return this.dirs.has(path) ? { dir: true, size: 0, mtime: 0 } : null;
  }

  read(path: string) {
    return this.files.get(path)?.data ?? null;
  }

  list(path: string): string[] | null {
    const names = this.dirs.get(path);
    return names ? [...names] : null;
  }

  write(path: string, data: Uint8Array) {
    if (!this.dirs.has(parentOf(path)) || this.dirs.has(path)) return false;
    this.setFile(path, { data, mtime: Date.now(), id: this.files.get(path)?.id ?? nextFileId++ });
    return true;
  }

  mkdir(path: string) {
    if (this.stat(path) || !this.dirs.has(parentOf(path))) return false;
    this.addDir(path);
    return true;
  }

  remove(path: string) {
    const ok = this.files.delete(path) || (path !== "/" && this.dirs.get(path)?.size === 0 && this.dirs.delete(path));
    if (!ok) return false;
    this.dirs.get(parentOf(path))!.delete(nameOf(path));
    this.changed(path, null);
    return true;
  }

  rename(from: string, to: string) {
    const f = this.files.get(from);
    if (!f) return this.renameDir(from, to);
    if (this.dirs.has(to) || !this.dirs.has(parentOf(to))) return false;
    this.files.delete(from);
    this.dirs.get(parentOf(from))!.delete(nameOf(from));
    this.changed(from, null);
    this.setFile(to, f);
    return true;
  }

  // as rename(2): the target may be an empty directory, and not in the one renamed
  private renameDir(from: string, to: string): boolean {
    if (from === to) return this.dirs.has(from);
    if (from === "/" || !this.dirs.has(from) || this.files.has(to) || !this.dirs.has(parentOf(to)) || to.startsWith(from + "/")) return false;
    if (this.dirs.has(to) && !this.remove(to)) return false;
    this.addDir(to);
    for (const name of this.list(from)!) this.rename(`${from}/${name}`, `${to}/${name}`);
    return this.remove(from);
  }

  // directories keep no time
  setMtime(path: string, ms: number) {
    const f = this.files.get(path);
    if (!f) return this.dirs.has(path);
    const entry = { data: f.data, mtime: ms, id: f.id };
    this.files.set(path, entry);
    this.changed(path, entry);
    return true;
  }

  // creates parent directories as needed
  put(path: string, data: Uint8Array, mtime = Date.now()) {
    path = normalize(path);
    const parts = path.split("/").slice(1, -1);
    let dir = "";
    for (const p of parts) {
      dir += "/" + p;
      if (!this.dirs.has(dir)) this.addDir(dir);
    }
    this.setFile(path, { data, mtime, id: this.files.get(path)?.id ?? nextFileId++ });
  }

  identity(path: string) {
    const f = this.files.get(path);
    return f ? (f.id ??= nextFileId++) : undefined;
  }

  putDir(path: string) {
    let dir = "";
    for (const p of normalize(path).split("/").slice(1)) {
      dir += "/" + p;
      if (!this.dirs.has(dir)) this.addDir(dir);
    }
  }
}

function nameOf(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

function parentOf(path: string) {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}
