// Node entry: java-web [-cp path] [-Dk=v] [--debug] Main [args] | -jar app.jar [args]

import { isAssertionFlag, parseAssertions } from "./assertions.ts";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { isMainThread } from "node:worker_threads";
import * as path from "node:path";
import { deserialize, serialize, setFlagsFromString } from "node:v8";
import { createContext, runInContext, runInNewContext } from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bootClassPath, bootPatches } from "./bootpath.ts";
import { VFS } from "./fs.ts";
import type { Backend, Stat } from "./fs.ts";
import { Bridge, nativeTable } from "./bridge.ts";
import { JVM, LM_CLASS, LM_JAR, LM_MODULE, SnapshotError } from "./jvm.ts";
import type { SnapshotImage, WarmSnapshotImage } from "./snapshot.ts";
import type { CodeCache } from "./savedcode.ts";
import { hostNatives } from "./hostnatives.ts";
import { ImageBackend, imageFd } from "./image.ts";
import { NodeNet } from "./net-node.ts";
import { ENV_CHANNEL, javaChild, processNatives } from "./process-node.ts";
import { PendingThrow } from "./thread.ts";
import { JdwpOptionError, parseJdwp } from "./jdwp.ts";
import { parseJavaAgent } from "./agents.ts";
import { heapSize } from "./heapsize.ts";
import { clearAllocationCheck, collector, hasMaxHeap, MAX_HEAP, resetAllocationCheck, setAllocationCheck, setGc, setMaxHeap } from "./runtime.ts";
import type { NetBackend } from "./sockets.ts";

const MAX_FILE = 512 << 20;

// A host directory exposed read-only (or writable) inside the VFS.
export class NodeBackend implements Backend {
  readonly root: string;
  readonly writable: boolean;
  constructor(root: string, writable = false) {
    this.root = path.resolve(root);
    this.writable = writable;
  }
  // read-only trees, like the JDK image, do not change while a VM runs
  private stats = new Map<string, Stat | null>();
  private lists = new Map<string, string[] | null>();
  // p is a normalized VFS path
  private host(p: string) {
    return this.root === "/" ? p : this.root + p;
  }
  openFile(p: string, write: boolean, truncate: boolean, readable: boolean) {
    const flags = write ? (readable ? fs.constants.O_RDWR : fs.constants.O_WRONLY) | (truncate ? fs.constants.O_TRUNC : 0) : fs.constants.O_RDONLY;
    let fd: number;
    try {
      const host = this.host(p);
      const stat = fs.statSync(host, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw Object.assign(new Error("Not a regular file"), { code: "EOPNOTSUPP" });
      fd = fs.openSync(host, flags | fs.constants.O_NONBLOCK, 0o666);
      if (!fs.fstatSync(fd).isFile()) {
        fs.closeSync(fd);
        throw Object.assign(new Error("Not a regular file"), { code: "EOPNOTSUPP" });
      }
    }
    catch (e) {
      this.writeFailure = [p, (e as NodeJS.ErrnoException).code ?? "EIO"];
      throw e;
    }
    return {
      size: () => fs.fstatSync(fd).size,
      ino: () => fs.fstatSync(fd).ino,
      read: (dst: Uint8Array, off: number, len: number, pos: number) => fs.readSync(fd, dst, off, len, pos),
      write: (src: Uint8Array, pos: number) => {
        let n = 0;
        while (n < src.length) n += fs.writeSync(fd, src, n, src.length - n, pos + n);
      },
      truncate: (size: number) => fs.ftruncateSync(fd, size),
      sync: (dataOnly: boolean) => (dataOnly ? fs.fdatasyncSync(fd) : fs.fsyncSync(fd)),
      close: () => fs.closeSync(fd),
    };
  }
  resolvePath(p: string): string | null {
    if (this.root !== "/") return null;
    try {
      const name = path.basename(p);
      if (name === "." || name === "..") return fs.realpathSync.native(p);
      return fs.realpathSync.native(path.dirname(p)) + "/" + name;
    } catch {
      return null;
    }
  }
  stat(p: string): Stat | null {
    if (!this.writable && this.stats.has(p)) return this.stats.get(p)!;
    let st: Stat | null = null;
    try {
      const s = fs.statSync(this.host(p), { throwIfNoEntry: false });
      if (s) {
        st = { dir: s.isDirectory(), size: s.size, mtime: s.mtimeMs, atime: s.atimeMs, mode: s.mode & 0o7777, ino: s.ino, nlink: s.nlink };
        if (!s.isDirectory() && !s.isFile()) st.special = true;
      }
    } catch {
      st = null;
    }
    if (!this.writable) this.stats.set(p, st);
    return st;
  }
  lstat(p: string): Stat | null {
    try {
      const s = fs.lstatSync(this.host(p), { throwIfNoEntry: false });
      if (!s?.isSymbolicLink()) return null;
      return { dir: false, size: s.size, mtime: s.mtimeMs, atime: s.atimeMs, mode: s.mode & 0o7777, link: s.size, ino: s.ino, nlink: s.nlink };
    } catch {
      return null;
    }
  }
  readlink(p: string) {
    try {
      return { target: fs.readlinkSync(this.host(p)) };
    } catch (e) {
      return { code: (e as NodeJS.ErrnoException).code ?? "EIO" };
    }
  }
  symlink(target: string, p: string) {
    try {
      fs.symlinkSync(target, this.host(p));
    } catch (e) {
      return (e as NodeJS.ErrnoException).code ?? "EIO";
    }
  }
  link(existing: string, p: string) {
    try {
      fs.linkSync(this.host(existing), this.host(p));
    } catch (e) {
      return (e as NodeJS.ErrnoException).code ?? "EIO";
    }
  }
  realpath(p: string) {
    const host = this.host(p);
    const rest: string[] = [];
    for (let dir = host; ; dir = path.dirname(dir)) {
      try {
        const real = fs.realpathSync.native(dir);
        const full = path.join(real, ...rest);
        return this.root === "/" ? full : full.startsWith(this.root) ? full.slice(this.root.length) || "/" : null;
      } catch (e) {
        if (dir === path.dirname(dir) || (e as NodeJS.ErrnoException).code === "EACCES") return null;
        rest.unshift(path.basename(dir));
      }
    }
  }
  // Only regular files: readFileSync on a device or pipe can grow without end.
  read(p: string) {
    try {
      const s = fs.statSync(this.host(p));
      if (!s.isFile() || s.size > MAX_FILE) return null;
      // opening a file does not read it on the host, so it must not touch the access time
      let fd: number;
      try {
        fd = fs.openSync(this.host(p), fs.constants.O_RDONLY | (fs.constants.O_NOATIME ?? 0));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
        fd = fs.openSync(this.host(p), fs.constants.O_RDONLY);
      }
      try {
        return new Uint8Array(fs.readFileSync(fd));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }
  // Only the image is read by range. Other files the VFS opens are read whole,
  // so they keep their contents even if the host removes them.
  canReadRange(p: string) { return !this.writable && p === "/lib/modules"; }
  // this VM's descriptor of the JDK image
  private imageFd: number | undefined;
  readRange(p: string, off: number, len: number): Uint8Array | null {
    const image = p === "/lib/modules" && !this.writable;
    try {
      const fd = image ? (this.imageFd ??= imageFd(this.host(p))) : fs.openSync(this.host(p), "r");
      try {
        if (!image && !fs.fstatSync(fd).isFile()) return null;
        const out = new Uint8Array(len);
        let n = 0;
        while (n < len) {
          const got = fs.readSync(fd, out, n, len - n, off + n);
          if (!got) break;
          n += got;
        }
        return out.subarray(0, n);
      } finally {
        if (!image) fs.closeSync(fd);
      }
    } catch { return null; }
  }
  list(p: string) {
    if (!this.writable && this.lists.has(p)) return this.lists.get(p)!;
    let names: string[] | null;
    try {
      names = fs.readdirSync(this.host(p));
    } catch {
      names = null;
    }
    if (!this.writable) this.lists.set(p, names);
    return names;
  }
  // the host's reason for the last failed write, read right after it
  private writeFailure: [string, string] | null = null;
  write(p: string, data: Uint8Array) {
    try {
      fs.writeFileSync(this.host(p), data);
      this.writeFailure = null;
      return true;
    } catch (e) {
      this.writeFailure = [p, (e as NodeJS.ErrnoException).code ?? "EIO"];
      return false;
    }
  }
  writeError(p: string) {
    return this.writeFailure?.[0] === p ? this.writeFailure[1] : undefined;
  }
  denied(p: string) {
    const host = this.host(p);
    try {
      fs.accessSync(fs.existsSync(host) ? host : path.dirname(host), fs.constants.W_OK);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EACCES" || (e as NodeJS.ErrnoException).code === "EPERM";
    }
  }
  private chmodFailure: [string, string] | null = null;
  chmod(p: string, f: (mode: number) => number) {
    try {
      fs.chmodSync(this.host(p), f(fs.statSync(this.host(p)).mode & 0o7777));
      this.chmodFailure = null;
      return true;
    } catch (e) {
      this.chmodFailure = [p, (e as NodeJS.ErrnoException).code ?? "EIO"];
      return false;
    }
  }
  chmodError(p: string) {
    return this.chmodFailure?.[0] === p ? this.chmodFailure[1] : undefined;
  }
  access(p: string, mode: number) {
    try {
      fs.accessSync(this.host(p), mode);
      return true;
    } catch {
      return false;
    }
  }
  space(p: string) {
    try {
      const s = fs.statfsSync(this.host(p), { bigint: true });
      return { bsize: s.bsize, blocks: s.blocks, bfree: s.bfree, bavail: s.bavail };
    } catch {
      return null;
    }
  }
  watch(p: string, onEvent: (name: string, event: "create" | "modify" | "delete") => void) {
    const host = this.host(p);
    try {
      const exists = (file: string) => {
        try {
          return !!fs.lstatSync(file, { throwIfNoEntry: false });
        } catch {
          return false;
        }
      };
      const watcher = fs.watch(host, { persistent: false }, (type, name) => {
        if (name === null) return;
        const child = exists(path.join(host, name));
        // the directory's own events carry its name
        if (name === path.basename(host) && !child) return exists(host) ? undefined : onEvent("", "delete");
        if (type === "change") return onEvent(name, "modify");
        onEvent(name, child ? "create" : "delete");
      });
      watcher.on("error", () => {});
      return () => watcher.close();
    } catch {
      return null;
    }
  }
  signature(p: string): string | undefined {
    try {
      const s = fs.lstatSync(this.host(p), { bigint: true, throwIfNoEntry: false });
      return s ? `${s.ino}:${s.size}:${s.mtimeNs}` : "";
    } catch {
      return undefined;
    }
  }
  setMtime(p: string, ms: number, noFollow = false, atimeMs?: number) {
    try {
      const host = this.host(p);
      const atime = atimeMs === undefined ? (noFollow ? fs.lstatSync(host) : fs.statSync(host)).atimeMs : atimeMs;
      if (noFollow) fs.lutimesSync(host, atime / 1000, ms / 1000);
      else fs.utimesSync(host, atime / 1000, ms / 1000);
      return true;
    } catch {
      return false;
    }
  }
  mkdir(p: string) {
    try {
      fs.mkdirSync(this.host(p));
      return true;
    } catch {
      return false;
    }
  }
  // like unlink or rmdir: a directory must be empty
  remove(p: string) {
    try {
      if (fs.lstatSync(this.host(p)).isDirectory()) fs.rmdirSync(this.host(p));
      else fs.unlinkSync(this.host(p));
      return true;
    } catch {
      return false;
    }
  }
  rename(a: string, b: string) {
    try {
      fs.renameSync(this.host(a), this.host(b));
      return true;
    } catch {
      return false;
    }
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const defaultJdk = path.join(here, "..", "build", "jdk");

export interface NodeRunOptions {
  classpath: string[];
  mainClass?: string;
  // -m: "module" or "module/class", resolved from the module path
  mainModule?: string;
  jar?: string;
  args?: string[];
  props?: Record<string, string>;
  // a JDK image instead of build/jdk (or, for dist/node.js, the packaged one)
  jdk?: string;
  debug?: boolean;
  stdout?: (b: Uint8Array) => void;
  stderr?: (b: Uint8Array) => void;
  // fixed stdin contents instead of the process stdin
  input?: Uint8Array;
  // native methods in JS as in CheerpJ: Java_pkg_Class_method(lib, ...args)
  natives?: Record<string, (lib: object, ...args: any[]) => unknown>;
  // -ea, -da:pkg..., -esa and the like
  assertions?: string[];
  // the process exits when its resident memory goes past this
  maxRssMb?: number;
  enablePreview?: boolean;
  // --finalization=disabled leaves finalize() uncalled (true by default)
  finalization?: boolean;
  // -XX:OnOutOfMemoryError commands, run through /bin/sh on the first OutOfMemoryError the VM throws
  onOutOfMemoryError?: string[];
  // -XX:+DisplayVMOutputToStderr: the VM's own messages go to stderr, not stdout
  vmOutputToStderr?: boolean;
  // -XX:MaxDirectMemorySize in bytes
  maxDirectMemory?: number;
  // what InetAddress.getLocalHost() reports instead of the host's name
  hostName?: string;
  // what System.getenv() returns instead of the host's environment
  env?: Record<string, string>;
  // load jdk.localedata, the formats and names of locales other than English
  localeData?: boolean;
  // sockets and name lookup; host sockets by default
  net?: NetBackend;
  // loopback sockets whose http: requests go to this fetch, instead of host sockets
  fetch?: typeof fetch;
  // where boot snapshots are kept, or null for none; by default
  // JAVA_WEB_SNAPSHOT_DIR (empty for none), else java-web/snapshots in the user's cache
  snapshotDir?: string | null;
  // save and restore the library VM after its first idle call
  warmSnapshot?: boolean;
  // the options of -agentlib:jdwp=: serve a JDWP debugger from the start (docs/user/debugging.md)
  jdwp?: string;
  // -javaagent options, <jar>[=<options>] each: Java agents whose premain runs before main
  javaAgents?: string[];
}

// what the java-web command adds
interface LauncherOptions extends NodeRunOptions {
  dumpOnQuit?: boolean;
}

function fixedInput(data: Uint8Array) {
  let done = false;
  return async () => {
    if (done) return null;
    done = true;
    return data;
  };
}

const bridges = new WeakMap<object, Bridge>();

// The host file system is the VFS root, with the JDK image mounted at /jdk.
// System.gc() needs a collector: globalThis.gc, which node defines only under
// --expose-gc, is used as the host left it.
// The engine keeps a WeakRef's target alive until the job that made or read it
// ends, so a collection from inside running Java code would miss what Java
// just dropped; a microtask checkpoint of another context ends the job.
let jobEnd: Context | null = null;
function exposeGc() {
  const g = globalThis as { gc?: () => void };
  if (typeof g.gc !== "function") {
    // V8 aborts on a flag change once flags are frozen
    if (/(^|\s)--freeze-flags-after-init\b/.test([...process.execArgv, process.env.NODE_OPTIONS ?? ""].join(" "))) return;
    setFlagsFromString("--expose-gc");
    // absent when --expose-gc-as gave it another name
    const gc = runInNewContext("typeof gc === 'function' ? gc : undefined");
    if (!gc) return;
    g.gc = gc;
  }
  const gc = g.gc!;
  setGc(() => {
    runInContext("0", (jobEnd ??= createContext({}, { microtaskMode: "afterEvaluate" })));
    gc();
  });
}

// Once the reader goes away (a closed pipe), writes fail with an IOException as
// on HotSpot; without a listener, node exits on the stream's error event.
const broken = new Set<NodeJS.WriteStream>();
function hostOut(s: NodeJS.WriteStream) {
  if (!s.listeners("error").includes(onOutError)) s.on("error", onOutError);
  return (b: Uint8Array) => {
    if (closed.has(s)) throw new PendingThrow("java/io/IOException", "Bad file descriptor");
    if (broken.has(s)) throw new PendingThrow("java/io/IOException", "Broken pipe");
    s.write(b);
  };
}
function onOutError(this: NodeJS.WriteStream) {
  broken.add(this);
}
// Java closing descriptor 1 or 2 closes the host's, as in HotSpot, so a reader sees end of file.
// The null device takes the number, so no file opened later gets the stream's writes.
const closed = new Set<NodeJS.WriteStream>();
function closeHostOut(s: NodeJS.WriteStream, fd: number) {
  // a Worker's stdout and stderr are not descriptors 1 and 2, which belong to the whole process
  if (!isMainThread || closed.has(s)) return;
  closed.add(s);
  let done = false;
  const close = () => {
    if (done) return;
    done = true;
    try {
      fs.closeSync(fd);
      // open takes the lowest free number: fill any free one below fd, then let those go
      const below: number[] = [];
      for (let nul = fs.openSync(os.devNull, "w"); nul !== fd; nul = fs.openSync(os.devNull, "w")) {
        below.push(nul);
        if (nul > fd) break;
      }
      for (const nul of below) fs.closeSync(nul);
    } catch { /* already closed */ }
  };
  if (s.destroyed || s.writableEnded) return close();
  // runs once the writes before it are done
  s.write("", close);
  s.once("error", close);
  s.once("close", close);
}

// What HotSpot does on the first OutOfMemoryError: it prints the commands and
// runs each through /bin/sh, with %p the process id, before throwing.
function runOnOutOfMemory(commands: string[], message: string | null, out: ((b: Uint8Array) => void) | undefined, fd: number, java: string[]) {
  // as HotSpot's fprintf: a failed write does not stop the commands
  const say = (line: string) => {
    try {
      if (out) out(new TextEncoder().encode(line + "\n"));
      else fs.writeSync(fd, line + "\n");
    } catch { /* output closed */ }
  };
  say(`#\n# java.lang.OutOfMemoryError: ${message ?? "null"}`);
  for (const raw of commands) {
    say(`# -XX:OnOutOfMemoryError="${raw}"`);
    for (const part of raw.split(";")) {
      const cmd = part.replaceAll("%p", String(process.pid));
      say(`#   Executing /bin/sh -c "${cmd}"...`);
      // java.home is not a host path, so a command that starts java-web's java starts it directly
      const run = cmd.replace(/^\s*(\/jdk\/bin\/java|java)(?=\s|$)/, java.map((w) => `'${w.replaceAll("'", "'\\''")}'`).join(" "));
      spawnSync("/bin/sh", ["-c", run], { stdio: "inherit" });
    }
  }
}

function defaultSnapshotDir(): string | null {
  const env = process.env.JAVA_WEB_SNAPSHOT_DIR;
  if (env !== undefined) return env || null;
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "java-web", "snapshots");
}

const KEEP_SNAPSHOTS = 16, KEEP_WARM_SNAPSHOTS = 2, KEEP_MARKERS = 256, KEEP_PROFILES = 32, KEEP_CODE = 4;

// set by the build of dist/node.js: names its code and image
declare const JAVA_WEB_BUILD: string;

// What a snapshot is valid for: the VM code and the java.home image. The
// packaged image is part of the build's ID; any other image needs the digest
// scripts/build-jdk.sh writes, and gets no snapshots without one.
function buildId(vfs: VFS, packaged: boolean): string | null {
  if (packaged) return typeof JAVA_WEB_BUILD === "string" ? JAVA_WEB_BUILD : null;
  const image = vfs.read("/jdk/lib/image.sha256");
  if (!image) return null;
  // loaded here, as it takes about 15 ms and a packaged start needs no digest
  const { createHash } = process.getBuiltinModule("node:crypto");
  const h = createHash("sha256").update(image);
  if (typeof JAVA_WEB_BUILD === "string") return h.update(JAVA_WEB_BUILD).digest("hex");
  // unbundled, this file runs as src/node.ts, next to the rest of the VM's sources
  const src = path.dirname(fileURLToPath(import.meta.url));
  for (const f of fs.readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).sort()) {
    h.update(f).update(fs.readFileSync(path.join(src, f)));
  }
  return h.digest("hex");
}

// A file name for a key: four FNV-1a lanes, 128 bits. An image holds its full
// key, so a collision only costs a boot.
function fingerprint(key: string): string {
  const lanes = [0x811c9dc5, 0x9747b28c, 0x2545f491, 0xc2b2ae35], primes = [0x01000193, 0x01000197, 0x0100019b, 0x010001a3];
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    for (let k = 0; k < 4; k++) lanes[k] = Math.imul(lanes[k] ^ c, primes[k]);
  }
  return lanes.map((h) => (h >>> 0).toString(16).padStart(8, "0")).join("");
}

// Boot snapshots kept in dir, one file per key. A key's snapshot is taken the
// second time it boots, so one-off setups leave only an empty marker.
function snapshotCache(dir: string, build: string) {
  const name = (key: string) => path.join(dir, fingerprint(key));
  const file = (key: string) => name(key) + ".snap";
  const warmFile = (key: string) => name(key) + ".warm";
  // keeps the most recently used of each kind
  const prune = (ext: string, keep: number) => {
    const old = fs.readdirSync(dir).filter((f) => f.endsWith(ext)).map((f) => path.join(dir, f))
      .map((f) => ({ f, t: fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .sort((a, b) => b.t - a.t).slice(keep);
    for (const { f } of old) fs.rmSync(f, { force: true });
  };
  // renames a complete file into place, then prunes its kind
  const replace = (target: string, data: string | Uint8Array, ext: string, keep: number) => {
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, target);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    prune(ext, keep);
  };
  const profileFile = (key: string) => name(key) + ".hot";
  const profiles = {
    load: (key: string): unknown => {
      try {
        const saved = JSON.parse(fs.readFileSync(profileFile(key), "utf8"));
        return saved.key === key ? saved.methods : null;
      } catch {
        return null;
      }
    },
    save: (key: string, methods: string[]) => replace(profileFile(key), JSON.stringify({ key, methods }), ".hot", KEEP_PROFILES),
  };
  const codeFile = (key: string) => name(key) + ".code";
  // zlib is loaded here, as a run without saved code needs none
  const codes: CodeCache = {
    load: (key) => {
      try {
        const data = fs.readFileSync(codeFile(key));
        const image: unknown = JSON.parse(process.getBuiltinModule("node:zlib").gunzipSync(data).toString());
        const now = new Date();
        fs.utimesSync(codeFile(key), now, now);
        return image;
      } catch {
        return null;
      }
    },
    save: (key, image) => {
      const data = process.getBuiltinModule("node:zlib").gzipSync(JSON.stringify(image), { level: 1 });
      replace(codeFile(key), data, ".code", KEEP_CODE);
    },
  };
  return {
    build,
    profiles,
    codes,
    load: (key: string) => {
      try {
        const image = deserialize(fs.readFileSync(file(key)));
        const now = new Date();
        fs.utimesSync(file(key), now, now);
        return image;
      } catch {
        return null;
      }
    },
    wants: (key: string) => {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(name(key) + ".seen", "", { flag: "wx" });
        prune(".seen", KEEP_MARKERS);
        return false;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EEXIST";
      }
    },
    drop: (key: string) => fs.rmSync(file(key), { force: true }),
    loadWarm: (key: string) => {
      try {
        const image = deserialize(fs.readFileSync(warmFile(key)));
        const now = new Date();
        fs.utimesSync(warmFile(key), now, now);
        return image as WarmSnapshotImage;
      } catch { return null; }
    },
    dropWarm: (key: string) => fs.rmSync(warmFile(key), { force: true }),
    saveWarm: (image: WarmSnapshotImage) => {
      const target = warmFile(image.warmKey), tmp = `${target}.${process.pid}.tmp`;
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(tmp, serialize(image));
        fs.renameSync(tmp, target);
      } finally { fs.rmSync(tmp, { force: true }); }
      prune(".warm", KEEP_WARM_SNAPSHOTS);
    },
    save: (image: SnapshotImage) => {
      const tmp = `${file(image.key)}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, serialize(image));
        fs.renameSync(tmp, file(image.key));
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      prune(".snap", KEEP_SNAPSHOTS);
    },
  };
}

export function nodeVm(o: LauncherOptions): JVM {
  exposeGc();
  const vfs = new VFS();
  vfs.mount("/", new NodeBackend("/", true));
  // built as dist/node.js, it reads the packaged image next to it
  const packaged = !o.jdk && fs.existsSync(path.join(here, "boot.pack"));
  const jdk = path.resolve(o.jdk ?? defaultJdk);
  if (!packaged && !fs.existsSync(path.join(jdk, "lib", "packages.txt"))) {
    throw new Error(`no JDK image at ${jdk}: run \`pnpm jdk\` in a checkout, or keep dist/node.js next to boot.pack and jdk/`);
  }
  vfs.mount("/jdk", packaged ? new ImageBackend(here) : new NodeBackend(jdk));
  const toVfs = (p: string) => path.resolve(p);
  const classpath = o.jar ? [toVfs(o.jar)] : o.classpath.map(toVfs);
  const natives = o.natives ?? {};
  if (hasMaxHeap()) {
    setAllocationCheck(MAX_HEAP, () => {
      const m = process.memoryUsage();
      return m.heapUsed + m.arrayBuffers;
    }, { gc: collector() });
  } else clearAllocationCheck();
  const bridge = new Bridge({
    call: (_, req) => vm.library.request(req),
    release: (_, ids) => vm.library.release(ids),
  });
  const snapDir = o.snapshotDir === undefined ? defaultSnapshotDir() : o.snapshotDir;
  const build = snapDir ? buildId(vfs, packaged) : null;
  const cache = snapDir && build ? snapshotCache(snapDir, build) : null;
  // dist/ has the JDK code its build compiled
  const shipped = packaged && typeof JAVA_WEB_BUILD === "string"
    ? { build: JAVA_WEB_BUILD, load: (): unknown => JSON.parse(fs.readFileSync(path.join(here, "jdk", "javac.code.json"), "utf8")) }
    : undefined;
  const vm: JVM = new JVM({
    shipped,
    ...(cache ? { snapshots: cache, profiles: cache.profiles, codes: cache.codes } : {}),
    ...(o.warmSnapshot && cache ? { warmSnapshot: true, warmSnapshots: {
      load: cache.loadWarm, save: cache.saveWarm, drop: cache.dropWarm,
    } } : {}),
    fs: vfs,
    javaHome: "/jdk",
    localeData: o.localeData,
    classpath,
    props: {
      "java.io.tmpdir": os.tmpdir(), "user.home": os.homedir(), "user.name": os.userInfo().username, ...o.props,
      // only the option sets it, as in HotSpot
      "sun.nio.MaxDirectMemorySize": String(o.maxDirectMemory ?? -1),
    },
    cwd: toVfs(process.cwd()),
    debug: o.debug,
    assertions: o.assertions && parseAssertions(o.assertions),
    enablePreview: o.enablePreview,
    finalization: o.finalization,
    bootClassPath: bootClassPath(o.props?.["jdk.boot.class.path.append"]),
    bootPatch: bootPatches(o.props),
    osVersion: os.release(),
    net: o.net ?? (o.fetch ? undefined : new NodeNet()),
    fetch: o.fetch,
    hostName: o.hostName,
    env: o.env ?? Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
    hostNatives: hostNatives(natives, bridge),
    // System.loadLibrary("name") imports <java.library.path>/name.js
    loadNativeLibrary: async (p) => {
      const mod = await import(pathToFileURL(p).href);
      Object.assign(natives, nativeTable(mod));
    },
    stdout: o.stdout ?? hostOut(process.stdout),
    stderr: o.stderr ?? hostOut(process.stderr),
    closeOutput: (fd) => {
      if (fd === 1 && !o.stdout) closeHostOut(process.stdout, 1);
      else if (fd === 2 && !o.stderr) closeHostOut(process.stderr, 2);
    },
    stdin: o.input ? fixedInput(o.input) : () => new Promise((resolve) => {
      const onData = (d: Buffer) => { cleanup(); resolve(new Uint8Array(d)); };
      const onEnd = () => { cleanup(); resolve(null); };
      const cleanup = () => { process.stdin.off("data", onData); process.stdin.off("end", onEnd); process.stdin.pause(); };
      process.stdin.on("data", onData);
      process.stdin.on("end", onEnd);
      process.stdin.resume();
    }),
    afterBoot: resetAllocationCheck,
    jdwp: o.jdwp,
    javaAgents: o.javaAgents?.map((a) => parseJavaAgent(a, toVfs)),
    onOutOfMemory: o.onOutOfMemoryError && ((message) => runOnOutOfMemory(o.onOutOfMemoryError!, message, o.vmOutputToStderr ? o.stderr : o.stdout, o.vmOutputToStderr ? 2 : 1, javaChild(fileURLToPath(import.meta.url), jdk, packaged))),
  });
  vm.registerNatives(processNatives(fileURLToPath(import.meta.url), jdk, packaged, o.input === undefined));
  bridges.set(vm, bridge);
  // A runaway must not take the machine down; per-site caps catch most.
  const maxRss = (o.maxRssMb ?? 2048) * 2 ** 20;
  const watch = setInterval(() => {
    const rss = process.memoryUsage.rss();
    if (rss <= maxRss) return;
    process.stderr.write(`java-web: ${Math.round(rss / 2 ** 20)} MB resident, over the ${maxRss / 2 ** 20} MB limit; exiting\n`);
    process.exit(137);
  }, 200);
  watch.unref();
  vm.exited.finally(() => clearInterval(watch));
  return vm;
}

// A snapshot that cannot be restored is dropped, and a second VM boots.
function retried<T>(start: () => Promise<T>): Promise<T> {
  return start().catch((e) => {
    if (!(e instanceof SnapshotError)) throw e;
    process.stderr.write(`java-web: ${e.message}\n`);
    return start();
  });
}

export function runNode(o: LauncherOptions): Promise<number> {
  return retried(() => {
    const vm = nodeVm(o);
    // as HotSpot, a QUIT signal prints every thread's stack and the program goes on
    if (o.dumpOnQuit) {
      const dump = () => vm.dumpAllStacks();
      process.on("SIGQUIT", dump);
      void vm.exited.finally(() => process.off("SIGQUIT", dump));
      // JW_DUMP_STACKS=<seconds> does the same every so many seconds
      const every = Number(process.env.JW_DUMP_STACKS);
      if (every > 0) {
        const timer = setInterval(dump, every * 1000);
        timer.unref();
        void vm.exited.finally(() => clearInterval(timer));
      }
    }
    if (o.mainModule) return vm.run(LM_MODULE, o.mainModule, o.args ?? []);
    return o.jar ? vm.run(LM_JAR, path.resolve(o.jar), o.args ?? []) : vm.run(LM_CLASS, o.mainClass!, o.args ?? []);
  });
}

// A VM in library mode. libraryOf(vm) is its `lib`, as cheerpjRunLibrary
// returns it in the browser; vm.halt stops it.
export function startLibrary(o: NodeRunOptions): Promise<JVM> {
  return retried(async () => {
    const vm = nodeVm(o);
    await vm.startLibrary();
    return vm;
  });
}

export function libraryOf(vm: object): any {
  return bridges.get(vm)!.root(0);
}

// Module options become the jdk.module.* properties ModuleBootstrap reads,
// numbered from 0 for the repeatable ones, as HotSpot's launcher does.
const MODULE_PROPS: Record<string, [string, boolean]> = {
  "--add-exports": ["jdk.module.addexports", true], "--add-opens": ["jdk.module.addopens", true],
  "--add-reads": ["jdk.module.addreads", true], "--add-modules": ["jdk.module.addmods", true],
  "--patch-module": ["jdk.module.patch", true], "--enable-native-access": ["jdk.module.enable.native.access", true],
  "--limit-modules": ["jdk.module.limitmods", false], "--upgrade-module-path": ["jdk.module.upgrade.path", false],
  "--module-path": ["jdk.module.path", false], "-p": ["jdk.module.path", false],
};

export function moduleFlag(o: NodeRunOptions, arg: string, next: string | undefined): boolean {
  const eq = arg.indexOf("=");
  const name = eq < 0 ? arg : arg.slice(0, eq);
  const spec = MODULE_PROPS[name];
  if (!spec) return false;
  const value = eq < 0 ? next ?? "" : arg.slice(eq + 1);
  const props = (o.props ??= {});
  if (!spec[1]) props[spec[0]] = value;
  else {
    let n = 0;
    while (`${spec[0]}.${n}` in props) n++;
    props[`${spec[0]}.${n}`] = value;
  }
  return true;
}

// java -version: the launcher's three lines, built from the VM's properties
async function printVersion(o: NodeRunOptions) {
  const vm = await startLibrary(o);
  const System = await libraryOf(vm).java.lang.System;
  const [version, date, runtimeName, vendor, runtime, vmName, vmVersion, vmInfo] = await Promise.all(
    ["java.version", "java.version.date", "java.runtime.name", "java.vendor.version", "java.runtime.version", "java.vm.name", "java.vm.version", "java.vm.info"]
      .map((k) => System.getProperty(k)));
  const extra = vendor ? `${vendor} ` : "";
  process.stderr.write(`openjdk version "${version}" ${date}${/-LTS$/.test(runtime) ? " LTS" : ""}\n` +
    `${runtimeName} ${extra}(build ${runtime})\n${vmName} ${extra}(build ${vmVersion}, ${vmInfo})\n`);
  vm.halt(0);
}

// the java-web command, which dist/cli.js runs
export function main(argv: string[]) {
  const o: LauncherOptions = { classpath: ["."], props: {}, dumpOnQuit: true };
  let i = 0;
  let version = false;
  const javaChild = argv[0] === "--java-child";
  if (javaChild) {
    i++;
    const sent = process.env[ENV_CHANNEL];
    if (sent !== undefined) {
      o.env = JSON.parse(sent);
      delete process.env[ENV_CHANNEL];
    }
  }
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-cp" || a === "-classpath" || a === "--class-path") o.classpath = argv[++i].split(":");
    else if (a.startsWith("-D")) {
      const eq = a.indexOf("=");
      o.props![a.slice(2, eq < 0 ? undefined : eq)] = eq < 0 ? "" : a.slice(eq + 1);
    } else if (a === "--debug") o.debug = true;
    // HotSpot options with no meaning here; module flags take a value
    else if (moduleFlag(o, a, argv[i + 1])) i += a.includes("=") ? 0 : 1;
    else if (isAssertionFlag(a)) (o.assertions ??= []).push(a);
    else if (a.startsWith("-agentlib:jdwp=") || a === "-agentlib:jdwp" || a.startsWith("-Xrunjdwp:")) {
      const spec = a.startsWith("-Xrunjdwp:") ? a.slice(10) : a.slice(15);
      try {
        parseJdwp(spec);
      } catch (e) {
        if (!(e instanceof JdwpOptionError)) throw e;
        console.error(e.message);
        process.exit(e.exit);
      }
      o.jdwp = spec;
    }
    else if (a.startsWith("-javaagent:")) (o.javaAgents ??= []).push(a.slice(11));
    else if (a === "--enable-preview") o.enablePreview = true;
    else if (a === "--finalization=enabled" || a === "--finalization=disabled") o.finalization = a === "--finalization=enabled";
    else if (a === "--locale-data") o.localeData = true;
    else if (a === "-version") version = true;
    else if (a.startsWith("-Xmx")) {
      // x64 HotSpot refuses to start below 2 MB and rounds up to 2 MB steps
      const n = /^-Xmx\d+[kmg]?$/i.test(a) ? heapSize(a.slice(4)) : 0;
      if (n < 2 ** 21) {
        console.error(n === 0 ? `Invalid maximum heap size: ${a}\nError: Could not create the Java Virtual Machine.\nError: A fatal exception has occurred. Program will exit.`
          : "Error occurred during initialization of VM\nToo small maximum heap");
        process.exit(1);
      }
      setMaxHeap(Math.ceil(n / 2 ** 21) * 2 ** 21);
    }
    else if (a === "-XX:+DisplayVMOutputToStderr") o.vmOutputToStderr = true;
    else if (a === "-XX:-DisplayVMOutputToStderr") o.vmOutputToStderr = false;
    else if (a.startsWith("-XX:OnOutOfMemoryError=")) (o.onOutOfMemoryError ??= []).push(a.slice(23));
    else if (a.startsWith("-XX:MaxDirectMemorySize=")) {
      const n = heapSize(a.slice(24));
      if (!(n >= 0) || !Number.isInteger(n)) {
        console.error(`Improperly specified VM option '${a.slice(4)}'\nError: Could not create the Java Virtual Machine.\nError: A fatal exception has occurred. Program will exit.`);
        process.exit(1);
      }
      o.maxDirectMemory = n;
    }
    else if (a === "--jdk") o.jdk = argv[++i];
    else if (a === "-jar") { o.jar = argv[++i]; i++; break; }
    else if (a === "-m" || a === "--module" || a.startsWith("--module=")) {
      o.mainModule = a.startsWith("--module=") ? a.slice(9) : argv[++i] ?? "";
      if (!o.mainModule) {
        console.error(`Error: ${a.startsWith("--module=") ? "--module=" : a} requires module name`);
        process.exit(1);
      }
      o.props!["jdk.module.main"] = o.mainModule.split("/")[0];
      i++;
      break;
    }
    else if (a.startsWith("-Xbootclasspath/a:")) {
      const prev = o.props!["jdk.boot.class.path.append"];
      o.props!["jdk.boot.class.path.append"] = prev ? `${prev}:${a.slice(18)}` : a.slice(18);
    }
    else if (/^(-X|--add-|-verbose|-server|-client)/.test(a)) continue;
    else if (javaChild && a.startsWith("-")) {
      console.error(`Unrecognized option: ${a}\nError: Could not create the Java Virtual Machine.\nError: A fatal exception has occurred. Program will exit.`);
      process.exit(1);
    }
    else if (a === "--max-rss") o.maxRssMb = Number(argv[++i]);
    else { o.mainClass = a; i++; break; }
  }
  o.args = argv.slice(i);
  if (version) {
    printVersion(o).then(() => process.exit(0), (e) => {
      console.error(`java-web: ${(e as Error).message}`);
      process.exit(1);
    });
    return;
  }
  if (!o.mainClass && !o.jar && !o.mainModule) {
    console.error("usage: java-web [-cp path] [-Dkey=value] Main [args] | -jar app.jar [args]");
    process.exit(2);
  }
  // Collecting first: node's exit teardown can deadlock while it frees very
  // large array buffers (seen on x64 CI runners with a few hundred MB left).
  Promise.resolve().then(() => runNode(o)).then(async (code) => {
    collector()?.();
    // output a pipe has not taken yet goes out before the process does
    const flushed = [process.stdout, process.stderr].map((s) => new Promise<void>((done) => { s.write("", () => done()); }));
    await Promise.race([Promise.all(flushed), new Promise((done) => setTimeout(done, 10000).unref())]);
    process.exit(code);
  }, (e) => {
    console.error(`java-web: ${(e as Error).message}`);
    process.exit(1);
  });
}

// run as a script, also through the symlink npm puts in node_modules/.bin
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
