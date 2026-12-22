// Bytecode of lambda forms, as java.lang.invoke.InvokerBytecodeGenerator makes
// it. The JDK writes these classes with the java.lang.classfile API, which
// takes milliseconds for each while its code is cold, and the first use of a
// method handle or VarHandle needs several. The JDK's generator still makes
// the forms with a loop or a table switch, and all of them when a property of
// java.lang.invoke.MethodHandle is set.

import { ClassWriter } from "../classwriter.ts";
import type { Code } from "../classwriter.ts";
import { ACC_FINAL, ACC_PRIVATE, ACC_PUBLIC, ACC_STATIC, ACC_SUPER, JClass, JField, JMethod, JObject, dataOf, readField } from "../runtime.ts";
import type { JArray } from "../runtime.ts";
import { JThread } from "../thread.ts";
import type { NativeGen } from "../thread.ts";
import type { JVM } from "../jvm.ts";
import { REF_getField, REF_invokeInterface, REF_invokeStatic, staticMember, typeDescriptor } from "./invoke.ts";
import { bytecode } from "./util.ts";
import type { Natives } from "./util.ts";

const I = "java/lang/invoke/", FORM = I + "LambdaForm", MH = I + "MethodHandle", TYPE = I + "MethodType";
const NAME = FORM + "$Name", FUNCTION = FORM + "$NamedFunction", INTRINSIC = I + "MethodHandleImpl$IntrinsicMethodHandle";
const GENERATOR = I + "InvokerBytecodeGenerator", OBJ = "Ljava/lang/Object;";
const LOOKUP = `lookupPregenerated(L${FORM};L${TYPE};)L${I}MemberName;`;
const GENERATE = `${GENERATOR}.generateCustomizedCode(L${FORM};L${TYPE};)L${I}MemberName;`;

const FORM_ANNOTATIONS = ["Ljdk/internal/vm/annotation/Hidden;", `L${FORM}$Compiled;`];

// a form the JDK's generator makes
class Unsupported extends Error {}

interface MethodType { params: JClass[]; ret: JClass }

class Name {
  readonly index: number;
  // L, I, J, F, D or V
  readonly kind: string;
  readonly args: (Name | JObject | null)[] = [];
  // of a name that is not a parameter
  type: MethodType | null = null;
  handle: JObject | null = null;
  member: JMethod | JField | null = null;
  refKind = 0;
  intrinsic = "NONE";
  uses = 0;
  slot = 0;
  // the class the value is known to have
  known: JClass | null = null;
  constructor(index: number, kind: string) {
    this.index = index;
    this.kind = kind;
  }
}

function methodType(vm: JVM, type: JObject): MethodType {
  return {
    params: ((vm.getField(type, TYPE, "ptypes") as JArray).a as JObject[]).map((p) => vm.classOf(p)),
    ret: vm.classOf(vm.getField(type, TYPE, "rtype")),
  };
}

// The member of a MemberName, which the JDK leaves unresolved in some forms.
function memberOf(t: JThread, member: JObject): JMethod | JField | null {
  const known = dataOf(member), M = I + "MemberName";
  if (known?.m ?? known?.f) return known.m ?? known.f;
  const resolved = t.vm.getField(member, M, "method") as JObject | null;
  if (resolved !== null && dataOf(resolved) !== undefined) return dataOf(resolved);
  const name = t.vm.getField(member, M, "name"), type = t.vm.getField(member, M, "type") as JObject | null;
  if (name === null || type === null || type.cls.name !== TYPE) return null;
  return t.vm.resolveMethod(t.vm.classOf(t.vm.getField(member, M, "clazz")), t.vm.jsString(name), typeDescriptor(t, type));
}

// The names of a form with what the generator needs to know about each.
function* readNames(t: JThread, form: JObject): NativeGen {
  const vm = t.vm, arity = vm.getField(form, FORM, "arity") as number;
  const objects = (vm.getField(form, FORM, "names") as JArray).a as JObject[];
  const names = objects.map((o, i) => {
    const kind = vm.getField(vm.getField(o, NAME, "type"), FORM + "$BasicType", "btChar") as number;
    return new Name(i, String.fromCharCode(kind));
  });
  const byObject = new Map(objects.map((o, i) => [o, names[i]]));
  const functions = vm.loadBoot(FUNCTION)!;
  for (let i = arity; i < names.length; i++) {
    const name = names[i], f = vm.getField(objects[i], NAME, "function") as JObject;
    for (const a of (vm.getField(objects[i], NAME, "arguments") as JArray).a as (JObject | null)[]) {
      const used = a === null ? undefined : byObject.get(a);
      if (used !== undefined) used.uses++;
      name.args.push(used ?? a);
    }
    name.type = methodType(vm, vm.getField(f, FUNCTION, "type") ?? (yield t.call(functions.methodMap.get(`methodType()L${TYPE};`)!, f)));
    name.handle = vm.getField(f, FUNCTION, "resolvedHandle");
    if (name.handle?.cls.name === INTRINSIC) {
      name.intrinsic = vm.jsString(vm.getField(vm.getField(name.handle, INTRINSIC, "intrinsicName"), "java/lang/Enum", "name"));
    }
    const member = vm.getField(f, FUNCTION, "member") as JObject | null;
    if (member !== null) {
      name.refKind = ((vm.getField(member, I + "MemberName", "flags") as number) >>> 24) & 0xf;
      name.member = memberOf(t, member);
    }
    if (name.handle === null && !invocable(vm, name.member)) {
      name.handle = yield t.call(functions.methodMap.get(`resolvedHandle()L${MH};`)!, f);
    }
  }
  const result = vm.getField(form, FORM, "result") as number;
  if (result >= 0) names[result].uses++;
  return names;
}

// ---- what generated code may name (isStaticallyInvocable, isStaticallyNameable)

function subclassOfHandle(vm: JVM, c: JClass) {
  return c.isSubclassOf(vm.loadBoot(MH)!);
}

function nameable(vm: JVM, c: JClass): boolean {
  if (c.name === "java/lang/Object" || subclassOfHandle(vm, c)) return true;
  while (c.component) c = c.component;
  if (c.prim) return true;
  if (c.hidden || c.loader !== null) return false;
  if (c.packageName === "java/lang/invoke") return true;
  return (c.access & ACC_PUBLIC) !== 0 && ["java/lang", "java/util", "jdk/internal/misc"].includes(c.packageName);
}

function nameableDesc(vm: JVM, desc: string): boolean {
  const d = desc.replace(/^\[+/, "");
  if (d.length === 1) return true;
  const c = vm.loadBoot(d.slice(1, -1));
  return c !== null && nameable(vm, c);
}

function invocable(vm: JVM, member: JMethod | JField | null): member is JMethod | JField {
  if (member === null || member.name === "<init>") return false;
  const c = member.cls, isPrivate = (member.access & ACC_PRIVATE) !== 0;
  if (!isPrivate && subclassOfHandle(vm, c)) return true;
  if (c.component || c.prim || c.loader !== null || c.hidden || c.cf!.attrs.has("EnclosingMethod")) return false;
  const types = member instanceof JMethod ? [...member.params, member.ret] : [member.desc];
  if (!types.every((d) => nameableDesc(vm, d))) return false;
  return (!isPrivate && c.packageName === "java/lang/invoke") || ((member.access & ACC_PUBLIC) !== 0 && nameable(vm, c));
}

// ---- the generator ---------------------------------------------------------

function basic(c: JClass): string {
  if (!c.prim) return OBJ;
  return "ZBCS".includes(c.prim) ? "I" : c.prim;
}

function basicDesc(params: JClass[], ret: JClass) {
  return `(${params.map(basic).join("")})${basic(ret)}`;
}

const SLOTS: Record<string, number> = { L: 1, I: 1, J: 2, F: 1, D: 2, V: 0 };
const ARRAY_LOAD: Record<string, number> = { I: 0x2e, J: 0x2f, F: 0x30, D: 0x31, Z: 0x33, B: 0x33, C: 0x34, S: 0x35 };
const STORE_AFTER_LOAD = 0x21;
const LONGEST_STRING = 0xffff / 3;

class Generator {
  // the objects the code refers to, in static fields
  readonly constants: JObject[] = [];
  private vm: JVM;
  private names: Name[];
  private w: ClassWriter;
  private c: Code;
  private locals = 0;

  constructor(vm: JVM, names: Name[], w: ClassWriter, c: Code) {
    this.vm = vm;
    this.names = names;
    this.w = w;
    this.c = c;
    let widest = 0;
    for (const n of names) {
      n.slot = this.local(n.kind);
      let slots = 0;
      for (const p of n.type?.params ?? []) slots += SLOTS[basic(p)[0]];
      widest = Math.max(widest, slots);
    }
    c.maxStack = widest + 8;
  }

  private local(kind: string) {
    const at = this.locals;
    this.c.maxLocals = this.locals += SLOTS[kind];
    return at;
  }

  form(arity: number, customized: JObject | null, result: number, ret: JClass) {
    const { c, names } = this;
    // the handle the form is customized for is a constant
    if (customized !== null) {
      this.constant(customized);
      c.store("L", 0);
    }
    let onStack: Name | null = null;
    for (let i = arity; i < names.length; i++) {
      if (onStack !== null && onStack.kind !== "V") c.store(onStack.kind, onStack.slot);
      const name = onStack = names[i];
      switch (name.intrinsic) {
        case "NONE": this.call(name); break;
        case "IDENTITY": this.pushAll(name, 0); break;
        case "ARRAY_LOAD": case "ARRAY_STORE": case "ARRAY_LENGTH": this.arrayAccess(name); break;
        case "SELECT_ALTERNATIVE": onStack = this.selectAlternative(name, names[++i]); break;
        case "GUARD_WITH_CATCH": onStack = this.guardWithCatch(name, names[i + 1], names[i += 2]); break;
        case "TRY_FINALLY": onStack = this.tryFinally(name, names[i + 1], names[i += 2]); break;
        default: throw new Unsupported(name.intrinsic);
      }
    }
    if (result < 0) {
      c.op(0xb1);
      return;
    }
    const value = names[result];
    if (value !== onStack) c.load(value.kind, value.slot);
    this.convert(value.kind, ret, value);
    c.ret(value.kind);
  }

  private constant(o: JObject) {
    this.c.getstatic(this.w.name, `_D_${this.constants.length}`, OBJ);
    this.constants.push(o);
  }

  private pushAll(name: Name, start: number) {
    for (let i = start; i < name.args.length; i++) this.push(name, i);
  }

  private push(name: Name, i: number) {
    const arg = name.args[i], type = name.type!.params[i], { c, vm, w } = this;
    if (arg instanceof Name) {
      c.load(arg.kind, arg.slot);
      this.convert(arg.kind, type, arg);
    } else if (!type.prim) {
      if (arg === null) c.op(0x01);
      else if (arg.cls.name === "java/lang/String") {
        const s = vm.jsString(arg);
        if (s.length > LONGEST_STRING) throw new Unsupported("long string");
        c.ldcString(s);
      } else {
        this.constant(arg);
        if (!arg.cls.isAssignableTo(type) && !type.isInterface) this.cast(type);
      }
    } else {
      switch (arg?.cls.name) {
        case "java/lang/Integer": c.iconst(readField(arg, 0)); break;
        case "java/lang/Float": c.ldc(w.float(readField(arg, 0))); break;
        case "java/lang/Long": c.u2op(0x14, w.long(readField(arg, 0))); break;
        case "java/lang/Double": c.u2op(0x14, w.double(readField(arg, 0))); break;
        default: throw new Unsupported("constant");
      }
    }
  }

  // a value of a basic type as one of class type
  private convert(kind: string, type: JClass, name: Name) {
    if (kind === "I") {
      switch (type.prim) {
        case "Z": this.c.op(0x04, 0x7e); break;
        case "B": this.c.op(0x91); break;
        case "C": this.c.op(0x92); break;
        case "S": this.c.op(0x93); break;
      }
    } else if (kind === "L" && !type.isInterface && type.name !== "java/lang/Object") {
      if (name.known?.isAssignableTo(type)) return;
      this.learn(name, type);
      this.cast(type);
    }
  }

  private learn(name: Name, type: JClass) {
    if (name.uses > 1 && (name.known === null || type.isAssignableTo(name.known))) name.known = type;
  }

  private cast(type: JClass) {
    const { c, vm } = this;
    if (nameable(vm, type)) c.checkcast(type.name);
    else {
      this.constant(vm.mirror(type));
      c.op(0x5f).invokevirtual("java/lang/Class", "cast", `(${OBJ})${OBJ}`);
    }
  }

  private call(name: Name) {
    const { c, vm } = this, { member, refKind } = name;
    if (!invocable(vm, member)) {
      if (name.handle === null) throw new Unsupported("unresolved");
      this.constant(name.handle);
      this.pushAll(name, 0);
      c.invokevirtual(MH, "invokeBasic", basicDesc(name.type!.params, name.type!.ret));
      return;
    }
    this.pushAll(name, 0);
    const owner = member.cls.name;
    if (member instanceof JField) c.u2op([0xb4, 0xb2, 0xb5, 0xb3][refKind - REF_getField], this.w.field(owner, member.name, member.desc));
    else if (refKind === REF_invokeStatic) c.invokestatic(owner, member.name, member.desc, member.cls.isInterface);
    else if (refKind === REF_invokeInterface) c.invokeinterface(owner, member.name, member.desc);
    else c.invokevirtual(owner, member.name, member.desc);
    const { ret } = name.type!;
    if (name.kind === "L" && !ret.isInterface && ret.name !== "java/lang/Object") this.learn(name, ret);
  }

  private arrayAccess(name: Name) {
    this.pushAll(name, 0);
    if (name.intrinsic === "ARRAY_LENGTH") this.c.op(0xbe);
    else {
      const element = name.type!.params[0].component!.prim;
      const load = element ? ARRAY_LOAD[element] : 0x32;
      this.c.op(name.intrinsic === "ARRAY_LOAD" ? load : load + STORE_AFTER_LOAD);
    }
  }

  // Runs one branch, and then goes on knowing what was known before both.
  private branch(emit: () => void) {
    const known = this.names.map((n) => n.known);
    emit();
    this.names.forEach((n, i) => (n.known = known[i]));
  }

  // t1 = selectAlternative(test, target, fallback); t2 = t1.invokeBasic(...)
  private selectAlternative(select: Name, invoke: Name): Name {
    const { c } = this, fallback = c.label(), done = c.label();
    this.push(select, 0);
    c.jump(0x99, fallback);
    [1, 2].forEach((i) => this.branch(() => {
      if (i === 2) c.bind(fallback);
      this.push(select, i);
      c.store("L", select.slot);
      this.call(invoke);
      if (i === 1) c.jump(0xa7, done);
    }));
    c.bind(done);
    return invoke;
  }

  // Three names each: the handle that collects the arguments, the idiom's
  // invoker, and the one that unboxes its result. The code calls the handles
  // the invoker gets on the arguments themselves.
  private guarded(args: Name, result: Name): { params: JClass[]; ret: JClass } {
    return { params: args.type!.params.slice(1), ret: result.type!.ret };
  }

  private guardWithCatch(args: Name, invoker: Name, result: Name): Name {
    const { c } = this, { params, ret } = this.guarded(args, result);
    const start = c.label(), end = c.label(), handler = c.label(), done = c.label(), rethrow = c.label();
    const throwable = this.vm.loadBoot("java/lang/Throwable")!;
    c.protect(start, end, handler, throwable.name).bind(start);
    this.branch(() => {
      this.push(invoker, 0);
      this.pushAll(args, 1);
      c.invokevirtual(MH, "invokeBasic", basicDesc(params, ret)).bind(end).jump(0xa7, done);
    });
    this.branch(() => {
      c.bind(handler).op(0x59);
      this.push(invoker, 1);
      c.op(0x5f).invokevirtual("java/lang/Class", "isInstance", `(${OBJ})Z`).jump(0x99, rethrow);
      this.push(invoker, 2);
      c.op(0x5f);
      this.pushAll(args, 1);
      c.invokevirtual(MH, "invokeBasic", basicDesc([throwable, ...params], ret)).jump(0xa7, done);
    });
    c.bind(rethrow).op(0xbf).bind(done);
    return result;
  }

  private tryFinally(args: Name, invoker: Name, result: Name): Name {
    const { c } = this, { params, ret } = this.guarded(args, result);
    const start = c.label(), end = c.label(), handler = c.label(), done = c.label();
    const throwable = this.vm.loadBoot("java/lang/Throwable")!, kind = basic(ret)[0], isVoid = kind === "V";
    const cleanup = basicDesc([throwable, ...(isVoid ? [] : [ret]), ...params], ret), value = this.local(kind);
    c.protect(start, end, handler, throwable.name).bind(start);
    this.branch(() => {
      this.push(invoker, 0);
      this.pushAll(args, 1);
      c.invokevirtual(MH, "invokeBasic", basicDesc(params, ret)).bind(end);
      if (!isVoid) c.store(kind, value);
      this.push(invoker, 1);
      c.op(0x01);
      if (!isVoid) c.load(kind, value);
      this.pushAll(args, 1);
      c.invokevirtual(MH, "invokeBasic", cleanup).jump(0xa7, done);
    });
    this.branch(() => {
      c.bind(handler).op(0x59);
      this.push(invoker, 1);
      c.op(0x5f);
      if (!isVoid) c.op({ I: 0x03, J: 0x09, F: 0x0b, D: 0x0e, L: 0x01 }[kind]!);
      this.pushAll(args, 1);
      c.invokevirtual(MH, "invokeBasic", cleanup);
      if (!isVoid) c.op(SLOTS[kind] === 2 ? 0x58 : 0x57);
      c.op(0xbf);
    });
    c.bind(done);
    return result;
  }
}

function hasOptions(vm: JVM): boolean {
  for (const k of vm.props.keys()) if (k.startsWith("java.lang.invoke.MethodHandle") || k.startsWith("jdk.invoke.MethodHandle")) return true;
  return false;
}

function* generate(t: JThread, form: JObject, type: JObject): NativeGen {
  const vm = t.vm;
  const pregenerated = yield t.call(vm.loadBoot(GENERATOR)!.methodMap.get(LOOKUP)!, form, type);
  if (pregenerated !== null) return pregenerated;
  if (hasOptions(vm)) return yield* bytecode(t, GENERATE, [form, type]);
  const names: Name[] = yield* readNames(t, form);
  const { params, ret } = methodType(vm, type);
  // "DMH.invokeStatic" is the method invokeStatic of LambdaForm$DMH
  const label = vm.jsString(vm.getField(vm.getField(form, FORM, "kind"), FORM + "$Kind", "defaultLambdaName")), dot = label.indexOf(".");
  const method = label.slice(dot + 1), desc = `(${params.map((p) => p.desc).join("")})${ret.desc}`;
  const w = new ClassWriter(ACC_FINAL | ACC_SUPER, `${FORM}$${dot > 0 ? label.slice(0, dot) : "MH"}`, "java/lang/Object");
  w.sourceFile(w.name.slice(I.length));
  const c = w.addMethod(ACC_STATIC, method, desc);
  c.annotations = [...FORM_ANNOTATIONS, `Ljdk/internal/vm/annotation/${vm.getField(form, FORM, "forceInline") ? "Force" : "Dont"}Inline;`];
  const g = new Generator(vm, names, w, c);
  try {
    g.form(vm.getField(form, FORM, "arity"), vm.getField(form, FORM, "customized"), vm.getField(form, FORM, "result"), ret);
  } catch (e) {
    if (e instanceof Unsupported) return yield* bytecode(t, GENERATE, [form, type]);
    throw e;
  }
  g.constants.forEach((_, i) => w.addField(ACC_STATIC | ACC_FINAL, `_D_${i}`, OBJ));
  const cls: JClass = yield* vm.defineClassGen(t, null, w.toBytes(), null, null, true);
  yield* vm.initGen(t, cls);
  g.constants.forEach((o, i) => (cls.statics[cls.findField(`_D_${i}`)!.slot] = o));
  return staticMember(t, cls.methodMap.get(method + desc)!, label.slice(dot + 1), type);
}

// ---- species of BoundMethodHandle ------------------------------------------

const BOUND = I + "BoundMethodHandle", SPECIES_DATA = `L${BOUND}$SpeciesData;`;
const SPECIES = `${I}ClassSpecializer$Factory.generateConcreteSpeciesCodeFile(Ljava/lang/String;L${I}ClassSpecializer$SpeciesData;)[B`;

// The class of the handles that bind values of the basic types its name ends
// with: a constructor, a factory, and copies with no more or one more value.
function speciesClass(name: string): Uint8Array {
  const kinds = [...name.slice(name.lastIndexOf("_") + 1)], self = `L${BOUND};`;
  const desc = (kind: string) => (kind === "L" ? OBJ : kind);
  const w = new ClassWriter(ACC_FINAL | ACC_SUPER, name, BOUND);
  w.sourceFile(name.slice(I.length));
  w.addField(ACC_STATIC, "BMH_SPECIES", SPECIES_DATA);
  kinds.forEach((k, i) => w.addField(ACC_FINAL, `arg${k}${i}`, desc(k)));
  w.addMethod(ACC_FINAL, "speciesData", `()${SPECIES_DATA}`).getstatic(name, "BMH_SPECIES", SPECIES_DATA).op(0xb0);

  const base = `L${TYPE};L${FORM};`, values = kinds.map(desc).join(""), stack = 8 + 2 * kinds.length;
  const ctor = w.addMethod(ACC_PRIVATE, "<init>", `(${base}${values})V`), make = w.addMethod(ACC_STATIC, "make", `(${base}${values})${self}`);
  ctor.load("L", 0).load("L", 1).load("L", 2).invokespecial(BOUND, "<init>", `(${base})V`);
  make.maxStack = stack;
  make.anew(name).op(0x59).load("L", 0).load("L", 1);
  let slot = 2;
  kinds.forEach((k, i) => {
    ctor.load("L", 0).load(k, slot + 1).putfield(name, `arg${k}${i}`, desc(k));
    make.load(k, slot);
    slot += SLOTS[k];
  });
  ctor.op(0xb1);
  make.invokespecial(name, "<init>", `(${base}${values})V`).op(0xb0);

  ["L", "I", "J", "F", "D", ""].forEach((extra, i) => {
    const more = extra && desc(extra);
    const c = w.addMethod(ACC_FINAL, extra ? `copyWithExtend${extra}` : "copyWith", `(${base}${more})${self}`);
    c.exceptions = ["java/lang/Throwable"];
    c.maxStack = stack;
    c.getstatic(name, "BMH_SPECIES", SPECIES_DATA).iconst(i).invokevirtual(`${BOUND}$SpeciesData`, "transformHelper", `(I)L${MH};`).load("L", 1).load("L", 2);
    kinds.forEach((k, j) => c.load("L", 0).getfield(name, `arg${k}${j}`, desc(k)));
    if (extra) c.load(extra, 3);
    c.invokevirtual(MH, "invokeBasic", `(${OBJ}${OBJ}${values}${more})${OBJ}`).checkcast(BOUND).op(0xb0);
  });
  return w.toBytes();
}

export const intrinsics: Natives = {
  [GENERATE]: (t, [form, type]) => generate(t, form, type),
  [SPECIES]: (t, args) => {
    const name = t.vm.jsString(args[1]).replace(/\./g, "/");
    if (hasOptions(t.vm) || !name.startsWith(BOUND + "$Species_")) return bytecode(t, SPECIES, args);
    const bytes = speciesClass(name), array = t.vm.newArray(t.vm.primClass("B"), bytes.length);
    (array.a as Int8Array).set(bytes);
    return array;
  },
};
