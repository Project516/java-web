// The virtual machine: class loading, linking, initialization, constant
// pool resolution, strings, monitors and the thread scheduler.

import type { Assertions } from "./assertions.ts";
import { cpA, cpB, cpTag, cpValue, BadMagic, ClassFormatError, MAX_MAJOR, Tag, UnsupportedVersion, className, parseClass, utf8 } from "./classfile.ts";
import type { ClassFile } from "./classfile.ts";
import { runThread } from "./interp.ts";
import { NativeMemory } from "./memory.ts";
import type { VFS } from "./fs.ts";
import { JImage } from "./jimage.ts";
import {
  ACC_ABSTRACT, ACC_FINAL, ACC_NATIVE, ACC_PRIVATE, ACC_PROTECTED, ACC_PUBLIC,
  ACC_SUPER, ACC_VARARGS, ERRONEOUS, INITIALIZED, INITIALIZING, JArray, JClass, JField,
  JMethod, JObject, LINKED, Monitor, dataOf, defaultValue, dropsWithLoader, hashOf, monitorFor, monitorOf, newArrayData, noteYield,
  fieldKey, removeReclaim, sched, setData, setHash,
} from "./runtime.ts";
import type { CallSite, FieldKey, NativeFn } from "./runtime.ts";
import {
  Frame, JThread, JavaThrow, PendingThrow, RUNNABLE, Signal, STATUS_BLOCKED, STATUS_RUNNABLE, STATUS_TERMINATED,
  TERMINATED, WAITING,
} from "./thread.ts";
import type { NativeGen, Request } from "./thread.ts";
import { intrinsics, natives as builtinNatives } from "./natives/index.ts";
import { canUnmount, dropOwned, unmountBlocked } from "./natives/continuation.ts";
import { registerFinalizer } from "./natives/ref.ts";
import { concatJoin, isConcatJoin } from "./natives/strings.ts";
import { invokePolymorphic, linkCallSite, resolveConstant } from "./indy.ts";
import { latin1Text, utf16Text } from "./text.ts";
import { hostNative, jniNames } from "./hostnatives.ts";
import { Library } from "./library.ts";
import { APP_PROPERTIES, dumpVM, restoreVM, snapshotKey, SNAPSHOT_FORMAT } from "./snapshot.ts";
import type { SnapshotImage, WarmSnapshotImage } from "./snapshot.ts";
import { PROFILED_HOT } from "./jit.ts";
import type { SavedJit } from "./jit.ts";
import { Profile } from "./profile.ts";
import { CodeStore } from "./savedcode.ts";
import type { CodeCache, ShippedCode } from "./savedcode.ts";
import type { ProfileStore } from "./profile.ts";
import type { Debugger } from "./debug.ts";
import { startJdwp } from "./jdwp.ts";
import { startJavaAgents, transformClass } from "./agents.ts";
import type { Instrumentation, JavaAgent } from "./agents.ts";
import type { LibraryRequest } from "./library.ts";
import type { HostNative } from "./hostnatives.ts";
import { PROXY_HOST, PROXY_PORT } from "./http-proxy.ts";
import { LoopbackNet, addrKey, ipv4Literal } from "./sockets.ts";
import type { NetBackend } from "./sockets.ts";

// What the VM keeps per Java class loader: classes it is the initiating
// loader of, and package -> named Module for modules defined to it.
interface LoaderData {
  classes: Map<string, JClass>;
  modules: Map<string, JObject>;
}

interface JvmOptions {
  fs: VFS;
  // VFS path of java.home (the output of scripts/build-jdk.sh)
  javaHome: string;
  classpath?: string[];
  localeData?: boolean;
  props?: Record<string, string>;
  stdout: (b: Uint8Array) => void;
  stderr: (b: Uint8Array) => void;
  // resolves to null at end of input
  stdin?: () => Promise<Uint8Array | null>;
  cwd?: string;
  // natives the embedder implements, looked up by JNI name (short or long)
  hostNatives?: (names: [string, string]) => HostNative | null;
  // imports the JS module at a VFS path for System.loadLibrary; rejects on failure
  loadNativeLibrary?: (path: string) => Promise<void>;
  // told when Java closes a file it wrote
  fileClosed?: (path: string) => void;
  // told when Java closes descriptor 1 or 2, its standard output or error
  closeOutput?: (fd: number) => void;
  // runs before the first OutOfMemoryError the VM throws is created
  onOutOfMemory?: (message: string | null) => void;
  debug?: boolean;
  assertions?: Assertions;
  // run class files that use this release's preview features
  enablePreview?: boolean;
  // false: finalize() is never called and there is no Finalizer thread
  finalization?: boolean;
  // class bytes from --patch-module for a boot loader module, which win over the image's
  bootPatch?: (module: string, name: string) => Uint8Array | null;
  // class bytes on the -Xbootclasspath/a path, and the path entry that holds them
  bootClassPath?: (name: string) => { bytes: Uint8Array; location: string } | null;
  // os.version; the kernel release where there is one
  osVersion?: string;
  // sockets and name lookup; defaults to loopback sockets inside the VM
  net?: NetBackend;
  // what InetAddress.getLocalHost() reports
  hostName?: string;
  // what System.getenv() returns
  env?: Record<string, string>;
  // lets the default loopback sockets reach http: and https: URLs through a virtual proxy; also sets the proxy system properties and the TLS pass-through provider
  fetch?: typeof fetch;
  // boot snapshots: build names the VM code and java.home image; load returns
  // a saved image for a key or null, and after a boot, save keeps the one taken
  // if wants says to take one
  snapshots?: {
    build: string;
    load: (key: string) => SnapshotImage | null | Promise<SnapshotImage | null>;
    wants: (key: string) => boolean;
    save: (image: SnapshotImage) => void;
    // forgets a snapshot that could not be restored
    drop: (key: string) => void;
  };
  warmSnapshots?: {
    load: (key: string) => WarmSnapshotImage | null | Promise<WarmSnapshotImage | null>;
    save: (image: WarmSnapshotImage) => void;
    drop: (key: string) => void;
  };
  warmSnapshot?: boolean;
  // hot method profiles of earlier runs of the same program (src/profile.ts)
  profiles?: ProfileStore;
  // the JIT's code for JDK methods, of earlier runs of the same program (src/savedcode.ts)
  codes?: CodeCache;
  // the JIT's code for JDK methods that the build ships
  shipped?: ShippedCode;
  afterBoot?: () => void;
  // the options of -agentlib:jdwp=, to serve a debugger from the main thread on
  jdwp?: string;
  // -javaagent agents, whose premain runs before main
  javaAgents?: JavaAgent[];
}

// what a resumed thread body yields first, before the run under it returns
const RESUMED = Object.freeze({ kind: "resume" }) as unknown as Request;

// LauncherHelper launch modes
export const LM_CLASS = 1, LM_JAR = 2, LM_MODULE = 3;

const intrinsicClasses = new Set(Object.keys(intrinsics).map((k) => k.slice(0, k.indexOf("."))));

// Rejects run and startLibrary when a snapshot could not be restored. The
// snapshot is dropped, so a new VM with the same options boots.
export class SnapshotError extends Error {}

// properties under which the VM reads application files that a snapshot key does not cover
const BOOT_READS_APP = /^(java\.system\.class\.loader|jdk\.boot\.class\.path\.append|jdk\.module\.(path|upgrade\.path|patch\.\d+))$/;
// with these the JDK's classes may not be the image's
const CHANGES_JDK = /^(jdk\.boot\.class\.path\.append|jdk\.module\.(upgrade\.path|patch\.\d+))$/;

const YIELD = (() => {
  if (typeof setImmediate === "function") return (fn: () => void) => setImmediate(fn);
  const ch = new MessageChannel();
  const queue: (() => void)[] = [];
  ch.port1.onmessage = () => queue.shift()?.();
  return (fn: () => void) => {
    queue.push(fn);
    ch.port2.postMessage(0);
  };
})();

// Classes loaded since boot before a library VM saves a warm snapshot; one
// javac compile loads over a thousand.
const WARM_MIN_CLASSES = 200;

const WOKEN_RUN = 16;

// instructions a thread runs per turn, at most and at least
const SLICE = 20000;
const MIN_SLICE = 200;
// a turn this long (ms) is a spin or a long computation
const LONG_TURN = 0.05;

export class JVM {
  readonly opts: JvmOptions;
  readonly fs: VFS;
  readonly mem = new NativeMemory();
  readonly boot = new Map<string, JClass>();
  readonly image: JImage | null;
  // package -> module, for boot classes
  readonly bootPackages = new Map<string, string>();
  // packages of modules defined at run time for the boot loader, such as a Proxy's dynamic module
  readonly bootModulePackages = new Map<string, JObject>();
  // packages of classes loaded from -Xbootclasspath/a, with the path entry they came from
  readonly bootAppendPackages = new Map<string, string>();
  // Module objects defined to the boot loader, by name
  readonly bootModules = new Map<string, JObject>();
  bootUnnamedModule: JObject | null = null;
  private natives = new Map<string, NativeFn>();
  private interned = new Map<string, JObject>();
  readonly prims = new Map<string, JClass>();
  // owner -> field name -> slot; two lookups of literal strings beat building a key
  private keys = new Map<string, Map<string, FieldKey>>();
  readonly threads = new Set<JThread>();
  private runQueue: JThread[] = [];
  // threads another thread woke in its turn: they run before the rotation, so a hand-off does not wait behind spinners
  private woken: JThread[] = [];
  private wokenStreak = 0;
  private shortTurns = 0;
  private queued = new Set<JThread>();
  private scheduled = false;
  private hashSeed = 0x2545f491;
  private hiddenCount = 0;
  // for java.management: classes defined, threads started and the most alive at once
  classCount = 0;
  // every class in creation order, until the snapshot after boot is taken
  created: JClass[] | null;
  // Generated JS of compiled methods: kept until the warm snapshot is saved,
  // then (after a warm restore) compiled on each method's first call.
  keepJit: boolean;
  jitCode = new Map<JMethod, SavedJit>();
  profile: Profile | null = null;
  codes: CodeStore | null = null;
  threadsStarted = 0;
  peakThreads = 0;
  exitCode: number | null = null;
  private exitResolve!: (code: number) => void;
  readonly exited: Promise<number>;
  readonly startTime = Date.now();
  // what run() started, for the command line ProcessHandle reports
  launch: { mode: number; what: string; args: string[] } | null = null;
  // System properties from the embedder, merged into vmProperties
  readonly props: Map<string, string>;
  // per-VM state natives keep (open files, etc.)
  readonly state = new Map<string, any>();
  // registered with runtime.ts while the VM runs
  reclaim: (() => boolean) | null = null;
  readonly net: NetBackend;
  // the JDWP agent's hold on the VM, when one is loaded
  debugger: Debugger | null = null;
  // Java agents and their class file transformers, once one is loaded
  instrumentation: Instrumentation | null = null;
  // pending sleeps and timed waits, cancelled on halt
  readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(opts: JvmOptions) {
    this.created = opts.snapshots ? [] : null;
    this.keepJit = !!(opts.warmSnapshot && opts.warmSnapshots && opts.snapshots);
    this.opts = opts;
    this.fs = opts.fs;
    const extra = ipv4Literal(opts.hostName);
    this.net = opts.net ?? new LoopbackNet(extra, opts.fetch);
    this.props = new Map(Object.entries(opts.props ?? {}));
    if (this.net instanceof LoopbackNet && this.net.fetch) {
      const tunnel = !this.props.has("https.proxyHost");
      // each scheme keeps a proxy the page set for it
      for (const k of ["http", "https"]) {
        if (this.props.has(`${k}.proxyHost`)) continue;
        this.props.set(`${k}.proxyHost`, PROXY_HOST);
        this.props.set(`${k}.proxyPort`, String(PROXY_PORT));
      }
      // makes the javaweb.tls provider the first one, so https: skips TLS inside the proxy's tunnel
      if (tunnel && !this.props.has("java.security.properties")) this.props.set("java.security.properties", `${opts.javaHome}/conf/security/java-web-proxy.security`);
      // DefaultProxySelector's own default list, plus the VM's address
      if (extra && !this.props.has("http.nonProxyHosts")) this.props.set("http.nonProxyHosts", `localhost|127.*|[::1]|0.0.0.0|[::0]|${addrKey(extra)}`);
    }
    this.exited = new Promise((r) => (this.exitResolve = r));
    if (opts.shipped && opts.finalization !== false && !this.changesJdk()) this.codes = new CodeStore(this, opts.shipped);
    for (const [k, fn] of Object.entries(builtinNatives)) this.natives.set(k, fn);
    const imagePath = `${opts.javaHome}/lib/modules`;
    this.image = this.fs.stat(imagePath) ? new JImage(this.fs, imagePath) : null;
    const index = this.fs.read(`${opts.javaHome}/lib/packages.txt`);
    if (!index) throw new Error(`no JDK at ${opts.javaHome}; run pnpm jdk`);
    // Locale data is left out as --limit-modules would leave it, unless asked
    // for, or named by --add-modules (by name or as ALL-SYSTEM). A limit given
    // by the caller keeps it only if it names it, since no module requires it.
    // With a module path it stays in: a limit would hide the modules the main
    // module requires.
    const addmods = [...this.props].filter(([k]) => k.startsWith("jdk.module.addmods.")).flatMap(([, v]) => v.split(","));
    const limit = this.props.get("jdk.module.limitmods");
    const noLocales = this.image !== null && (limit !== undefined ? !limit.split(",").includes("jdk.localedata")
      : !opts.localeData && !this.props.has("jdk.module.path") && !addmods.some((m) => m === "ALL-SYSTEM" || m === "jdk.localedata"));
    const present = new Map<string, boolean>();
    for (const line of new TextDecoder().decode(index).split("\n")) {
      const sp = line.indexOf(" ");
      if (sp <= 0) continue;
      const mod = line.slice(0, sp);
      let has = present.get(mod);
      if (has === undefined) present.set(mod, (has = this.image !== null || this.fs.stat(`${opts.javaHome}/modules/${mod}`) !== null));
      if (has && !(noLocales && mod === "jdk.localedata")) this.bootPackages.set(line.slice(sp + 1), mod);
    }
    if (noLocales && limit === undefined) {
      const release = this.fs.read(`${opts.javaHome}/release`);
      const modules = release && /(?:^|\n)MODULES="([^"]+)"/.exec(new TextDecoder().decode(release));
      if (!modules) throw new Error("JDK release has no module list");
      this.props.set("jdk.module.limitmods", modules[1].split(" ").filter((m) => m !== "jdk.localedata").join(","));
    }
  }

  debug(...msg: any[]) {
    if (this.opts.debug) console.error(`[jvm +${Date.now() - this.startTime}ms]`, ...msg);
  }

  registerNatives(table: Record<string, NativeFn>) {
    for (const [k, fn] of Object.entries(table)) this.natives.set(k, fn);
  }

  // ---- classes -------------------------------------------------------------

  loaderClasses(loader: JObject | null): Map<string, JClass> {
    return loader === null ? this.boot : this.loaderData(loader).classes;
  }

  loaderData(loader: JObject): LoaderData {
    let d = dataOf(loader);
    if (d === undefined) setData(loader, (d = { classes: new Map(), modules: new Map() }));
    return d;
  }

  // A hidden class defined STRONG lives as long as its loader; the others, as long as they are reachable.
  private strongHidden = new WeakMap<JObject, JClass[]>();
  private bootStrongHidden: JClass[] = [];
  keepWithLoader(loader: JObject | null, c: JClass) {
    c.unloadable = dropsWithLoader(loader);
    if (loader === null) {
      this.bootStrongHidden.push(c);
      return;
    }
    const list = this.strongHidden.get(loader);
    if (list) list.push(c);
    else this.strongHidden.set(loader, [c]);
  }

  findLoaded(loader: JObject | null, name: string): JClass | undefined {
    return this.loaderClasses(loader).get(name);
  }

  // Loads a class with the boot loader. Returns null when it does not exist.
  loadBoot(name: string): JClass | null {
    const c = this.boot.get(name);
    if (c) return c;
    if (name[0] === "[") {
      const comp = this.componentFromDesc(name.slice(1), null);
      return comp ? this.arrayOf(comp) : null;
    }
    const i = name.lastIndexOf("/");
    const module = this.bootPackages.get(i < 0 ? "" : name.slice(0, i));
    // once the boot layer is defined, a module left out of it (--limit-modules) has no classes
    if (module && this.bootModules.has("java.base") && !this.bootModules.has(module)) return null;
    let bytes: Uint8Array | null | undefined;
    if (module) {
      bytes = this.opts.bootPatch?.(module, name) ?? (this.image ? this.image.read(module, `${name}.class`) : this.fs.read(`${this.opts.javaHome}/modules/${module}/${name}.class`));
    }
    else {
      const found = this.opts.bootClassPath?.(name);
      if (found) {
        bytes = found.bytes;
        this.bootAppendPackages.set(i < 0 ? "" : name.slice(0, i), found.location);
      }
    }
    if (!bytes) return null;
    const cf = parseClass(bytes);
    const superclass = cf.superName ? this.loadBootOrFail(cf.superName) : null;
    const interfaces = cf.interfaces.map((n) => this.loadBootOrFail(n));
    return this.defineLinked(cf, null, superclass, interfaces);
  }

  loadBootOrFail(name: string): JClass {
    const c = this.loadBoot(name);
    if (!c) throw new PendingThrow("java/lang/NoClassDefFoundError", name);
    return c;
  }

  private componentFromDesc(desc: string, loader: JObject | null): JClass | null | undefined {
    if (desc[0] === "[") {
      const inner = this.componentFromDesc(desc.slice(1), loader);
      return inner ? this.arrayOf(inner) : inner;
    }
    if (desc[0] === "L") {
      const n = desc.slice(1, -1);
      return loader === null ? this.loadBoot(n) : this.findLoaded(loader, n);
    }
    return this.primClass(desc);
  }

  primClass(desc: string): JClass {
    let c = this.prims.get(desc);
    if (!c) {
      c = new JClass(desc, null, null, ACC_PUBLIC | ACC_FINAL | ACC_ABSTRACT);
      c.prim = desc;
      c.state = INITIALIZED;
      this.prims.set(desc, c);
      this.created?.push(c);
    }
    return c;
  }

  primArrayClass(elem: string): JClass {
    return this.arrayOf(this.primClass(elem));
  }

  arrayOf(c: JClass): JClass {
    if (c.arrayClass) return c.arrayClass;
    const name = "[" + c.desc;
    const a = new JClass(name, c.loader, null, (c.access & (ACC_PUBLIC | ACC_PRIVATE | ACC_PROTECTED)) | ACC_FINAL | ACC_ABSTRACT);
    a.component = c;
    a.setSuperclass(this.loadBoot("java/lang/Object"));
    a.interfaces = [this.loadBoot("java/lang/Cloneable")!, this.loadBoot("java/io/Serializable")!];
    a.state = INITIALIZED;
    a.unloadable = c.unloadable;
    c.arrayClass = a;
    this.loaderClasses(c.loader).set(name, a);
    this.created?.push(a);
    return a;
  }

  // Creates a runtime class from a parsed class file whose supertypes are loaded.
  defineLinked(cf: ClassFile, loader: JObject | null, superclass: JClass | null, interfaces: JClass[], hidden = false): JClass {
    const map = this.loaderClasses(loader);
    if (!hidden && map.has(cf.name)) {
      throw new PendingThrow("java/lang/LinkageError", `duplicate class definition: ${cf.name}`);
    }
    const name = hidden ? `${cf.name}/0x${(++this.hiddenCount).toString(16).padStart(16, "0")}` : cf.name;
    const c = new JClass(name, loader, cf, cf.access);
    this.classCount++;
    c.hidden = hidden;
    if (hidden) c.unloadable = true;
    c.setSuperclass(superclass);
    c.interfaces = interfaces;
    let slot = superclass ? superclass.instanceSlots : 0;
    for (const [i, fm] of cf.fields.entries()) {
      const f = new JField(c, fm);
      f.index = i;
      if (f.isStatic) {
        f.slot = c.statics.length;
        c.statics.push(defaultValue(f.desc));
      } else {
        f.slot = slot++;
        f.key = fieldKey(f.slot);
      }
      c.fields.push(f);
    }
    c.instanceSlots = slot;
    const withIntrinsics = loader === null && intrinsicClasses.has(cf.name);
    const poly = cf.name === "java/lang/invoke/MethodHandle" || cf.name === "java/lang/invoke/VarHandle";
    for (const [i, mm] of cf.methods.entries()) {
      const intrinsic = withIntrinsics ? intrinsics[`${cf.name}.${mm.name}${mm.desc}`] : undefined;
      const m = new JMethod(c, intrinsic ? { ...mm, code: null, access: mm.access | ACC_NATIVE } : mm);
      if (intrinsic) {
        m.native = intrinsic;
        m.intrinsic = true;
        m.original = new JMethod(c, mm);
      }
      m.index = i;
      if (poly && (m.access & (ACC_NATIVE | ACC_VARARGS)) === (ACC_NATIVE | ACC_VARARGS)) m.polymorphic = true;
      c.methods.push(m);
      c.methodMap.set(m.key, m);
    }
    const profiled = this.profile?.methodsOf(c.name);
    if (profiled) for (const m of c.methods) if (profiled.has(m.key)) m.hot = PROFILED_HOT;
    this.codes?.defined(c);
    const fin = c.methodMap.get("finalize()V");
    // as HotSpot: only a body of one return (0xb1) is empty; a native finalize() counts
    const emptyFin = fin?.code?.code.length === 1 && fin.code.code[0] === 0xb1;
    c.finalizable = superclass?.finalizable === true || (fin !== undefined && !fin.isStatic && !emptyFin);
    // Runtime members own the metadata now; discard the parsed member records.
    cf.fields = [];
    cf.methods = [];
    c.state = LINKED;
    if (!hidden) map.set(cf.name, c);
    this.created?.push(c);
    this.debugger?.events.classPrepare(sched.thread as JThread | null, c);
    return c;
  }

  // Loads a class through a Java class loader (or the boot loader).
  // With keepCnfe, a ClassNotFoundException from the loader propagates as is.
  *loadClassGen(t: JThread, loader: JObject | null, name: string, keepCnfe = false): NativeGen {
    const found = this.findLoaded(loader, name);
    if (found) return found;
    if (name[0] === "[") {
      let i = 0;
      while (name[i] === "[") i++;
      let c: JClass;
      if (name[i] === "L") c = yield* this.loadClassGen(t, loader, name.slice(i + 1, -1), keepCnfe);
      else c = this.primClass(name[i]);
      for (; i > 0; i--) c = this.arrayOf(c);
      this.loaderClasses(loader).set(name, c);
      return c;
    }
    if (loader === null) return this.loadBootOrFail(name);
    let mirror: JObject | null;
    try {
      mirror = yield t.callVirtual(loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", this.str(name.replace(/\//g, ".")));
    } catch (e) {
      if (!keepCnfe && e instanceof JavaThrow && this.isInstance(e.obj, "java/lang/ClassNotFoundException")) {
        throw new PendingThrow("java/lang/NoClassDefFoundError", name);
      }
      throw e;
    }
    if (!mirror) throw new PendingThrow("java/lang/NoClassDefFoundError", name);
    const c = dataOf(mirror) as JClass;
    this.loaderClasses(loader).set(name, c);
    return c;
  }

  // Defines a class for a Java class loader (ClassLoader.defineClass1 and friends).
  *defineClassGen(t: JThread, loader: JObject | null, bytes: Uint8Array, expected: string | null, pd: JObject | null, hidden = false): NativeGen {
    if (!hidden && this.instrumentation !== null && this.instrumentation.active.length > 0) {
      bytes = yield* transformClass(this, t, loader, bytes, expected, pd);
    }
    let cf: ClassFile;
    try {
      cf = parseClass(bytes, this.opts.enablePreview);
    } catch (e) {
      throw classFileError(e, expected ?? "class");
    }
    // the name a hidden class is defined with wins over the one in its bytes
    if (hidden && expected && expected !== cf.name) cf = { ...cf, name: expected, renamedFrom: cf.name };
    if (expected && expected !== cf.name) {
      throw new PendingThrow("java/lang/NoClassDefFoundError", `${expected} (wrong name: ${cf.name})`);
    }
    const superclass: JClass | null = cf.superName ? yield* this.loadClassGen(t, loader, cf.superName) : null;
    const interfaces: JClass[] = [];
    for (const n of cf.interfaces) interfaces.push(yield* this.loadClassGen(t, loader, n));
    const c = this.defineLinked(cf, loader, superclass, interfaces, hidden);
    if (this.created) c.bytes = bytes;
    if (pd) this.setField(this.mirror(c), "java/lang/Class", "protectionDomain", pd);
    return c;
  }

  // Class reference from a constant pool. Undefined while a Java class
  // loader is still working; the caller re-executes its instruction.
  classRef(t: JThread, cls: JClass, idx: number): JClass | undefined {
    const name = className(cls.cf!.cp, idx);
    // hidden classes are not registered, so their self references resolve here
    const c = name === cls.cf!.name || name === cls.cf!.renamedFrom ? cls.viewOf ?? cls : this.resolveClass(t, cls.loader, name);
    if (c) cls.rcp[idx] = c;
    return c;
  }

  resolveClass(t: JThread, loader: JObject | null, name: string): JClass | undefined {
    const found = this.findLoaded(loader, name);
    if (found) return found;
    if (loader === null) return this.loadBootOrFail(name);
    if (name[0] === "[") {
      let i = 0;
      while (name[i] === "[") i++;
      if (name[i] !== "L") {
        let c = this.primClass(name[i]);
        for (; i > 0; i--) c = this.arrayOf(c);
        return c;
      }
    }
    t.pushNative(this.loadClassGen(t, loader, name), null, "V", true);
    return undefined;
  }

  cpClassName(cls: JClass, idx: number): string {
    return className(cls.cf!.cp, idx);
  }

  fieldRef(t: JThread, cls: JClass, idx: number): JField | undefined {
    const cp = cls.cf!.cp;
    const ownerIndex = cpA(cp, idx), natIndex = cpB(cp, idx);
    const owner = cls.rcp[ownerIndex] ?? this.classRef(t, cls, ownerIndex);
    if (!owner) return undefined;
    const name = utf8(cp, cpA(cp, natIndex));
    const f = owner.findField(name, utf8(cp, cpB(cp, natIndex)));
    if (!f) throw new PendingThrow("java/lang/NoSuchFieldError", name);
    cls.rcp[idx] = f;
    return f;
  }

  methodRef(t: JThread, cls: JClass, idx: number): JMethod | undefined {
    const cp = cls.cf!.cp;
    const ownerIndex = cpA(cp, idx), natIndex = cpB(cp, idx);
    const owner = cls.rcp[ownerIndex] ?? this.classRef(t, cls, ownerIndex);
    if (!owner) return undefined;
    const name = utf8(cp, cpA(cp, natIndex)), desc = utf8(cp, cpB(cp, natIndex));
    const m = this.resolveMethod(owner, name, desc);
    cls.rcp[idx] = m;
    return m;
  }

  resolveMethod(owner: JClass, name: string, desc: string): JMethod {
    let m = owner.findMethod(name + desc);
    if (!m && (owner.name === "java/lang/invoke/MethodHandle" || owner.name === "java/lang/invoke/VarHandle")) {
      const generic = owner.methods.find((x) => x.name === name && x.polymorphic);
      if (generic) {
        m = new JMethod(owner, { access: generic.access, name, desc, attrs: generic.attrs, code: null });
        m.polymorphic = true;
      }
    }
    if (!m) throw new PendingThrow("java/lang/NoSuchMethodError", `'${desc}' ${owner.javaName}.${name}`);
    return m;
  }

  // invokespecial method selection (JVMS 6.5)
  specialTarget(current: JClass, m: JMethod): JMethod {
    if (m.name === "<init>" || m.isPrivate) return m;
    const owner = m.cls;
    if (!owner.isInterface && owner !== current && current.isSubclassOf(owner)) {
      for (let c = current.superclass; c; c = c.superclass) {
        const d = c.methodMap.get(m.key);
        if (d && !d.isStatic) return d;
      }
    }
    if (m.isAbstract && owner.isInterface) return owner.selectMethod(m.key) ?? m;
    return m;
  }

  // ldc / ldc_w / ldc2_w
  constant(t: JThread, cls: JClass, idx: number): any {
    const cp = cls.cf!.cp;
    const tag = cpTag(cp, idx), a = cpA(cp, idx);
    let v: any;
    switch (tag) {
      case Tag.Integer: case Tag.Float: case Tag.Long: case Tag.Double: v = cpValue(cp, idx); break;
      case Tag.String: v = this.intern(utf8(cp, a)); break;
      case Tag.Class: {
        const c = this.classRef(t, cls, idx);
        if (!c) return undefined;
        v = this.mirror(c);
        break;
      }
      case Tag.MethodType: case Tag.MethodHandle: case Tag.Dynamic:
        t.pushNative(this.resolveConstantGen(t, cls, idx), null, "V", true);
        return undefined;
      default:
        throw new PendingThrow("java/lang/InternalError", `bad ldc constant tag ${tag}`);
    }
    cls.ldc[idx] = v;
    return v;
  }

  private *resolveConstantGen(t: JThread, cls: JClass, idx: number): NativeGen {
    cls.ldc[idx] = yield* resolveConstant(this, t, cls, idx);
  }

  // invokedynamic: the linked target is a static method taking the call
  // site's arguments. Undefined while linking runs.
  callSite(t: JThread, f: Frame, idx: number): CallSite | undefined {
    const cache = f.m.cache ??= [];
    const pc = f.pc;
    const site = cache[pc];
    if (site instanceof PendingThrow) throw site;
    if (site !== undefined) return site;
    t.pushNative((function* (vm: JVM) {
      try {
        cache[pc] = yield* linkCallSite(vm, t, f.m.cls, idx);
      } catch (e) {
        if (e instanceof JavaThrow && vm.isInstance(e.obj, "java/lang/LinkageError")) {
          const cls = e.obj.cls;
          const detail = vm.getField(e.obj, "java/lang/Throwable", "detailMessage");
          // HotSpot recreates cached bootstrap errors without their original cause.
          cache[pc] = new PendingThrow(cls.name, detail === null ? null : vm.jsString(detail));
        } else if (e instanceof PendingThrow && vm.loadBoot(e.cls)?.isAssignableTo(vm.loadBootOrFail("java/lang/LinkageError"))) {
          cache[pc] = e;
        }
        throw e;
      }
    })(this), null, "V", true);
    return undefined;
  }

  invokePolymorphic(t: JThread, f: Frame, m: JMethod, _idx: number): boolean {
    return invokePolymorphic(this, t, f, m);
  }

  // ---- initialization ------------------------------------------------------

  // True when c may be used now. Otherwise initialization was pushed and
  // the caller re-executes its instruction.
  initialize(t: JThread, c: JClass): boolean {
    if (c.state === INITIALIZED) return true;
    if (c.state === INITIALIZING && c.initThread === t) return true;
    t.pushNative(this.initGen(t, c), null, "V", true);
    return false;
  }

  *initGen(t: JThread, c: JClass): NativeGen {
    for (;;) {
      if (c.state === INITIALIZED) return;
      if (c.state === ERRONEOUS) {
        const err = yield* this.newThrowable(t, "java/lang/NoClassDefFoundError", `Could not initialize class ${c.javaName}`);
        if (c.initError) yield t.callVirtual(err, "initCause", "(Ljava/lang/Throwable;)Ljava/lang/Throwable;", c.initError);
        throw new JavaThrow(err);
      }
      if (c.state === INITIALIZING) {
        if (c.initThread === t) return;
        yield t.block(new Signal((r) => c.initWaiters.push(r)));
        continue;
      }
      break;
    }
    c.state = INITIALIZING;
    c.initThread = t;
    try {
      if (!c.isInterface && c.superclass && c.superclass.state !== INITIALIZED) yield* this.initGen(t, c.superclass);
      if (!c.isInterface && c.interfaces.length) {
        const seen = new Set<JClass>();
        const interfaces: JClass[] = [];
        const visit = (i: JClass) => {
          if (seen.has(i)) return;
          seen.add(i);
          for (const parent of i.interfaces) visit(parent);
          if (i.methods.some((m) => !m.isAbstract && !m.isStatic)) interfaces.push(i);
        };
        for (const i of c.interfaces) visit(i);
        for (const i of interfaces) if (i.state !== INITIALIZED) yield* this.initGen(t, i);
      }
      this.applyConstantValues(c);
      const clinit = c.methodMap.get("<clinit>()V");
      if (clinit) yield t.call(clinit);
    } catch (e) {
      c.state = ERRONEOUS;
      c.initThread = null;
      this.wakeInit(c);
      if (e instanceof JavaThrow) {
        // later attempts get this copy, not the original (as in HotSpot)
        const detail = this.getField(e.obj, "java/lang/Throwable", "detailMessage");
        const what = `Exception ${e.obj.cls.javaName}${detail ? ": " + this.jsString(detail) : ""}`;
        const copy = yield* this.newThrowable(t, "java/lang/ExceptionInInitializerError", `${what} [in thread "${t.name}"]`);
        try {
          this.setField(copy, "java/lang/Throwable", "stackTrace", yield t.callVirtual(e.obj, "getStackTrace", "()[Ljava/lang/StackTraceElement;"));
          this.setField(copy, "java/lang/Throwable", "backtrace", null);
        } catch (x) {
          if (!(x instanceof JavaThrow)) throw x;
        }
        c.initError = copy;
        if (this.isInstance(e.obj, "java/lang/Error")) throw e;
        throw new JavaThrow(yield* this.newThrowable(t, "java/lang/ExceptionInInitializerError", null, e.obj));
      }
      throw e;
    }
    c.state = INITIALIZED;
    c.initThread = null;
    this.wakeInit(c);
  }

  private wakeInit(c: JClass) {
    const w = c.initWaiters;
    c.initWaiters = [];
    for (const r of w) r();
  }

  private applyConstantValues(c: JClass) {
    const cp = c.cf?.cp;
    if (!cp) return;
    for (const f of c.fields) {
      if (!f.isStatic) continue;
      const raw = f.attrs.get("ConstantValue");
      if (!raw) continue;
      const i = (raw[0] << 8) | raw[1], tag = cpTag(cp, i);
      c.statics[f.slot] = tag === Tag.String ? this.intern(utf8(cp, cpA(cp, i))) : cpValue(cp, i);
    }
  }

  // ---- objects -------------------------------------------------------------

  newObject(c: JClass): JObject {
    const o = new c.ctor(c);
    if (c.finalizable) registerFinalizer(this, o);
    return o;
  }

  newArray(component: JClass, n: number): JArray {
    return new JArray(this.arrayOf(component), newArrayData(component.prim ?? "L", n));
  }

  newObjectArray(componentName: string, items: (JObject | null)[]): JArray {
    const c = this.loadBootOrFail(componentName);
    return new JArray(this.arrayOf(c), items);
  }

  multiArray(c: JClass, counts: number[]): JArray {
    const [n, ...rest] = counts;
    const comp = c.component!;
    if (rest.length === 0) return new JArray(c, newArrayData(comp.prim ?? "L", n));
    const items = newArrayData("L", n) as JObject[];
    for (let i = 0; i < n; i++) items[i] = this.multiArray(comp, rest);
    return new JArray(c, items);
  }

  identityHash(o: JObject): number {
    let h = hashOf(o);
    if (h === 0) {
      let x = this.hashSeed;
      x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
      this.hashSeed = x;
      setHash(o, h = (x & 0x7fffffff) || 1);
    }
    return h;
  }

  isInstance(o: JObject, name: string): boolean {
    for (const c of o.cls.allSupers()) if (c.name === name) return true;
    return false;
  }

  mirror(c: JClass): JObject {
    if (c.mirror) return c.mirror;
    const o = this.newObject(this.loadBootOrFail("java/lang/Class"));
    setData(o, c);
    c.mirror = o;
    this.setField(o, "java/lang/Class", "classLoader", c.loader);
    if (c.component) this.setField(o, "java/lang/Class", "componentType", this.mirror(c.component));
    this.setField(o, "java/lang/Class", "modifiers", this.classModifiers(c));
    this.setField(o, "java/lang/Class", "primitive", c.prim ? 1 : 0);
    this.setField(o, "java/lang/Class", "module", this.moduleOf(c));
    return o;
  }

  classOf(mirror: JObject): JClass {
    return dataOf(mirror) as JClass;
  }

  // Class.getModifiers: inner class flags win over the class access flags.
  classModifiers(c: JClass): number {
    if (c.component) {
      let e = c.component;
      while (e.component) e = e.component;
      return (this.classModifiers(e) & (ACC_PUBLIC | ACC_PRIVATE | ACC_PROTECTED)) | ACC_FINAL | ACC_ABSTRACT;
    }
    if (c.prim) return ACC_PUBLIC | ACC_FINAL | ACC_ABSTRACT;
    const inner = c.cf ? innerClassFlags(c.cf, c.name) : null;
    const flags = inner ?? c.access;
    return flags & ~ACC_SUPER & 0x7fff;
  }

  moduleOf(c: JClass): JObject | null {
    while (c.component) c = c.component;
    if (c.prim) return this.bootModules.get("java.base") ?? null;
    if (c.loader === null) {
      const mod = this.bootPackages.get(c.packageName);
      // a module not defined yet: defineModule0 sets it later, as HotSpot does
      if (mod) return this.bootModules.get(mod) ?? null;
      return this.bootModulePackages.get(c.packageName) ?? this.bootUnnamedModule;
    }
    const named = this.loaderData(c.loader).modules.get(c.packageName);
    if (named) return named;
    return this.getField(c.loader, "java/lang/ClassLoader", "unnamedModule");
  }

  private baseVersion(): string | undefined {
    const base = this.bootModules.get("java.base");
    return base ? dataOf(base)?.version : undefined;
  }

  // ModuleEntry::should_show_version: the JDK's own modules show no version.
  shownVersion(mod: JObject): string | null {
    const version = dataOf(mod)?.version as string | null | undefined;
    if (!version || !this.getField(mod, "java/lang/Module", "name")) return null;
    const jrt = (dataOf(mod).location as string | null) ?? "";
    const loader = this.getField(mod, "java/lang/Module", "loader") as JObject | null;
    const platform = loader?.cls.name === "jdk/internal/loader/ClassLoaders$PlatformClassLoader";
    const builtin = !loader || platform || loader.cls.name === "jdk/internal/loader/ClassLoaders$AppClassLoader";
    if ((!loader || platform) && jrt.startsWith("jrt:/java.")) return null;
    if (builtin && jrt.startsWith("jrt:/jdk.") && version === this.baseVersion()) return null;
    return version;
  }

  // SharedRuntime::generate_class_cast_message
  castMessage(from: JClass, to: JClass): string {
    const mod = (c: JClass) => this.moduleOf(c);
    const where = (c: JClass) => {
      const m = mod(c);
      const name = m && this.getField(m, "java/lang/Module", "name");
      const version = name && this.shownVersion(m);
      let b = c;
      while (b.component) b = b.component;
      const loader = b.loader && this.getField(b.loader, "java/lang/ClassLoader", "nameAndId");
      return `${name ? `module ${this.jsString(name)}${version ? `@${version}` : ""}` : "unnamed module"} of loader ${loader ? this.jsString(loader) : "'bootstrap'"}`;
    };
    const head = `class ${from.javaName} cannot be cast to class ${to.javaName}`;
    if (mod(from) === mod(to)) return `${head} (${from.javaName} and ${to.javaName} are in ${where(from)})`;
    return `${head} (${from.javaName} is in ${where(from)}; ${to.javaName} is in ${where(to)})`;
  }

  // ---- fields by name ------------------------------------------------------

  keyOf(owner: string, name: string): FieldKey {
    let byName = this.keys.get(owner);
    if (!byName) this.keys.set(owner, (byName = new Map()));
    let s = byName.get(name);
    if (s === undefined) {
      const f = this.loadBootOrFail(owner).findField(name);
      if (!f) throw new Error(`no field ${owner}.${name}`);
      s = f.key;
      byName.set(name, s);
    }
    return s;
  }

  getField(o: JObject, owner: string, name: string): any {
    return o[this.keyOf(owner, name)];
  }

  setField(o: JObject, owner: string, name: string, v: any) {
    o[this.keyOf(owner, name)] = v;
  }

  getStatic(c: JClass, name: string): any {
    const f = c.findField(name);
    if (!f || !f.isStatic) throw new Error(`no static ${c.name}.${name}`);
    return f.cls.statics[f.slot];
  }

  setStatic(c: JClass, name: string, v: any) {
    const f = c.findField(name);
    if (!f || !f.isStatic) throw new Error(`no static ${c.name}.${name}`);
    f.cls.statics[f.slot] = v;
  }

  // ---- strings -------------------------------------------------------------

  str(s: string): JObject {
    const c = this.loadBootOrFail("java/lang/String");
    const o = this.newObject(c);
    let latin1 = true;
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0xff) { latin1 = false; break; }
    let bytes: Int8Array;
    if (latin1) {
      bytes = new Int8Array(s.length);
      for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    } else {
      bytes = new Int8Array(s.length * 2);
      const u16 = new Uint16Array(bytes.buffer);
      for (let i = 0; i < s.length; i++) u16[i] = s.charCodeAt(i);
    }
    o[this.keyOf("java/lang/String", "value")] = new JArray(this.primArrayClass("B"), bytes);
    o[this.keyOf("java/lang/String", "coder")] = latin1 ? 0 : 1;
    return o;
  }

  jsString(o: JObject): string {
    const bytes = (o[this.keyOf("java/lang/String", "value")] as JArray).a as Int8Array;
    return o[this.keyOf("java/lang/String", "coder")] === 0 ? latin1Text(bytes) : utf16Text(bytes);
  }

  intern(s: string): JObject {
    let o = this.interned.get(s);
    if (!o) {
      o = this.str(s);
      this.interned.set(s, o);
    }
    return o;
  }

  internObject(o: JObject): JObject {
    const s = this.jsString(o);
    const found = this.interned.get(s);
    if (found) return found;
    this.interned.set(s, o);
    return o;
  }

  // ---- exceptions ----------------------------------------------------------

  *newThrowable(t: JThread, name: string, msg: string | null, cause: JObject | null = null,
    ctor?: { desc: string; args: any[] }): NativeGen {
    if (name === "java/lang/OutOfMemoryError") this.reportOutOfMemory(msg);
    const c = this.loadBootOrFail(name);
    if (c.state !== INITIALIZED) yield* this.initGen(t, c);
    const o = this.newObject(c);
    if (ctor) {
      yield t.call(c.methodMap.get(`<init>${ctor.desc}`)!, o, ...ctor.args);
    } else if (cause && c.methodMap.has("<init>(Ljava/lang/Throwable;)V") && msg === null) {
      yield t.call(c.methodMap.get("<init>(Ljava/lang/Throwable;)V")!, o, cause);
    } else if (msg === null) {
      yield t.call(c.methodMap.get("<init>()V")!, o);
    } else {
      yield t.call(c.methodMap.get("<init>(Ljava/lang/String;)V")!, o, this.str(msg));
    }
    return o;
  }

  private oomReported = false;
  private reportOutOfMemory(msg: string | null) {
    if (this.oomReported || !this.opts.onOutOfMemory) return;
    this.oomReported = true;
    try {
      this.opts.onOutOfMemory(msg);
    } catch {
      // the error is still thrown
    }
  }

  // native: the native method throwing it, shown in its stack trace
  throwNew(t: JThread, name: string, msg: string | null, ctor?: { desc: string; args: any[] }, native: JMethod | null = null) {
    const vm = this;
    t.pushNative((function* () {
      throw new JavaThrow(yield* vm.newThrowable(t, name, msg, null, ctor));
    })(), native, "V", false);
  }

  internalError(t: JThread, e: unknown) {
    console.error("jvm: internal error in", t.name, e);
    this.dumpStack(t);
    this.throwNew(t, "java/lang/InternalError", e instanceof Error ? e.message : String(e));
  }

  // Every live thread's Java stack, for kill -QUIT on a stuck program
  dumpAllStacks() {
    console.error(`Full thread dump ${this.props.get("java.vm.name") ?? "java-web"}:`);
    for (const t of this.threads) {
      if (t.state === TERMINATED) continue;
      console.error(`\n"${t.name}" ${t.state === RUNNABLE ? "runnable" : "waiting"}`);
      this.dumpStack(t);
    }
  }

  dumpStack(t: JThread) {
    for (const f of t.frames.reverse()) {
      if (f instanceof Frame) console.error(`    at ${f.m} pc=${f.pc} line=${f.m.lineAt(f.pc)}`);
      else console.error(`    at <native ${f.m ?? "vm"}>`);
    }
  }

  // ---- natives -------------------------------------------------------------

  bindNative(m: JMethod): NativeFn {
    const key = `${m.cls.name}.${m.name}${m.desc}`;
    let fn = this.natives.get(key) ?? this.natives.get(`${m.cls.name}.${m.name}`);
    if (!fn && isConcatJoin(m)) fn = concatJoin;
    if (!fn) {
      const host = this.opts.hostNatives?.(jniNames(m));
      if (host) fn = hostNative(m, host);
      else if (m.name === "registerNatives" || m.name === "initIDs") fn = () => undefined;
      else {
        this.debug("missing native", key);
        fn = () => {
          throw new PendingThrow("java/lang/UnsatisfiedLinkError", key);
        };
      }
    }
    m.native = fn;
    return fn;
  }

  // ---- monitors ------------------------------------------------------------

  // Takes o's monitor. On contention the thread is parked until the
  // monitor is released and false is returned; the caller retries.
  monitorEnter(t: JThread, o: JObject): boolean {
    if (this.tryMonitorEnter(t, o)) {
      if (t.blockedOnMonitor) {
        t.blockedOnMonitor = false;
        t.pendingOn = null;
        this.setThreadStatus(t, STATUS_RUNNABLE);
      }
      return true;
    }
    // a virtual thread unmounts once the run loop has the frames in hand
    if (t.mounted !== null && canUnmount(t)) {
      t.unmounting = o;
      t.state = WAITING;
      return false;
    }
    // Thread.getState() says BLOCKED while it waits, as on HotSpot
    if (!t.blockedOnMonitor) {
      t.blockedOnMonitor = true;
      t.blockedCount++;
      t.pendingOn = o;
      this.setThreadStatus(t, STATUS_BLOCKED);
    }
    t.state = WAITING;
    monitorOf(o)!.enqueue(() => this.wake(t, true));
    return false;
  }

  setThreadStatus(t: JThread, status: number) {
    if (!t.obj) return;
    const holder = this.getField(t.obj, "java/lang/Thread", "holder");
    if (holder) this.setField(holder, "java/lang/Thread$FieldHolder", "threadStatus", status);
  }

  // Takes o's monitor if that needs no waiting.
  tryMonitorEnter(t: JThread, o: JObject): boolean {
    const mon = monitorFor(o);
    if (mon.owner === null) {
      mon.owner = t;
      mon.count = 1;
      if (t.mounted !== null) t.owned.push(o);
      return true;
    }
    if (mon.owner === t) {
      mon.count++;
      return true;
    }
    return false;
  }

  monitorExit(t: JThread, o: JObject) {
    const mon = monitorOf(o);
    if (!mon || mon.owner !== t) throw new PendingThrow("java/lang/IllegalMonitorStateException");
    if (--mon.count === 0) {
      if (t.mounted !== null) dropOwned(t, o);
      this.releaseMonitor(mon);
    }
  }

  releaseMonitor(mon: Monitor) {
    mon.owner = null;
    mon.count = 0;
    const entry = mon.entry;
    if (entry === null) return;
    mon.entry = null;
    for (const w of entry) w();
  }

  // ---- threads -------------------------------------------------------------

  startThread(t: JThread) {
    this.threads.add(t);
    this.threadsStarted++;
    // a finished thread leaves the set
    if (this.threads.size > this.peakThreads) this.peakThreads = this.threads.size;
    this.debugger?.events.threadStart(t);
    this.wake(t);
  }

  wake(t: JThread, boost = false) {
    if (t.state === TERMINATED) return;
    t.state = RUNNABLE;
    if (!this.queued.has(t)) {
      this.queued.add(t);
      if (boost && sched.thread !== null && sched.thread !== t) {
        this.woken.push(t);
        this.endTurn();
      } else this.runQueue.push(t);
    }
    this.schedule();
  }

  // The next thread to run; at most WOKEN_RUN woken ones in a row.
  private next(): JThread | undefined {
    if (this.woken.length > 0 && this.wokenStreak < WOKEN_RUN) {
      this.wokenStreak++;
      return this.woken.shift();
    }
    this.wokenStreak = 0;
    return this.runQueue.shift() ?? this.woken.shift();
  }

  // Ends the running thread's turn at its next loop edge or call, so a thread it woke runs soon.
  endTurn() {
    sched.yieldNow = true;
    if (sched.thread) sched.thread.slice = 0;
  }

  private schedule() {
    if (this.scheduled || this.exitCode !== null) return;
    this.scheduled = true;
    // over the heap cap the threads wait for a collection
    if (sched.pause) setTimeout(() => this.loop(), 4);
    else YIELD(() => this.loop());
  }

  private loop() {
    noteYield();
    const end = performance.now() + 20;
    // instructions run since the clock was read: short turns of threads that hand off share one read
    let spent = 0;
    try {
      while (this.exitCode === null) {
        const t = this.next();
        if (t === undefined) break;
        this.queued.delete(t);
        if (t.state !== RUNNABLE || t.suspends > 0) continue;
        sched.thread = t;
        const q = t.quantum || SLICE;
        // only a thread that stayed runnable is timed, so hand-offs read no clock
        const t0 = t.timed ? performance.now() : 0;
        spent += q - runThread(t, q);
        if (t.unmounting !== null) unmountBlocked(t);
        if (t.state !== RUNNABLE) {
          this.shortTurns++;
          t.quantum = SLICE;
          t.timed = false;
        } else {
          // a thread that runs long turns while others run short ones gets shorter turns
          const now = performance.now();
          const dt = now - t0;
          const others = this.shortTurns !== t.shortSeen && (this.runQueue.length > 0 || this.woken.length > 0);
          const long = t.timed && dt > LONG_TURN;
          if (t.timed && q === SLICE && !long) this.shortTurns++;
          t.quantum = !others ? SLICE : long ? Math.max(MIN_SLICE, q >> 1) : q;
          t.timed = true;
          if (!this.queued.has(t)) {
            this.queued.add(t);
            this.runQueue.push(t);
          }
          if (now > end) break;
          spent = 0;
        }
        t.shortSeen = this.shortTurns;
        if (sched.pause) break;
        if (spent >= SLICE) {
          if (performance.now() > end) break;
          spent = 0;
        }
        sched.yieldNow = false;
      }
    } finally {
      // set here, not on entry, so wakes during the turns do not schedule another loop
      sched.thread = null;
      this.scheduled = false;
      if (this.runQueue.length > 0 || this.woken.length > 0) this.schedule();
    }
  }

  nonDaemonAlive(except: JThread): boolean {
    for (const t of this.threads) if (t !== except && !t.daemon && t.state !== TERMINATED) return true;
    return false;
  }

  // Stops every thread and reports the exit code.
  halt(code: number) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.profile?.save();
    this.debugger?.events.vmDeath();
    if (this.reclaim) removeReclaim(this.reclaim);
    this.lib?.close();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const t of this.threads) {
      t.truncate(0);
      t.state = TERMINATED;
    }
    this.exitResolve(code);
  }

  // Wraps a new Java thread object. The bottom frame runs Thread.run and the
  // VM side of thread exit.
  javaThread(obj: JObject): JThread {
    const t = new JThread(this);
    t.obj = obj;
    setData(obj, t);
    const holder = this.getField(obj, "java/lang/Thread", "holder") as JObject;
    t.daemon = this.getField(holder, "java/lang/Thread$FieldHolder", "daemon") === 1;
    t.pushNative(this.threadBody(t, obj, false), null, "V", false);
    return t;
  }

  // Runs Thread.run, or with resumed, waits for the run already on the stack
  // (a thread restored from a snapshot; the generator is stepped to its first
  // yield before it is pushed).
  *threadBody(t: JThread, obj: JObject, resumed: boolean): NativeGen {
    try {
      yield resumed ? RESUMED : t.callVirtual(obj, "run", "()V");
    } catch (e) {
      if (!(e instanceof JavaThrow)) throw e;
      try {
        yield t.callVirtual(obj, "dispatchUncaughtException", "(Ljava/lang/Throwable;)V", e.obj);
      } catch {
        // ignored like HotSpot does, after a report
      }
    }
    yield* this.exitThread(t);
  }

  *exitThread(t: JThread): NativeGen {
    const obj = t.obj!;
    try {
      yield t.call(this.loadBoot("java/lang/Thread")!.methodMap.get("exit()V")!, obj);
    } catch {
      // Thread.exit failures are swallowed, see JavaThread::exit
    }
    // Thread.join waits on the thread object, checking isAlive() under its
    // monitor. Take the monitor first, as HotSpot's ensure_join does, so a
    // joiner between isAlive() and wait() cannot miss the wakeup.
    while (!this.tryMonitorEnter(t, obj)) yield t.block(new Signal((r) => monitorOf(obj)!.enqueue(r)));
    const holder = this.getField(obj, "java/lang/Thread", "holder") as JObject;
    this.setField(holder, "java/lang/Thread$FieldHolder", "threadStatus", STATUS_TERMINATED);
    this.setField(obj, "java/lang/Thread", "eetop", 0n);
    this.notifyAll(obj);
    this.monitorExit(t, obj);
  }

  notifyAll(o: JObject) {
    const mon = monitorOf(o);
    if (!mon) return;
    const w = mon.waiters;
    if (w === null) return;
    mon.waiters = null;
    for (const x of w) x.wake();
  }

  // ---- boot ----------------------------------------------------------------

  // Starts the VM and runs a main class (mode LM_CLASS) or jar (LM_JAR).
  // Resolves to the exit code.
  run(mode: number, what: string, args: string[]): Promise<number> {
    this.launch = { mode, what, args };
    // as the java launcher sets it
    if (!this.props.has("sun.java.command")) this.props.set("sun.java.command", [what, ...args].join(" "));
    const t = new JThread(this);
    return new Promise((resolve, reject) => {
      const start = () => this.restore(t, (restored) => {
        t.pushNative(this.mainGen(t, mode, what, args, restored), null, "V", false);
        // mainGen halts; ending without it means a VM error killed the thread
        t.onExit = () => this.halt(1);
        this.startThread(t);
        resolve(this.exited);
      }, reject);
      const store = this.opts.profiles;
      if (!store) return start();
      // loaded before any class is defined
      const key = JSON.stringify([mode, what, this.opts.classpath ?? []]);
      const codeKey = this.codeKey(key);
      const read = (load: () => unknown) => {
        try {
          return load();
        } catch {
          return null;
        }
      };
      const use = ([profile, code]: unknown[]) => {
        this.profile = new Profile(store, key, profile, () => this.codes?.save());
        if (codeKey !== null) (this.codes ??= new CodeStore(this, null)).open(this.opts.codes!, codeKey, code);
        start();
      };
      const saved = [read(() => store.load(key)), codeKey === null ? null : read(() => this.opts.codes!.load(codeKey))];
      if (!saved.some((v) => v instanceof Promise)) use(saved);
      else Promise.all(saved.map((v) => Promise.resolve(v).catch(() => null))).then(use).catch(reject);
    });
  }

  // the key of this run's saved code, or null where it is neither used nor kept
  private codeKey(program: string): string | null {
    const o = this.opts;
    if (!o.codes || !o.snapshots || this.changesJdk()) return null;
    // module options decide whether a name is the JDK's class or the program's
    const modules = [...this.props].filter(([k]) => k.startsWith("jdk.module.")).sort();
    return JSON.stringify([o.snapshots.build, !!o.finalization, modules, program]);
  }

  // whether this run may run JDK code other than the image's own
  private changesJdk() {
    if (this.opts.jdwp !== undefined || this.opts.javaAgents?.length) return true;
    for (const k of this.props.keys()) if (CHANGES_JDK.test(k)) return true;
    return false;
  }

  // Starts the VM with no main class; Java can then be called through
  // library, one call at a time on the main thread, as in CheerpJ's library mode.
  startLibrary(): Promise<void> {
    const t = new JThread(this);
    this.libraryStarting = true;
    return new Promise<void>((resolve, reject) => {
      this.restore(t, (restored) => {
        if (restored && this.warmRestored) {
          this.startThread(t);
          resolve();
          return;
        }
        t.pushNative(this.libraryGen(t, restored, resolve, reject), null, "V", false);
        this.startThread(t);
      }, reject);
    });
  }

  private lib: Library | null = null;
  private libraryStarting = false;
  private warmRestored = false;
  private warmSaved = false;
  private warmKey = "";
  private warmTraceActive = false;
  private warmTraceClasses = 0;

  // Java objects and calls for library mode, and for natives that call back.
  get library(): Library {
    return (this.lib ??= new Library(this));
  }

  // Calls a static method by name, picking the overload that fits the
  // arguments; see Library. With a null method it only loads and
  // initializes the class.
  callStatic(className: string, method: string | null, args: unknown[]): Promise<unknown> {
    const req: LibraryRequest = method === null ? { op: "class", cls: className } : { op: "static", cls: className, method, args };
    return this.library.request(req).then((r) => r.value);
  }

  private *libraryGen(t: JThread, restored: boolean, started: () => void, failed: (e: Error) => void): NativeGen {
    try {
      yield* this.startGen(t, restored);
    } catch (e) {
      failed(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    if (this.exitCode !== null) {
      failed(new Error(`VM exited during startup with ${this.exitCode}`));
      return;
    }
    if (this.opts.warmSnapshot && this.libraryStarting && this.snapshots) {
      this.warmTraceActive = this.fs.beginWarmTrace();
      this.warmTraceClasses = this.classCount;
    }
    // no warm snapshot will be taken (a restored VM keeps its saved code)
    if (!this.warmTraceActive && this.keepJit) this.dropJit();
    started();
    yield* this.library.loop(t);
  }

  private dropJit() {
    this.keepJit = false;
    this.jitCode.clear();
  }

  libraryIdle(t: JThread) {
    const cache = this.opts.warmSnapshots;
    if (!this.opts.warmSnapshot || !this.warmTraceActive || this.warmSaved || !cache) return;
    // until calls have loaded enough classes there is little warm-up worth saving
    if (this.classCount - this.warmTraceClasses < WARM_MIN_CLASSES) return;
    try {
      if (this.library.handleCount) throw new Error("library handles are live");
      const fds = this.state.get("fds") as { files?: Map<number, { path: string; writable: boolean }> } | undefined;
      for (const file of fds?.files?.values() ?? []) if (!file.writable && file.path) this.fs.recordWarmFile(file.path);
      const trace = this.fs.peekWarmTrace();
      if (!trace) {
        this.fs.endWarmTrace();
        this.warmTraceActive = false;
        this.dropJit();
        this.debug("warm snapshot busy: access record too large");
        return;
      }
      const key = this.opts.snapshots ? snapshotKey(this, this.opts.snapshots.build) : "";
      const image = dumpVM(this, t, key, true) as WarmSnapshotImage;
      image.warmKey = this.warmKey;
      image.trace = trace;
      cache.save(image);
      this.fs.endWarmTrace();
      this.warmTraceActive = false;
      this.warmSaved = true;
      this.dropJit();
      for (const c of this.created ?? []) c.bytes = undefined;
      this.created = null;
      this.debug("warm snapshot saved");
    } catch (e) {
      this.debug("warm snapshot busy:", e instanceof Error ? e.message : e);
    }
  }

  // System.initPhase1 to 3, as HotSpot's Threads::create_vm runs them.
  private *bootGen(t: JThread): NativeGen {
    const boot = (n: string) => this.loadBootOrFail(n);
    const init = (n: string) => this.initGen(t, boot(n));
    try {
      yield* init("java/lang/String");
      yield* init("java/lang/System");
      yield* init("java/lang/Class");
      yield* init("java/lang/ThreadGroup");
      const tg = boot("java/lang/ThreadGroup");
      const system = this.newObject(tg);
      yield t.call(tg.methodMap.get("<init>()V")!, system);
      const mainGroup = this.newObject(tg);
      yield t.call(tg.methodMap.get("<init>(Ljava/lang/ThreadGroup;Ljava/lang/String;)V")!, mainGroup, system, this.str("main"));
      yield* init("java/lang/Thread");
      const thread = boot("java/lang/Thread");
      const obj = this.newObject(thread);
      t.obj = obj;
      setData(obj, t);
      this.setField(obj, "java/lang/Thread", "eetop", 1n);
      yield t.call(thread.methodMap.get("<init>(Ljava/lang/ThreadGroup;Ljava/lang/String;)V")!, obj, mainGroup, this.str("main"));
      const holder = this.getField(obj, "java/lang/Thread", "holder") as JObject;
      this.setField(holder, "java/lang/Thread$FieldHolder", "threadStatus", STATUS_RUNNABLE);
      yield* init("java/lang/Module");
      yield* init("jdk/internal/misc/UnsafeConstants");
      const uc = boot("jdk/internal/misc/UnsafeConstants");
      this.setStatic(uc, "ADDRESS_SIZE0", 8);
      this.setStatic(uc, "PAGE_SIZE", 4096);
      this.setStatic(uc, "BIG_ENDIAN", 0);
      this.setStatic(uc, "UNALIGNED_ACCESS", 1);
      this.setStatic(uc, "DATA_CACHE_LINE_FLUSH_SIZE", 0);
      yield* init("java/lang/reflect/Method");
      yield* init("java/lang/ref/Finalizer");
      this.debug("initPhase1");
      yield t.call(boot("java/lang/System").methodMap.get("initPhase1()V")!);
      for (const n of [
        "java/lang/OutOfMemoryError", "java/lang/NullPointerException", "java/lang/ClassCastException",
        "java/lang/ArrayStoreException", "java/lang/ArithmeticException",
        "java/lang/ArrayIndexOutOfBoundsException", "java/lang/StackOverflowError",
        "java/lang/IllegalMonitorStateException", "java/lang/IllegalArgumentException",
        "java/lang/InternalError", "java/lang/invoke/MethodHandle", "java/lang/invoke/ResolvedMethodName",
        "java/lang/invoke/MemberName", "java/lang/invoke/MethodHandleNatives",
      ]) yield* init(n);
      this.debug("initPhase2");
      // HotSpot prints a failed boot layer to stdout, without a stack trace, and exits
      const rc = yield t.call(boot("java/lang/System").methodMap.get("initPhase2(ZZ)I")!, 0, 0);
      if (rc !== 0) {
        this.halt(1);
        return;
      }
      this.debug("initPhase3");
      yield t.call(boot("java/lang/System").methodMap.get("initPhase3()V")!);
      this.debug("vm started in", Date.now() - this.startTime, "ms");
    } catch (e) {
      if (e instanceof JavaThrow) {
        console.error("jvm: exception during startup:", this.describeThrowable(e.obj));
        this.dumpJavaStack(e.obj);
      }
      this.halt(1);
      throw e;
    }
  }

  private get snapshots() {
    for (const k of this.props.keys()) if (BOOT_READS_APP.test(k)) return undefined;
    return this.opts.snapshots;
  }

  // Loads the snapshot taken after a boot with the same inputs into the VM,
  // with t as its main thread, then starts it; synchronously when load is.
  private restore(t: JThread, start: (restored: boolean) => void, failed: (e: SnapshotError) => void) {
    const snaps = this.snapshots;
    if (snaps && this.libraryStarting && this.opts.warmSnapshot && this.opts.warmSnapshots) {
      const build = snaps.build;
      this.warmKey = JSON.stringify([snapshotKey(this, build), this.opts.classpath ?? [], this.opts.cwd ?? "/", ...APP_PROPERTIES.map((k) => this.props.get(k) ?? null)]);
      const useWarm = (image: WarmSnapshotImage | null) => {
        if (image?.format !== SNAPSHOT_FORMAT) return false;
        let mismatch: string | null;
        try {
          mismatch = image.warmKey === this.warmKey && image.key === snapshotKey(this, build) ? this.fs.warmTraceMismatch(image.trace) : "key changed";
        } catch (e) {
          this.opts.warmSnapshots!.drop(this.warmKey);
          this.debug("warm snapshot missed validation:", e instanceof Error ? e.message : e);
          return false;
        }
        if (mismatch !== null) {
          this.opts.warmSnapshots!.drop(this.warmKey);
          this.debug("warm snapshot missed validation:", mismatch);
          return false;
        }
        try {
          this.dropJit();
          restoreVM(this, image, t);
          this.warmRestored = true;
          this.warmSaved = true;
          this.debug("warm snapshot restored");
          start(true);
          return true;
        } catch (e) {
          this.opts.warmSnapshots!.drop(this.warmKey);
          this.halt(1);
          failed(new SnapshotError(`warm snapshot not restored: ${e instanceof Error ? e.message : e}`, { cause: e }));
          return true;
        }
      };
      const image = this.opts.warmSnapshots.load(this.warmKey);
      if (image instanceof Promise) {
        image.then((candidate) => { if (!useWarm(candidate)) this.restoreBoot(t, start, failed, snaps); }, () => this.restoreBoot(t, start, failed, snaps));
      } else if (!useWarm(image)) this.restoreBoot(t, start, failed, snaps);
      return;
    }
    this.restoreBoot(t, start, failed, snaps);
  }

  private restoreBoot(t: JThread, start: (restored: boolean) => void, failed: (e: SnapshotError) => void, snaps = this.snapshots) {
    if (!snaps) return start(false);
    const key = snapshotKey(this, snaps.build);
    const done = (image: SnapshotImage | null) => {
      // an async load can finish after the VM was halted
      if (image?.format !== SNAPSHOT_FORMAT || image.key !== key || this.exitCode !== null) return start(false);
      try {
        restoreVM(this, image, t);
      } catch (e) {
        // the VM is half restored; a new one boots
        this.halt(1);
        snaps.drop(key);
        return failed(new SnapshotError(`boot snapshot not restored: ${e instanceof Error ? e.message : e}`, { cause: e }));
      }
      start(true);
    };
    const image = snaps.load(key);
    if (image instanceof Promise) image.then(done, () => done(null));
    else done(image);
  }

  // Boots, or finishes a restore. With snapshots on, boot sees no command and
  // an empty class path, so a snapshot never holds a run's own; they are set
  // here.
  private *startGen(t: JThread, restored: boolean): NativeGen {
    const snaps = this.snapshots;
    const app = snaps ? APP_PROPERTIES.map((k) => [k, this.props.get(k)] as const) : [];
    const cp = this.props.get("java.class.path") ?? (this.opts.classpath ?? []).join(":");
    if (!restored) {
      for (const [k] of app) {
        if (k === "java.class.path") this.props.set(k, "");
        else this.props.delete(k);
      }
      yield* this.bootGen(t);
      if (this.exitCode !== null) return;
      // a snapshot is only a cache: failing to make or keep one never fails the run
      if (snaps) {
        try {
          const key = snapshotKey(this, snaps.build);
          if (snaps.wants(key)) snaps.save(dumpVM(this, t, key));
        } catch (e) {
          this.debug("snapshot not saved:", e);
        }
      }
    }
    if (!this.opts.warmSnapshot || !this.libraryStarting) {
      for (const c of this.created ?? []) c.bytes = undefined;
      this.created = null;
      this.dropJit();
    }
    for (const [k, v] of app) {
      if (v === undefined) this.props.delete(k);
      else this.props.set(k, v);
    }
    if (snaps) {
      const system = this.loadBootOrFail("java/lang/System");
      const set = system.methodMap.get("setProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;")!;
      const cmd = this.props.get("sun.java.command");
      if (cmd !== undefined) yield t.call(set, this.str("sun.java.command"), this.str(cmd));
      if (cp !== "") {
        yield t.call(set, this.str("java.class.path"), this.str(cp));
        yield* this.setAppClassPath(t, cp);
      }
    }
    this.opts.afterBoot?.();
  }

  // As ClassLoaders.<clinit> builds the application loader's path at boot.
  private *setAppClassPath(t: JThread, cp: string): NativeGen {
    const paths = this.loadBootOrFail("jdk/internal/loader/URLClassPath");
    const loaders = this.loadBootOrFail("jdk/internal/loader/ClassLoaders");
    const ucp = this.newObject(paths);
    yield t.call(paths.methodMap.get("<init>(Ljava/lang/String;Z)V")!, ucp, this.str(cp), 0);
    this.setField(this.getStatic(loaders, "APP_LOADER") as JObject, "jdk/internal/loader/BuiltinClassLoader", "ucp", ucp);
  }

  private *mainGen(t: JThread, mode: number, what: string, args: string[], restored: boolean): NativeGen {
    const boot = (n: string) => this.loadBootOrFail(n);
    yield* this.startGen(t, restored);
    if (this.exitCode !== null) return;
    if (this.opts.jdwp !== undefined) {
      yield* startJdwp(this, t, this.opts.jdwp);
      if (this.exitCode !== null) return;
    }
    if (this.opts.javaAgents?.length) {
      yield* startJavaAgents(this, t, this.opts.javaAgents);
      if (this.exitCode !== null) return;
    }
    let code = 0;
    try {
      const helper = boot("sun/launcher/LauncherHelper");
      const mainMirror: JObject = yield t.call(
        helper.methodMap.get("checkAndLoadMain(ZILjava/lang/String;)Ljava/lang/Class;")!, 1, mode, this.str(what));
      const main = this.classOf(mainMirror);
      const isStatic = this.getStatic(helper, "isStaticMain") === 1;
      const noArgs = this.getStatic(helper, "noArgMain") === 1;
      const jargs = this.newObjectArray("java/lang/String", args.map((a) => this.str(a)));
      if (main.state !== INITIALIZED) yield* this.initGen(t, main);
      const key = noArgs ? "main()V" : "main([Ljava/lang/String;)V";
      if (isStatic) {
        const m = main.findMethod(key)!;
        yield noArgs ? t.call(m) : t.call(m, jargs);
      } else {
        const self = this.newObject(main);
        yield t.call(main.methodMap.get("<init>()V")!, self);
        const m = main.selectMethod(key) ?? main.methodMap.get(key)!;
        yield noArgs ? t.call(m, self) : t.call(m, self, jargs);
      }
    } catch (e) {
      if (!(e instanceof JavaThrow)) throw e;
      code = 1;
      try {
        yield t.callVirtual(t.obj!, "dispatchUncaughtException", "(Ljava/lang/Throwable;)V", e.obj);
      } catch {
        // nothing left to report to
      }
    }
    // Main must be joinable before DestroyJavaVM waits for other threads.
    yield* this.exitThread(t);
    this.debugger?.events.threadEnd(t);
    // DestroyJavaVM: wait for the other non-daemon threads, then shut down.
    while (this.nonDaemonAlive(t)) {
      yield t.block(new Promise<void>((r) => {
        const check = () => (this.nonDaemonAlive(t) ? setTimeout(check, 5) : r());
        check();
      }));
    }
    yield t.call(boot("java/lang/Shutdown").methodMap.get("shutdown()V")!);
    this.halt(code);
  }

  describeThrowable(o: JObject): string {
    const msg = this.getField(o, "java/lang/Throwable", "detailMessage");
    return o.cls.javaName + (msg ? ": " + this.jsString(msg) : "");
  }

  dumpJavaStack(o: JObject) {
    const bt = this.getField(o, "java/lang/Throwable", "backtrace");
    if (Array.isArray(bt)) {
      for (const { m, pc } of bt) console.error(`    at ${m.cls.javaName}.${m.name}(line ${m.lineAt(pc)})`);
    }
    const cause = this.getField(o, "java/lang/Throwable", "cause");
    if (cause && cause !== o) {
      console.error("  caused by:", this.describeThrowable(cause));
      this.dumpJavaStack(cause);
    }
  }
}

// ClassFileParser's errors, worded as HotSpot words them.
function classFileError(e: unknown, name: string): unknown {
  if (e instanceof BadMagic) return new PendingThrow("java/lang/ClassFormatError", `Incompatible magic value ${e.magic} in class file ${name}`);
  if (e instanceof ClassFormatError) return new PendingThrow("java/lang/ClassFormatError", e.message);
  if (!(e instanceof UnsupportedVersion)) return e;
  const { major, minor } = e;
  const v = `${major}.${minor}`;
  let msg: string;
  if (major > MAX_MAJOR) {
    msg = `${name} has been compiled by a more recent version of the Java Runtime (class file version ${v}), ` +
      `this version of the Java Runtime only recognizes class file versions up to ${MAX_MAJOR}.0`;
  } else if (major < 45) msg = `${name} (class file version ${v}) was compiled with an invalid major version`;
  else if (minor !== 0xffff) msg = `${name} (class file version ${v}) was compiled with an invalid non-zero minor version`;
  else if (major !== MAX_MAJOR) {
    msg = `${name} (class file version ${v}) was compiled with preview features that are unsupported. ` +
      `This version of the Java Runtime only recognizes preview features for class file version ${MAX_MAJOR}.65535`;
  } else msg = `Preview features are not enabled for ${name} (class file version ${v}). Try running with '--enable-preview'`;
  return new PendingThrow("java/lang/UnsupportedClassVersionError", msg);
}

function innerClassFlags(cf: ClassFile, name: string): number | null {
  const raw = cf.attrs.get("InnerClasses");
  if (!raw) return null;
  const n = (raw[0] << 8) | raw[1];
  for (let i = 0; i < n; i++) {
    const p = 2 + i * 8;
    const inner = (raw[p] << 8) | raw[p + 1];
    if (inner && className(cf.cp, inner) === name) return (raw[p + 6] << 8) | raw[p + 7];
  }
  return null;
}
