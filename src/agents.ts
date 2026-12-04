// Java agents (-javaagent and Launcher-Agent-Class): the JDK's own InstrumentationImpl runs
// premain or agentmain, and the class file transformers agents register see each class a Java
// class loader defines. Classes the boot loader defines are not transformed, and classes
// cannot be redefined or retransformed.

import { parseClass } from "./classfile.ts";
import { INITIALIZED, JArray, JClass, JObject } from "./runtime.ts";
import type { JMethod } from "./runtime.ts";
import { JavaThrow, PendingThrow } from "./thread.ts";
import type { JThread, NativeGen } from "./thread.ts";
import type { JVM } from "./jvm.ts";
import type { Natives } from "./natives/util.ts";

// a -javaagent option: the jar as given, where it is in the VM's file system, and the options
export interface JavaAgent {
  name: string;
  jar: string;
  options: string | null;
}

// <jar>[=<options>], with the jar found at toVfs(jar)
export function parseJavaAgent(spec: string, toVfs: (p: string) => string = (p) => p): JavaAgent {
  const eq = spec.indexOf("=");
  const name = eq < 0 ? spec : spec.slice(0, eq);
  return { name, jar: toVfs(name), options: eq < 0 ? null : spec.slice(eq + 1) };
}

// The VM's agents: each one's InstrumentationImpl, the ones with transformers, and the class
// loaders seen defining classes since the first agent started (for getAllLoadedClasses).
export interface Instrumentation {
  jars: Map<bigint, string>;
  active: JObject[];
  loaders: Set<WeakRef<JObject>>;
  seen: WeakSet<JObject>;
}

const IMPL = "sun/instrument/InstrumentationImpl";
const enc = new TextEncoder();

function instrumentation(vm: JVM): Instrumentation {
  return vm.instrumentation ??= { jars: new Map(), active: [], loaders: new Set(), seen: new WeakSet() };
}

function method(c: JClass, key: string): JMethod {
  return c.methodMap.get(key) ?? c.findMethod(key)!;
}

// The main attributes of a jar's manifest, by name; null when the jar or its manifest cannot be read.
function* manifest(vm: JVM, t: JThread, jar: string, names: string[]): NativeGen {
  const jarFile = vm.loadBootOrFail("java/util/jar/JarFile");
  let jf: JObject | null = null;
  try {
    if (jarFile.state !== INITIALIZED) yield* vm.initGen(t, jarFile);
    const opened = vm.newObject(jarFile);
    yield t.call(method(jarFile, "<init>(Ljava/lang/String;)V"), opened, vm.str(jar));
    jf = opened;
    const mf = yield t.callVirtual(opened, "getManifest", "()Ljava/util/jar/Manifest;");
    if (!mf) return null;
    const attrs = yield t.callVirtual(mf, "getMainAttributes", "()Ljava/util/jar/Attributes;");
    const values: (string | null)[] = [];
    for (const n of names) {
      const v = yield t.callVirtual(attrs, "getValue", "(Ljava/lang/String;)Ljava/lang/String;", vm.str(n));
      values.push(v === null ? null : vm.jsString(v));
    }
    return values;
  } catch (e) {
    if (e instanceof JavaThrow) return null;
    throw e;
  } finally {
    if (jf) {
      try {
        yield t.callVirtual(jf, "close", "()V");
      } catch (e) {
        if (!(e instanceof JavaThrow)) throw e;
      }
    }
  }
}

// Creates the jar's InstrumentationImpl and calls starter (loadClassAndCallPremain or
// loadClassAndCallAgentmain) with the agent class and options. A -javaagent jar goes after the
// class path first.
function* start(vm: JVM, t: JThread, jar: string, agentClass: string, options: string | null, starter: string): NativeGen {
  if (starter === "loadClassAndCallPremain") {
    const loaders = vm.loadBootOrFail("java/lang/ClassLoader");
    const system = yield t.call(method(loaders, "getSystemClassLoader()Ljava/lang/ClassLoader;"));
    yield t.callVirtual(system, "appendToClassPathForInstrumentation", "(Ljava/lang/String;)V", vm.str(jar));
  }
  const impl = vm.loadBootOrFail(IMPL);
  if (impl.state !== INITIALIZED) yield* vm.initGen(t, impl);
  const st = instrumentation(vm);
  const id = BigInt(st.jars.size + 1);
  st.jars.set(id, jar);
  const inst = vm.newObject(impl);
  // no redefinition, no native method prefixes, and no warning: the agent was not attached late
  yield t.call(method(impl, "<init>(JZZZ)V"), inst, id, 0, 0, 0);
  yield t.call(method(impl, `${starter}(Ljava/lang/String;Ljava/lang/String;)V`), inst, vm.str(agentClass), options === null ? null : vm.str(options));
}

// Runs the -javaagent agents in order, as HotSpot does at VM start. On a failure the VM halts
// with HotSpot's message and status.
export function* startJavaAgents(vm: JVM, t: JThread, agents: JavaAgent[]): NativeGen {
  for (const a of agents) {
    const attrs = yield* manifest(vm, t, a.jar, ["Premain-Class"]);
    const problem = attrs === null ? `Error opening zip file or JAR manifest missing : ${a.name}`
      : attrs[0] === null ? `Failed to find Premain-Class manifest attribute in ${a.name}` : null;
    if (problem) {
      // the agent's message goes to stderr, the VM's to stdout, as HotSpot writes them
      vm.opts.stderr(enc.encode(`${problem}\n`));
      vm.opts.stdout(enc.encode("Error occurred during initialization of VM\nagent library failed Agent_OnLoad: instrument\n"));
      vm.halt(1);
      return;
    }
    try {
      yield* start(vm, t, a.jar, attrs![0]!, a.options, "loadClassAndCallPremain");
    } catch (e) {
      if (!(e instanceof JavaThrow)) throw e;
      try {
        yield t.callVirtual(t.obj!, "dispatchUncaughtException", "(Ljava/lang/Throwable;)V", e.obj);
      } catch {
        // nothing left to report to
      }
      // HotSpot aborts here (status 134, SIGABRT)
      vm.opts.stdout(enc.encode("FATAL ERROR in native method: processing of -javaagent failed, processJavaStart failed\n"));
      vm.halt(134);
      return;
    }
  }
}

// The class file a Java class loader defines, after each agent's transformers in turn. Hidden
// classes are not passed to transformers, as on HotSpot.
export function* transformClass(vm: JVM, t: JThread, loader: JObject | null, bytes: Uint8Array, expected: string | null, pd: JObject | null): NativeGen {
  const st = vm.instrumentation!;
  if (loader && !st.seen.has(loader)) {
    st.seen.add(loader);
    st.loaders.add(new WeakRef(loader));
  }
  let name: string;
  try {
    name = expected ?? parseClass(bytes, vm.opts.enablePreview).name;
  } catch {
    // a malformed class fails in defineClass, not here
    return bytes;
  }
  const slash = name.lastIndexOf("/");
  const pkg = slash < 0 ? "" : name.slice(0, slash);
  // null for an unnamed module, which InstrumentationImpl.transform puts in
  const module = loader === null ? vm.bootModulePackages.get(pkg) ?? null : vm.loaderData(loader).modules.get(pkg) ?? null;
  const impl = vm.loadBootOrFail(IMPL);
  const transform = method(impl, "transform(Ljava/lang/Module;Ljava/lang/ClassLoader;Ljava/lang/String;Ljava/lang/Class;Ljava/security/ProtectionDomain;[BZ)[B");
  let buf = new JArray(vm.primArrayClass("B"), new Int8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
  let changed = false;
  for (const inst of [...st.active]) {
    const r: JArray | null = yield t.call(transform, inst, module, loader, vm.str(name), null, pd, buf, 0);
    if (r) {
      buf = r;
      changed = true;
    }
  }
  if (!changed) return bytes;
  const a = buf.a as Int8Array;
  return new Uint8Array(a.buffer, a.byteOffset, a.length).slice();
}

// the classes a loader has loaded or was asked to load, without primitive types
function classesOf(vm: JVM, loader: JObject | null): JClass[] {
  return [...vm.loaderClasses(loader).values()].filter((c) => !c.prim);
}

const unsupported = (what: string) => new PendingThrow("java/lang/UnsupportedOperationException", `${what} is not supported in this VM`);

export const natives: Natives = {
  [`${IMPL}.jarFile(J)Ljava/lang/String;`]: (t, [, id]) => {
    const jar = t.vm.instrumentation?.jars.get(id);
    return jar === undefined ? null : t.vm.str(jar);
  },
  [`${IMPL}.isModifiableClass0(JLjava/lang/Class;)Z`]: () => 0,
  [`${IMPL}.isRetransformClassesSupported0(J)Z`]: () => 0,
  [`${IMPL}.setHasTransformers(JZ)V`]: (t, [self, , has]) => {
    const st = instrumentation(t.vm);
    st.active = st.active.filter((i) => i !== self);
    if (has) st.active.push(self);
  },
  [`${IMPL}.setHasRetransformableTransformers(JZ)V`]: () => undefined,
  [`${IMPL}.retransformClasses0(J[Ljava/lang/Class;)V`]: () => {
    throw unsupported("retransformClasses");
  },
  [`${IMPL}.redefineClasses0(J[Ljava/lang/instrument/ClassDefinition;)V`]: () => {
    throw unsupported("redefineClasses");
  },
  [`${IMPL}.getAllLoadedClasses0(J)[Ljava/lang/Class;`]: (t) => {
    const vm = t.vm;
    const all = new Set<JClass>(classesOf(vm, null));
    for (const ref of vm.instrumentation?.loaders ?? []) {
      const l = ref.deref();
      if (l) for (const c of classesOf(vm, l)) all.add(c);
    }
    return vm.newObjectArray("java/lang/Class", [...all].map((c) => vm.mirror(c)));
  },
  [`${IMPL}.getInitiatedClasses0(JLjava/lang/ClassLoader;)[Ljava/lang/Class;`]: (t, [, , loader]) =>
    t.vm.newObjectArray("java/lang/Class", classesOf(t.vm, loader).map((c) => t.vm.mirror(c))),
  // a 64-bit VM's sizes with compressed class pointers: a 12-byte header (16 for an array) and 8-byte alignment
  [`${IMPL}.getObjectSize0(JLjava/lang/Object;)J`]: (_t, [, , o]) => {
    if (o instanceof JArray) {
      const e = o.cls.component!.prim;
      const each = e === "J" || e === "D" ? 8 : e === "I" || e === "F" ? 4 : e === "S" || e === "C" ? 2 : e ? 1 : 4;
      return BigInt((16 + o.a.length * each + 7) & ~7);
    }
    let size = 12;
    for (let c: JClass | null = o.cls; c; c = c.superclass) {
      for (const f of c.fields) {
        if (f.isStatic) continue;
        const d = f.desc[0];
        size += d === "J" || d === "D" ? 8 : d === "I" || d === "F" || d === "L" || d === "[" ? 4 : d === "S" || d === "C" ? 2 : 1;
      }
    }
    return BigInt((size + 7) & ~7);
  },
  [`${IMPL}.appendToClassLoaderSearch0(JLjava/lang/String;Z)V`]: function* (t, [, , jar, bootLoader]): NativeGen {
    if (bootLoader) throw unsupported("appendToBootstrapClassLoaderSearch");
    const loaders = t.vm.loadBootOrFail("java/lang/ClassLoader");
    const system = yield t.call(method(loaders, "getSystemClassLoader()Ljava/lang/ClassLoader;"));
    yield t.callVirtual(system, "appendToClassPathForInstrumentation", "(Ljava/lang/String;)V", jar);
  },
  [`${IMPL}.setNativeMethodPrefixes(J[Ljava/lang/String;Z)V`]: () => undefined,
  // the Launcher-Agent-Class of an executable jar, which the launcher starts before main
  [`${IMPL}.loadAgent0(Ljava/lang/String;)V`]: function* (t, [path]): NativeGen {
    const vm = t.vm;
    const jar = vm.jsString(path);
    const attrs = yield* manifest(vm, t, jar, ["Launcher-Agent-Class"]);
    if (!attrs || !attrs[0]) throw new PendingThrow("java/lang/InternalError", `Launcher-Agent-Class not found in ${jar}`);
    yield* start(vm, t, jar, attrs[0], null, "loadClassAndCallAgentmain");
  },
};
