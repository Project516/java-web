// Classes of dynamic proxies, as java.lang.reflect.ProxyGenerator makes them.
// The JDK writes them with the java.lang.classfile API, whose cold code takes
// most of the time of a program's first proxy or annotation. The JDK's own
// generator still handles interfaces whose methods clash, for which it throws.

import { ClassWriter } from "../classwriter.ts";
import type { Code } from "../classwriter.ts";
import { ACC_FINAL, ACC_PRIVATE, ACC_PUBLIC, ACC_STATIC, ACC_VARARGS, JArray, JClass, JObject, isWide } from "../runtime.ts";
import { JThread } from "../thread.ts";
import type { NativeGen } from "../thread.ts";
import { BOXES } from "./reflect.ts";
import { bytecode } from "./util.ts";
import type { Natives } from "./util.ts";

const CLASS = "java/lang/Class", OBJECT = "java/lang/Object", THROWABLE = "java/lang/Throwable", METHOD = "java/lang/reflect/Method";
const PROXY = "java/lang/reflect/Proxy", HANDLER = "java/lang/reflect/InvocationHandler", UNDECLARED = "java/lang/reflect/UndeclaredThrowableException";
const LOOKUP = "java/lang/invoke/MethodHandles$Lookup", ILLEGAL_ACCESS = "java/lang/IllegalAccessException";
const GENERATE = "java/lang/reflect/ProxyGenerator.generateProxyClass(Ljava/lang/ClassLoader;Ljava/lang/String;Ljava/util/List;I)[B";

interface ProxyMethod {
  field: string;
  name: string;
  params: JClass[];
  ret: JClass;
  exceptions: JClass[];
  // the interface the method was found through
  from: JClass;
  varargs: boolean;
}

function classesOf(t: JThread, a: JArray): JClass[] {
  return (a.a as JObject[]).map((c) => t.vm.classOf(c));
}

function describe(t: JThread, m: JObject, from: JClass): ProxyMethod {
  const get = (field: string) => t.vm.getField(m, METHOD, field);
  return {
    field: "", name: t.vm.jsString(get("name")), params: classesOf(t, get("parameterTypes")), ret: t.vm.classOf(get("returnType")),
    exceptions: classesOf(t, get("exceptionTypes")), from, varargs: (get("modifiers") & ACC_VARARGS) !== 0,
  };
}

// The methods to implement by name and parameters, or null when the return
// types of two with the same ones clash.
function* methodsOf(t: JThread, interfaces: JClass[]): NativeGen {
  const vm = t.vm, found = new Map<string, ProxyMethod[]>(), object = vm.loadBoot(OBJECT)!;
  let count = 0;
  const add = (m: ProxyMethod) => {
    const key = `${m.name}(${m.params.map((p) => p.desc).join("")})`;
    let same = found.get(key);
    if (same === undefined) found.set(key, (same = []));
    const known = same.find((x) => x.ret === m.ret);
    if (known === undefined) {
      m.field = `m${count++}`;
      same.push(m);
      return;
    }
    // only the exceptions that both declarations allow
    const both = new Set<JClass>();
    for (const [a, b] of [[m, known], [known, m]]) for (const e of a.exceptions) if (b.exceptions.some((x) => e.isAssignableTo(x))) both.add(e);
    known.exceptions = [...both];
  };
  const method = (name: string, params: JClass[], ret: string) =>
    add({ field: "", name, params, ret: ret.length === 1 ? vm.primClass(ret) : vm.loadBoot(ret)!, exceptions: [], from: object, varargs: false });
  method("hashCode", [], "I");
  method("equals", [object], "Z");
  method("toString", [], "java/lang/String");
  const getMethods = vm.loadBoot(CLASS)!.methodMap.get(`getMethods()[L${METHOD};`)!;
  for (const c of interfaces) {
    for (const m of ((yield t.call(getMethods, vm.mirror(c))) as JArray).a as JObject[]) {
      if ((vm.getField(m, METHOD, "modifiers") & ACC_STATIC) === 0) add(describe(t, m, c));
    }
  }
  for (const same of found.values()) {
    if (same.length > 1 && !same.some((m) => !m.ret.prim && same.every((x) => !x.ret.prim && m.ret.isAssignableTo(x.ret)))) return null;
  }
  return [...found.values()].flat();
}

// The exceptions that pass through a method as they are, with none a subclass
// of another. None when it declares Throwable.
function caught(t: JThread, declared: JClass[]): JClass[] {
  const throwable = t.vm.loadBoot(THROWABLE)!;
  if (declared.some((e) => throwable.isAssignableTo(e))) return [];
  let out = [t.vm.loadBoot("java/lang/Error")!, t.vm.loadBoot("java/lang/RuntimeException")!];
  for (const e of declared) {
    if (!e.isAssignableTo(throwable) || out.some((x) => e.isAssignableTo(x))) continue;
    out = out.filter((x) => !x.isAssignableTo(e));
    out.push(e);
  }
  return out;
}

function implement(t: JThread, w: ClassWriter, m: ProxyMethod) {
  const c = w.addMethod(ACC_PUBLIC | ACC_FINAL | (m.varargs ? ACC_VARARGS : 0), m.name, `(${m.params.map((p) => p.desc).join("")})${m.ret.desc}`);
  c.exceptions = m.exceptions.map((e) => e.name);
  c.maxStack = 9;
  const start = c.label(), end = c.label(), all = c.label();
  c.bind(start).load("L", 0).getfield(PROXY, "h", `L${HANDLER};`).load("L", 0).getstatic(w.name, m.field, `L${METHOD};`);
  if (m.params.length === 0) c.op(0x01);
  else {
    c.iconst(m.params.length).anewarray(OBJECT);
    let slot = 1;
    m.params.forEach((p, i) => {
      c.op(0x59).iconst(i).load(p.desc, slot);
      if (p.prim) c.invokestatic(BOXES[p.prim], "valueOf", `(${p.prim})L${BOXES[p.prim]};`);
      c.op(0x53);
      slot += isWide(p.desc) ? 2 : 1;
    });
  }
  c.invokeinterface(HANDLER, "invoke", `(Ljava/lang/Object;L${METHOD};[Ljava/lang/Object;)Ljava/lang/Object;`);
  if (m.ret.prim === "V") c.op(0x57);
  else if (m.ret.prim) c.checkcast(BOXES[m.ret.prim]).invokevirtual(BOXES[m.ret.prim], `${m.ret.javaName}Value`, `()${m.ret.prim}`);
  else c.checkcast(m.ret.name);
  c.ret(m.ret.desc);
  const through = caught(t, m.exceptions);
  if (through.length === 0) return;
  c.bind(end);
  for (const e of through) c.protect(start, end, end, e.name);
  c.op(0xbf).bind(all).protect(start, end, all, null);
  c.anew(UNDECLARED).op(0x5a, 0x5f).invokespecial(UNDECLARED, "<init>", `(L${THROWABLE};)V`).op(0xbf);
}

// The class as Class.forName finds it, without initializing it.
function pushClass(c: Code, type: JClass) {
  if (type.name === OBJECT) c.ldc(c.w.cls(OBJECT));
  else c.ldcString(type.javaName).op(0x03).load("L", 0).invokestatic(CLASS, "forName", "(Ljava/lang/String;ZLjava/lang/ClassLoader;)Ljava/lang/Class;");
}

function initializer(w: ClassWriter, methods: ProxyMethod[]) {
  const c = w.addMethod(ACC_STATIC, "<clinit>", "()V"), start = c.label(), end = c.label(), noClass = c.label();
  c.maxStack = 9;
  c.ldc(w.cls(w.name)).invokevirtual(CLASS, "getClassLoader", "()Ljava/lang/ClassLoader;").store("L", 0).bind(start);
  for (const m of methods) {
    pushClass(c, m.from);
    c.ldcString(m.name).iconst(m.params.length).anewarray(CLASS);
    m.params.forEach((p, i) => {
      c.op(0x59).iconst(i);
      if (p.prim) c.getstatic(BOXES[p.prim], "TYPE", "Ljava/lang/Class;");
      else pushClass(c, p);
      c.op(0x53);
    });
    c.invokevirtual(CLASS, "getMethod", `(Ljava/lang/String;[Ljava/lang/Class;)L${METHOD};`).putstatic(w.name, m.field, `L${METHOD};`);
  }
  c.op(0xb1).bind(end);
  const rethrow = (error: string) =>
    c.anew(error).op(0x5a, 0x5f).invokevirtual(THROWABLE, "getMessage", "()Ljava/lang/String;").invokespecial(error, "<init>", "(Ljava/lang/String;)V").op(0xbf);
  c.protect(start, end, end, "java/lang/NoSuchMethodException");
  rethrow("java/lang/NoSuchMethodError").bind(noClass).protect(start, end, noClass, "java/lang/ClassNotFoundException");
  rethrow("java/lang/NoClassDefFoundError");
}

// Proxy.lookup: a lookup in the class, for Proxy itself
function lookupAccessor(w: ClassWriter) {
  const c = w.addMethod(ACC_PRIVATE | ACC_STATIC, "proxyClassLookup", `(L${LOOKUP};)L${LOOKUP};`), fail = c.label();
  c.exceptions = [ILLEGAL_ACCESS];
  c.load("L", 0).invokevirtual(LOOKUP, "lookupClass", "()Ljava/lang/Class;").ldc(w.cls(PROXY)).jump(0xa6, fail);
  c.load("L", 0).invokevirtual(LOOKUP, "hasFullPrivilegeAccess", "()Z").jump(0x99, fail);
  c.invokestatic("java/lang/invoke/MethodHandles", "lookup", `()L${LOOKUP};`).op(0xb0).bind(fail);
  c.anew(ILLEGAL_ACCESS).op(0x59).load("L", 0).invokevirtual(LOOKUP, "toString", "()Ljava/lang/String;");
  c.invokespecial(ILLEGAL_ACCESS, "<init>", "(Ljava/lang/String;)V").op(0xbf);
}

function* generate(t: JThread, args: any[]): NativeGen {
  const vm = t.vm, [, name, list, access] = args;
  const interfaces = classesOf(t, yield t.callVirtual(list, "toArray", "()[Ljava/lang/Object;"));
  const methods: ProxyMethod[] | null = vm.props.has("jdk.proxy.ProxyGenerator.saveGeneratedFiles") ? null : yield* methodsOf(t, interfaces);
  if (methods === null) return yield* bytecode(t, GENERATE, args);
  const w = new ClassWriter(access, vm.jsString(name).replace(/\./g, "/"), PROXY, interfaces.map((c) => c.name));
  const c = w.addMethod(ACC_PUBLIC, "<init>", `(L${HANDLER};)V`);
  c.load("L", 0).load("L", 1).invokespecial(PROXY, "<init>", `(L${HANDLER};)V`).op(0xb1);
  for (const m of methods) {
    w.addField(ACC_PRIVATE | ACC_STATIC | ACC_FINAL, m.field, `L${METHOD};`);
    implement(t, w, m);
  }
  initializer(w, methods);
  lookupAccessor(w);
  const bytes = w.toBytes(), array = vm.newArray(vm.primClass("B"), bytes.length);
  (array.a as Int8Array).set(bytes);
  return array;
}

export const intrinsics: Natives = {
  [GENERATE]: (t, args) => generate(t, args),
};
