// Saved code: the JS the JIT generated for the JDK's own methods, kept between
// runs so that the next one skips their warm-up and the code generation.
// Generated code depends on field layouts and inlined bodies that its constants
// do not name, so only code that names nothing but the JDK is kept: the key
// holds the build, which fixes the JDK's classes and the code generator.
// The build also ships such code for javac, made by compiling some sources, so
// that a first run has it. It is loaded with the first class of the compiler.

import { INITIALIZED, JClass, JMethod, JObject, dataOf } from "./runtime.ts";
import { SAVED_HOT } from "./jit.ts";
import type { SavedJit } from "./jit.ts";
import { MAX_METHODS } from "./profile.ts";
import type { JVM } from "./jvm.ts";

// a save rewrites every method, so it waits for this many new ones, and 5% more
const MIN_NEW = 32;
// times a method's saved code finds a class not ready before it is given up
const MAX_TRIES = 4;
const JAVAC_PACKAGE = "com/sun/tools/javac/";

const BOOT_LOADER = 0;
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
}

export interface CodeImage { key: string; methods: SavedMethod[] }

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
  return image.methods.filter((r) => typeof r?.name === "string" && typeof r.loader === "number" && typeof r.src === "string" && Array.isArray(r.constants));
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
    if (!r || this.off || !this.isJdk(m.cls)) return undefined;
    let consts: unknown[];
    try {
      consts = r.constants.map((c) => this.link(c));
    } catch {
      // damaged constants end up here too
      const tries = (this.tries.get(m) ?? 0) + 1;
      this.tries.set(m, tries);
      if (tries < MAX_TRIES) return null;
      this.unlinked.delete(id);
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
  keep(m: JMethod, code: SavedJit) {
    if (this.off || !this.isJdk(m.cls)) return;
    const loader = this.loaderNumber(m.cls.loader)!;
    const name = `${m.cls.name}.${m.key}`, id = `${loader}:${name}`;
    this.unlinked.delete(id);
    let constants: Constant[];
    try {
      constants = code.consts.map((v) => this.encode(v));
    } catch (e) {
      if (e !== UNAVAILABLE) throw e;
      this.methods.delete(id);
      this.added.delete(id);
      return;
    }
    if (!this.methods.delete(id)) this.added.add(id);
    this.methods.set(id, { name, loader, src: code.src, constants });
  }

  private encodeClass(c: JClass): Constant {
    if (c.component) return { array: this.encodeClass(c.component) };
    if (c.prim) return { primitive: c.prim };
    if (!this.isJdk(c)) throw UNAVAILABLE;
    return { class: c.name, loader: this.loaderNumber(c.loader)!, initialized: c.state === INITIALIZED };
  }

  private encode(v: unknown): Constant {
    if (v instanceof JClass) return this.encodeClass(v);
    if (v instanceof JMethod && v.cls.methodMap.get(v.key) === v) return { method: v.key, of: this.encodeClass(v.cls) };
    if (Array.isArray(v)) {
      if (v.length === 2 && v[0] === null && v[1] === null) return { cell: null };
      if (v.length === 4 && v[0] === null && typeof v[2] === "string") return { cell: v[2] };
      if (v.every((x) => typeof x === "number")) return { numbers: v };
      if (v.every((x) => x instanceof JMethod)) return { methods: v.map((x) => this.encode(x)) };
    }
    if (v instanceof JObject) {
      const data = dataOf(v);
      if (data instanceof JClass && data.mirror === v) return { mirror: this.encodeClass(data) };
      if (v.cls.name === "java/lang/String") {
        const s = this.vm.jsString(v);
        if (this.vm.intern(s) === v) return { string: s };
      }
    }
    throw UNAVAILABLE;
  }

  // May create array classes and mirrors, but reads no class file and initializes
  // nothing, so no Java code runs.
  private link(c: Constant): unknown {
    if ("class" in c) {
      const loader = this.loaders[c.loader];
      const k = loader === undefined ? undefined : this.vm.findLoaded(loader, c.class);
      if (!k || !this.isJdk(k) || (c.initialized && k.state !== INITIALIZED)) throw UNAVAILABLE;
      return k;
    }
    if ("primitive" in c) return this.vm.primClass(c.primitive);
    if ("array" in c) return this.vm.arrayOf(this.link(c.array) as JClass);
    if ("mirror" in c) return this.vm.mirror(this.link(c.mirror) as JClass);
    if ("method" in c) {
      const m = (this.link(c.of) as JClass).methodMap.get(c.method);
      if (!m) throw UNAVAILABLE;
      return m;
    }
    if ("methods" in c) return c.methods.map((x) => this.link(x));
    if ("string" in c) return this.vm.intern(c.string);
    if ("cell" in c) return c.cell === null ? [null, null] : [null, null, c.cell, false];
    if ("numbers" in c) return c.numbers;
    throw UNAVAILABLE;
  }

  // the code kept so far, under key, the least recently used first
  image(key: string): CodeImage {
    return { key, methods: [...this.methods.values()].slice(-MAX_METHODS) };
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
