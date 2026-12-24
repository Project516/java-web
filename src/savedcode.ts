// Saved code: the JS the JIT generated for methods, kept between runs so that
// the next one skips their warm-up and the code generation. Generated code
// depends on field layouts and inlined bodies that its constants do not name.
// The key holds the build, which fixes the JDK's classes and the code
// generator. A program's classes can change between runs, so a method's code
// lists every one it was made from, with a digest of the bytes the class was
// defined with, and is used only once all of them are loaded with those bytes.
// Only the app loader's classes are kept that way: it alone resolves a name the
// same way in every run of the same classes. Which modules a run resolves
// decides whether a name outside java.base is the JDK's class or the program's,
// so the list also has the names that were the JDK's.
// The build also ships such code for javac, made by compiling some sources, so
// that a first run has it. It is loaded with the first class of the compiler.

import { INITIALIZED, JClass, JMethod, JObject, dataOf } from "./runtime.ts";
import { Tag, className, cpA, cpTag } from "./classfile.ts";
import { SAVED_HOT, insnLength } from "./jit.ts";
import { sha256Bytes } from "./natives/crypto.ts";
import type { SavedJit } from "./jit.ts";
import { MAX_METHODS } from "./profile.ts";
import type { JVM } from "./jvm.ts";

// a save rewrites every method, so it waits for this many new ones, and 5% more
const MIN_NEW = 32;
// times a method's saved code finds a class not ready before it is given up
const MAX_TRIES = 4;
const JAVAC_PACKAGE = "com/sun/tools/javac/";

const BOOT_LOADER = 0, APP_LOADER = 2;
const IN_JDK = "";
const LOADERS: Record<string, number> = {
  "jdk/internal/loader/ClassLoaders$PlatformClassLoader": 1,
  "jdk/internal/loader/ClassLoaders$AppClassLoader": 2,
};

// a constant of compiled code, by name
type Constant =
  | { class: string; loader: number; initialized: boolean }
  | { primitive: string }
  | { array: Constant }
  | { mirror: Constant }
  | { method: string; of: Constant }
  | { methods: Constant[] }
  | { string: string }
  // an empty inline cache, of a virtual call when it has the method key
  | { cell: string | null }
  | { numbers: number[] };

interface SavedMethod {
  // class name, ".", method key
  name: string;
  loader: number;
  src: string;
  constants: Constant[];
  // the program's classes the code was made from, name and digest, and the JDK's
  // that the program named, with IN_JDK
  deps?: [string, string][];
}

// a SavedMethod whose deps are indexes into the image's classes, which many share
type StoredMethod = Omit<SavedMethod, "deps"> & { deps?: number[] };

export interface CodeImage { key: string; classes?: [string, string][]; methods: StoredMethod[] }

// the code the build ships
export interface ShippedCode {
  // the build the VM is of; code of another build is ignored
  build: string;
  // a CodeImage whose key is the build, or anything else if it is not there
  load: () => unknown;
}

export interface CodeCache {
  // the value save was given for key, or anything else if it was lost or damaged
  load: (key: string) => unknown;
  save: (key: string, image: CodeImage) => void;
}

// class names use "/", so the first "." starts the method key
const classOf = (r: SavedMethod) => r.name.slice(0, r.name.indexOf("."));

// the methods of an image saved under key, dropping damaged ones
function records(saved: unknown, key: string): SavedMethod[] {
  const image = saved as Partial<CodeImage> | null | undefined;
  if (image?.key !== key || !Array.isArray(image.methods)) return [];
  const methods: SavedMethod[] = [];
  for (const r of image.methods) {
    if (typeof r?.name !== "string" || typeof r.loader !== "number" || typeof r.src !== "string" || !Array.isArray(r.constants)) continue;
    const deps = Array.isArray(r.deps) ? r.deps.map((i) => image.classes?.[i]) : r.deps;
    if (deps === undefined || (Array.isArray(deps) && deps.every(Array.isArray))) methods.push({ ...r, deps: deps as [string, string][] | undefined });
  }
  return methods;
}

// thrown for a constant that cannot be saved, or cannot be linked now; not an
// Error, as making one while the worker loads costs Chrome about 40 ms
const UNAVAILABLE = Object.freeze({ unavailable: true });

export class CodeStore {
  private readonly vm: JVM;
  private cache: CodeCache | null = null;
  private key = "";
  private shipped: ShippedCode | null;
  // the shipped methods, which saves leave out
  private readonly prebuilt = new Set<SavedMethod>();
  private javacLoaded = false;
  // what the next save writes, the least recently used first
  private readonly methods = new Map<string, SavedMethod>();
  // loaded methods this run has not linked
  private readonly unlinked = new Map<string, SavedMethod>();
  private readonly loadedByClass = new Map<string, SavedMethod[]>();
  private readonly tries = new Map<JMethod, number>();
  private readonly jdk = new WeakMap<JClass, boolean>();
  private readonly digests = new WeakMap<JClass, string>();
  // by number; the platform and app loaders once a class of theirs is seen
  private readonly loaders: (JObject | null | undefined)[] = [null];
  // generated methods the stored image lacks, and the number it has
  private readonly added = new Set<string>();
  private stored = 0;
  private damaged = false;

  constructor(vm: JVM, shipped: ShippedCode | null) {
    this.vm = vm;
    this.shipped = shipped;
  }

  // adds the code an earlier run saved under key, and saves this run's there
  open(cache: CodeCache, key: string, saved: unknown) {
    this.cache = cache;
    this.key = key;
    for (const r of records(saved, key).slice(-MAX_METHODS)) {
      const id = `${r.loader}:${r.name}`;
      this.methods.set(id, r);
      this.add(id, r);
    }
    this.stored = this.methods.size;
  }

  private add(id: string, r: SavedMethod) {
    this.unlinked.set(id, r);
    const cls = classOf(r);
    const list = this.loadedByClass.get(cls);
    if (list) list.push(r);
    else this.loadedByClass.set(cls, [r]);
  }

  private ship() {
    if (!this.shipped || this.off) return;
    let image: unknown;
    try {
      image = this.shipped.load();
    } catch {
      return;
    }
    const added = new Map<string, SavedMethod[]>();
    for (const r of records(image, this.shipped.build)) {
      const id = `${r.loader}:${r.name}`;
      // the program's own code fits it better
      if (this.unlinked.has(id) || this.methods.has(id)) continue;
      this.prebuilt.add(r);
      this.add(id, r);
      const cls = classOf(r);
      const list = added.get(cls);
      if (list) list.push(r);
      else added.set(cls, [r]);
    }
    this.vm.debug("shipped code loaded:", `${added.size} classes`);
    // classes defined before now
    for (const [name, list] of added) {
      for (const r of list) {
        const loader = this.loaders[r.loader];
        const c = loader === undefined ? undefined : this.vm.findLoaded(loader, name);
        if (c) this.heat(c, r);
      }
    }
  }

  private heat(c: JClass, r: SavedMethod) {
    const m = c.methodMap.get(r.name.slice(c.name.length + 1));
    if (m && m.jit === null && m.hot < SAVED_HOT) m.hot = SAVED_HOT;
  }

  // a Java agent may change the JDK's classes
  private get off() {
    return this.vm.instrumentation !== null;
  }

  private loaderNumber(loader: JObject | null): number | undefined {
    if (loader === null) return BOOT_LOADER;
    const n = LOADERS[loader.cls.name];
    if (n !== undefined) this.loaders[n] ??= loader;
    return n;
  }

  // A class of the JDK image, the only kind saved code may name or belong to.
  private isJdk(c: JClass): boolean {
    let is = this.jdk.get(c);
    if (is === undefined) this.jdk.set(c, (is = this.inImage(c)));
    return is;
  }

  // A program can define a class of its own in a JDK package that is open to
  // it, so the package alone does not tell; the image has no such class.
  private inImage(c: JClass): boolean {
    if (c.hidden || !c.cf || this.loaderNumber(c.loader) === undefined) return false;
    const module = this.vm.bootPackages.get(c.packageName);
    if (module === undefined || this.vm.image?.size(module, `${c.name}.class`) !== c.cf.cp.bytes.length) return false;
    if (c.loader === null) return true;
    const m = this.vm.moduleOf(c);
    const name = m && (this.vm.getField(m, "java/lang/Module", "name") as JObject | null);
    return !!name && this.vm.jsString(name) === module;
  }

  // makes c's methods that have saved code compile sooner
  defined(c: JClass) {
    const loader = this.loaderNumber(c.loader);
    if (c.hidden) return;
    if (!this.javacLoaded && c.name.startsWith(JAVAC_PACKAGE)) {
      this.javacLoaded = true;
      this.ship();
    }
    for (const r of this.loadedByClass.get(c.name) ?? []) if (r.loader === loader) this.heat(c, r);
  }

  // m's saved code; null when a class it names is not ready yet; undefined when there is none
  take(m: JMethod): SavedJit | null | undefined {
    const id = `${this.loaderNumber(m.cls.loader)}:${m.cls.name}.${m.key}`;
    const r = this.unlinked.get(id);
    if (!r || this.off) return undefined;
    // every class is the one the code was made from, or a different one that
    // stays so for the rest of the run, or not loaded yet
    const deps = new Set<string>();
    let consts: unknown[];
    try {
      for (const [name, digest] of r.deps ?? []) {
        const loader = this.loaders[APP_LOADER];
        const c = loader ? this.vm.findLoaded(loader, name) : undefined;
        if (!c) throw UNAVAILABLE;
        if (digest === IN_JDK ? !this.isJdk(c) : !this.isProgram(c) || this.digest(c) !== digest) {
          this.unlinked.delete(id);
          this.methods.delete(id);
          this.damaged = true;
          return undefined;
        }
        deps.add(name);
      }
      if (!this.isJdk(m.cls) && !(this.isProgram(m.cls) && deps.has(m.cls.name))) return undefined;
      consts = r.constants.map((c) => this.link(c, deps));
    } catch {
      // damaged constants end up here too
      const tries = (this.tries.get(m) ?? 0) + 1;
      this.tries.set(m, tries);
      if (tries < MAX_TRIES) return null;
      this.unlinked.delete(id);
      if (r.deps) {
        // the code generated instead replaces it, or it would wait again in every run
        this.methods.delete(id);
        this.damaged = true;
      }
      return undefined;
    }
    this.unlinked.delete(id);
    if (!this.prebuilt.has(r)) {
      this.methods.delete(id);
      this.methods.set(id, r);
    }
    return { src: r.src, consts };
  }

  // m's saved code turned out to be damaged
  drop(m: JMethod) {
    this.methods.delete(`${this.loaderNumber(m.cls.loader)}:${m.cls.name}.${m.key}`);
    this.damaged = true;
  }

  // Takes code just generated for m, before it runs: its inline caches are empty.
  keep(m: JMethod, code: SavedJit, inlined: JMethod[]) {
    const loader = this.loaderNumber(m.cls.loader);
    const program = !this.isJdk(m.cls);
    // shipped code is only the JDK's, so without a cache the program's has no use
    if (this.off || loader === undefined || (program && (!this.cache || !this.isProgram(m.cls)))) return;
    const deps = new Map<string, string>();
    const name = `${m.cls.name}.${m.key}`, id = `${loader}:${name}`;
    this.unlinked.delete(id);
    let constants: Constant[];
    try {
      constants = code.consts.map((v) => this.encode(v, deps));
      // the JDK's code stays usable by every program: it depends on none
      if (program) for (const x of [m, ...inlined]) this.scan(x, deps);
      else if (deps.size) throw UNAVAILABLE;
    } catch (e) {
      if (e !== UNAVAILABLE) throw e;
      this.methods.delete(id);
      this.added.delete(id);
      return;
    }
    if (!this.methods.delete(id)) this.added.add(id);
    this.methods.set(id, { name, loader, src: code.src, constants, ...(deps.size ? { deps: [...deps] } : {}) });
  }

  // a class of the program that saved code may name or belong to
  private isProgram(c: JClass): boolean {
    return !c.hidden && c.cf !== null && c.loader !== null && this.loaderNumber(c.loader) === APP_LOADER && c.loader === this.loaders[APP_LOADER];
  }

  private digest(c: JClass): string {
    let d = this.digests.get(c);
    if (d === undefined) this.digests.set(c, (d = sha256Bytes(c.cf!.cp.bytes).slice(0, 32)));
    return d;
  }

  // Adds c and its supertypes, which fix its layout and method selection. named:
  // a class of the program refers to c by name, and may find another next time.
  private depend(c: JClass, deps: Map<string, string>, named = false) {
    while (c.component) c = c.component;
    if (c.prim) return;
    if (this.isJdk(c)) {
      if (named && this.vm.bootPackages.get(c.packageName) !== "java.base") deps.set(c.name, IN_JDK);
      return;
    }
    if (!this.isProgram(c)) throw UNAVAILABLE;
    if (deps.has(c.name)) return;
    deps.set(c.name, this.digest(c));
    if (c.superclass) this.depend(c.superclass, deps, true);
    for (const i of c.interfaces) this.depend(i, deps, true);
  }

  // Adds the classes the instructions of a method of the program name. A field
  // or method may be inherited, so the class named counts beside the one that
  // declares it.
  private scan(m: JMethod, deps: Map<string, string>) {
    if (this.isJdk(m.cls) || !m.code) return;
    this.depend(m.cls, deps);
    const c = m.code.code, cp = m.cls.cf!.cp;
    for (let pc = 0; pc < c.length; pc += insnLength(c, pc)) {
      const op = c[pc];
      // a bootstrap method may link something else in another run
      if (op === 0xba && m.cache?.[pc] !== undefined) throw UNAVAILABLE;
      const i = op === 0x12 ? c[pc + 1] : (c[pc + 1] << 8) | c[pc + 2];
      let entry: number;
      if (op >= 0xb2 && op <= 0xb9) entry = cpA(cp, i);
      else if (op === 0xbb || op === 0xbd || op === 0xc0 || op === 0xc1 || op === 0xc5) entry = i;
      else if (op === 0x12 || op === 0x13 || op === 0x14) {
        if (cpTag(cp, i) === Tag.Dynamic && m.cls.ldc[i] !== undefined) throw UNAVAILABLE;
        if (cpTag(cp, i) !== Tag.Class) continue;
        entry = i;
      } else continue;
      const name = className(cp, entry).replace(/^\[+(?:L(.*);|.)$/, "$1");
      if (!name) continue;
      const k = this.vm.findLoaded(m.cls.loader, name);
      // a class that is not loaded is of no use to the code
      if (k) this.depend(k, deps, true);
    }
  }

  private encodeClass(c: JClass, deps: Map<string, string>): Constant {
    if (c.component) return { array: this.encodeClass(c.component, deps) };
    if (c.prim) return { primitive: c.prim };
    this.depend(c, deps);
    return { class: c.name, loader: this.loaderNumber(c.loader)!, initialized: c.state === INITIALIZED };
  }

  private encode(v: unknown, deps: Map<string, string>): Constant {
    if (v instanceof JClass) return this.encodeClass(v, deps);
    if (v instanceof JMethod && v.cls.methodMap.get(v.key) === v) return { method: v.key, of: this.encodeClass(v.cls, deps) };
    if (Array.isArray(v)) {
      if (v.length === 2 && v[0] === null && v[1] === null) return { cell: null };
      if (v.length === 4 && v[0] === null && typeof v[2] === "string") return { cell: v[2] };
      if (v.every((x) => typeof x === "number")) return { numbers: v };
      if (v.every((x) => x instanceof JMethod)) return { methods: v.map((x) => this.encode(x, deps)) };
    }
    if (v instanceof JObject) {
      const data = dataOf(v);
      if (data instanceof JClass && data.mirror === v) return { mirror: this.encodeClass(data, deps) };
      if (v.cls.name === "java/lang/String") {
        const s = this.vm.jsString(v);
        if (this.vm.intern(s) === v) return { string: s };
      }
    }
    throw UNAVAILABLE;
  }

  // May create array classes and mirrors, but reads no class file and initializes
  // nothing, so no Java code runs.
  private link(c: Constant, deps: Set<string>): unknown {
    if ("class" in c) {
      const loader = this.loaders[c.loader];
      const k = loader === undefined ? undefined : this.vm.findLoaded(loader, c.class);
      if (!k || !(this.isJdk(k) || (c.loader === APP_LOADER && deps.has(c.class))) || (c.initialized && k.state !== INITIALIZED)) throw UNAVAILABLE;
      return k;
    }
    if ("primitive" in c) return this.vm.primClass(c.primitive);
    if ("array" in c) return this.vm.arrayOf(this.link(c.array, deps) as JClass);
    if ("mirror" in c) return this.vm.mirror(this.link(c.mirror, deps) as JClass);
    if ("method" in c) {
      const m = (this.link(c.of, deps) as JClass).methodMap.get(c.method);
      if (!m) throw UNAVAILABLE;
      return m;
    }
    if ("methods" in c) return c.methods.map((x) => this.link(x, deps));
    if ("string" in c) return this.vm.intern(c.string);
    if ("cell" in c) return c.cell === null ? [null, null] : [null, null, c.cell, false];
    if ("numbers" in c) return c.numbers;
    throw UNAVAILABLE;
  }

  // the code kept so far, under key, the least recently used first
  image(key: string): CodeImage {
    const classes: [string, string][] = [], index = new Map<string, number>();
    const at = (dep: [string, string]) => {
      const id = dep.join(" ");
      let i = index.get(id);
      if (i === undefined) index.set(id, (i = classes.push(dep) - 1));
      return i;
    };
    const methods = [...this.methods.values()].slice(-MAX_METHODS).map(({ deps, ...r }) => (deps ? { ...r, deps: deps.map(at) } : r));
    return classes.length ? { key, classes, methods } : { key, methods };
  }

  // saved code is only a cache: failing to keep it never fails the run
  save() {
    if (!this.cache || this.off || (!this.damaged && this.added.size < Math.max(MIN_NEW, this.stored / 20))) return;
    const image = this.image(this.key);
    try {
      this.cache.save(this.key, image);
    } catch {
      return;
    }
    this.added.clear();
    this.damaged = false;
    this.stored = image.methods.length;
  }
}
