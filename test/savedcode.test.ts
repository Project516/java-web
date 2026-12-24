import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync, gzipSync } from "node:zlib";
import { NodeBackend, nodeVm } from "../src/node.ts";
import { JVM, LM_CLASS } from "../src/jvm.ts";
import { MemoryBackend, VFS } from "../src/fs.ts";
import type { ShippedCode } from "../src/savedcode.ts";
import { hotspot } from "../scripts/hotspot.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "java-web-code-"));
  dirs.push(d);
  return d;
}

function javac(dir: string, body: string, first = "") {
  writeFileSync(join(dir, "Main.java"), `public class Main {
    static int step(int x) { ${body} }
    public static void main(String[] args) throws Exception {
      ${first}
      var map = new java.util.TreeMap<String, Integer>();
      for (int i = 0; i < 4000; i++) map.merge("k" + (i * 31 % 101), 1, Integer::sum);
      var out = new StringBuilder();
      for (var e : map.entrySet()) out.append(e.getKey()).append('=').append(e.getValue()).append(';');
      int s = 0;
      for (int i = 0; i < 1000; i++) s = step(s);
      System.out.println(out.toString().hashCode() + " " + s);
    }
  }`);
  execFileSync(hotspot("javac"), ["-d", dir, join(dir, "Main.java")]);
}

const java = (dir: string) => execFileSync(hotspot("java"), ["-cp", dir, "Main"], { encoding: "utf8" });

// runs Main, noting the methods that took saved code
async function run(dir: string, props: Record<string, string> = {}, classpath = [dir]) {
  let out = "";
  const vm = nodeVm({ classpath, snapshotDir: dir, props, stdout: (b) => (out += new TextDecoder().decode(b)) });
  const exit = vm.run(LM_CLASS, "Main", []);
  const linked: string[] = [];
  const codes = vm.codes;
  if (codes) {
    const take = codes.take.bind(codes);
    codes.take = (m) => {
      const code = take(m);
      if (code) linked.push(`${m.cls.name}.${m.key}`);
      return code;
    };
  }
  assert.equal(await exit, 0);
  return { out, linked, store: codes !== null };
}

const stores = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".code")).map((f) => join(dir, f));
const read = (file: string) => JSON.parse(gunzipSync(readFileSync(file)).toString()) as { key: string; methods: { name: string }[] };

test("a later run links the code an earlier run generated for the JDK's methods", async () => {
  const dir = tempDir();
  javac(dir, "return x + 1;");
  const expected = java(dir);
  const first = await run(dir);
  assert.equal(first.out, expected);
  assert.deepEqual(first.linked, []);
  const [file] = stores(dir);
  assert.ok(file, "saved at exit");
  const names = read(file).methods.map((m) => m.name);
  assert.ok(names.some((n) => n.startsWith("java/util/TreeMap.")));

  const second = await run(dir);
  assert.equal(second.out, expected);
  assert.ok(second.linked.some((n) => n.startsWith("java/util/TreeMap.")));
  // saving renames a new file into place
  const ino = statSync(file, { bigint: true }).ino;
  assert.equal((await run(dir)).out, expected);
  assert.equal(statSync(file, { bigint: true }).ino, ino, "little was new");

  // a changed class runs its new code beside the saved code
  javac(dir, "return x + 2;");
  const changed = await run(dir);
  assert.equal(changed.out, java(dir));
  assert.notEqual(changed.out, expected);
  assert.ok(changed.linked.length > 0);
});

test("a damaged store or one with another key gives a normal run", async () => {
  const dir = tempDir();
  javac(dir, "return x + 1;");
  const expected = java(dir);
  await run(dir);
  const [file] = stores(dir);
  const { key, methods } = read(file);
  const damaged = [
    Buffer.from("not gzip"),
    readFileSync(file).subarray(0, 100),
    gzipSync("{"),
    gzipSync(JSON.stringify({ key: "another", methods })),
    gzipSync(JSON.stringify({ key, methods: [null, { name: 1 }] })),
  ];
  for (const data of damaged) {
    writeFileSync(file, data);
    const result = await run(dir);
    assert.equal(result.out, expected);
    assert.deepEqual(result.linked, []);
  }
  // code that does not parse, or makes no function, is generated again and saved
  for (const src of ["(", ""]) {
    writeFileSync(file, gzipSync(JSON.stringify({ key, methods: methods.map((m) => ({ ...m, src })) })));
    assert.equal((await run(dir)).out, expected);
    assert.ok((read(file).methods as { src?: string }[]).some((m) => m.src !== src));
  }
});

test("a patched module turns saved code off", async () => {
  const dir = tempDir(), patch = join(dir, "patch");
  mkdirSync(patch);
  javac(dir, "return x + 1;");
  const expected = java(dir);
  const props = { "jdk.module.patch.0": `java.base=${patch}` };
  const fresh = await run(dir, props);
  assert.deepEqual([fresh.out, fresh.store, stores(dir)], [expected, false, []]);
  await run(dir);
  const [file] = stores(dir);
  const ino = statSync(file, { bigint: true }).ino;
  const patched = await run(dir, props);
  assert.deepEqual([patched.out, patched.store, patched.linked], [expected, false, []]);
  assert.equal(statSync(file, { bigint: true }).ino, ino);
});

test("a program's own class in a JDK package is not saved", async () => {
  const dir = tempDir(), src = join(dir, "java.base", "java", "util");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "Extra.java"), "package java.util; public class Extra { public static int step(int x) { return x + 3; } }");
  execFileSync(hotspot("javac"), ["--patch-module", `java.base=${join(dir, "java.base")}`, "-d", join(dir, "extra"), join(src, "Extra.java")]);
  writeFileSync(join(dir, "Main.java"), `
    import java.lang.invoke.*;
    import java.nio.file.*;
    public class Main {
      public static void main(String[] args) throws Throwable {
        var lookup = MethodHandles.privateLookupIn(java.util.TreeMap.class, MethodHandles.lookup());
        Class<?> c = lookup.defineClass(Files.readAllBytes(Path.of(${JSON.stringify(join(dir, "extra", "java", "util", "Extra.class"))})));
        MethodHandle step = lookup.findStatic(c, "step", MethodType.methodType(int.class, int.class));
        var map = new java.util.TreeMap<Integer, Integer>();
        int s = 0;
        for (int i = 0; i < 3000; i++) map.put(i * 31 % 101, s = (int) step.invokeExact(s));
        System.out.println(map.hashCode() + " " + s);
      }
    }`);
  execFileSync(hotspot("javac"), ["-d", dir, join(dir, "Main.java")]);
  const expected = execFileSync(hotspot("java"), ["--add-opens", "java.base/java.util=ALL-UNNAMED", "-cp", dir, "Main"], { encoding: "utf8" });
  const props = { "jdk.module.addopens.0": "java.base/java.util=ALL-UNNAMED" };
  assert.equal((await run(dir, props)).out, expected);
  const names = read(stores(dir)[0]).methods.map((m) => m.name);
  assert.ok(names.some((n) => n.startsWith("java/util/TreeMap.")));
  assert.ok(!names.some((n) => n.startsWith("java/util/Extra.")));
  assert.equal((await run(dir, props)).out, expected);
});

// runs Main in a VM that keeps nothing of its own, with code a build ships
async function runShipped(dir: string, shipped: ShippedCode, props: Record<string, string> = {}) {
  let out = "";
  const vfs = new VFS();
  vfs.mount("/", new MemoryBackend());
  vfs.mount("/jdk", new NodeBackend(join(import.meta.dirname, "..", "build", "jdk")));
  vfs.mount("/app", new NodeBackend(dir));
  let loads = 0;
  const linked: string[] = [];
  const vm = new JVM({
    fs: vfs, javaHome: "/jdk", classpath: ["/app"], cwd: "/", props,
    shipped: { build: shipped.build, load: () => (loads++, shipped.load()) },
    stdout: (b) => (out += new TextDecoder().decode(b)), stderr: (b) => process.stderr.write(b),
  });
  const codes = vm.codes;
  if (codes) {
    const take = codes.take.bind(codes);
    codes.take = (m) => {
      const code = take(m);
      if (code) linked.push(`${m.cls.name}.${m.key}`);
      return code;
    };
  }
  assert.equal(await vm.run(LM_CLASS, "Main", []), 0);
  return { out, linked, loads, vm };
}

test("a first run links the code its build ships once it loads a class of javac", async () => {
  const dir = tempDir();
  javac(dir, "return x + 1;", 'Class.forName("com.sun.tools.javac.Main");');
  const expected = java(dir);
  const training = await runShipped(dir, { build: "a", load: () => null });
  const image = training.vm.codes!.image("a");
  assert.ok(image.methods.some((m) => m.name.startsWith("java/util/TreeMap.")));
  const load = () => image;

  const first = await runShipped(dir, { build: "a", load });
  assert.deepEqual([first.out, first.loads], [expected, 1]);
  assert.ok(first.linked.some((n) => n.startsWith("java/util/TreeMap.")));
  const own = first.vm.codes!.image("a").methods.filter((m) => first.linked.includes(m.name));
  assert.ok(own.length < first.linked.length / 2, "shipped code is not kept as the run's own");

  const other = await runShipped(dir, { build: "b", load });
  assert.deepEqual([other.out, other.linked], [expected, []]);
  const patched = await runShipped(dir, { build: "a", load }, { "jdk.module.patch.0": "java.base=/app/none" });
  assert.deepEqual([patched.out, patched.loads, patched.vm.codes], [expected, 0, null]);

  const plain = tempDir();
  javac(plain, "return x + 1;");
  assert.equal((await runShipped(plain, { build: "a", load })).loads, 0);
});

function compile(out: string, sources: Record<string, string>, classpath = out) {
  const src = tempDir();
  for (const [name, text] of Object.entries(sources)) writeFileSync(join(src, `${name}.java`), text);
  execFileSync(hotspot("javac"), ["-d", out, "-cp", classpath, ...Object.keys(sources).map((name) => join(src, `${name}.java`))]);
}

// Work.loop inlines Helper.step and reads a field it inherits from Base
const program = (step: string, base: string) => ({
  Helper: `public class Helper { static int step(int x) { ${step} } }`,
  Base: `public class Base { ${base} int total() { return n; } }`,
  Sub: "public class Sub extends Base {}",
  Work: `public class Work {
    static int loop(Sub s, int x) { s.n += 1; return Helper.step(x) + s.n + s.total(); }
  }`,
  Main: `public class Main {
    public static void main(String[] args) {
      Sub s = new Sub();
      int x = 0;
      for (int i = 0; i < 20000; i++) x = Work.loop(s, x);
      System.out.println(x);
    }
  }`,
});

const own = (names: string[]) => names.filter((n) => /^(Helper|Base|Sub|Work|Main|Plug)\./.test(n));

test("a program's code is linked only while every class it was made from is unchanged", async () => {
  const dir = tempDir();
  const versions = [
    program("return x + 1;", "int n;"),
    // the inlined callee
    program("return x + 2;", "int n;"),
    // the layout of the superclass of the class Work names
    program("return x + 2;", "int pad; int n;"),
  ];
  for (const sources of versions) {
    compile(dir, sources);
    const expected = java(dir);
    const changed = await run(dir);
    assert.equal(changed.out, expected);
    assert.ok(!changed.linked.some((n) => n.startsWith("Work.")), "made from a class that changed");
    const again = await run(dir);
    assert.equal(again.out, expected);
    assert.ok(again.linked.some((n) => n.startsWith("Work.")), `linked ${own(again.linked)}`);
  }
  const { classes, methods } = read(stores(dir)[0]) as unknown as { classes: [string, string][]; methods: { name: string; deps?: number[] }[] };
  const deps = methods.find((m) => m.name.startsWith("Work.loop"))!.deps!.map((i) => classes[i][0]);
  for (const name of ["Work", "Helper", "Sub", "Base"]) assert.ok(deps.includes(name), `depends on ${name}: ${deps}`);
  assert.ok(!methods.some((m) => m.deps && m.name.startsWith("java/")), "no JDK code depends on the program");
});

test("code is generated again after any change to a class it was made from", async () => {
  const dir = tempDir();
  const sources: Record<string, string> = {
    Shape: "public interface Shape { int size(); default int twice() { return size() * 2; } }",
    Box: "public class Box implements Shape { public int size() { return 3; } int weigh(int x) { return x & 7; } }",
    Crate: "public class Crate extends Box { int weigh(int x) { return super.weigh(x) + 1; } }",
    Small: "public class Small extends Crate { }",
    Deep: "public class Deep { static int inner(int x) { return (x & 1) == 0 ? x + 1 : x - 3; } }",
    Middle: "public class Middle { static int outer(int x) { return x > 9 ? Deep.inner(x) : Deep.inner(x + 5); } }",
    Counts: "public class Counts { static int first = 1, second = 2; }",
    Work: `public class Work {
      static int defaults(Shape s, int x) { return s.twice() + (x & 3); }
      static int virtual(Box b, int x) { return b.weigh(x); }
      static int nested(int x) { return Middle.outer(x & 63); }
      static int statics(int x) { Counts.second ^= x; return Counts.second; }
      static String concat(int x) { return "x" + x; }
    }`,
    Main: `public class Main {
      public static void main(String[] args) {
        Small s = new Small();
        int r = 0;
        for (int i = 0; i < 20000; i++) r = r * 31 + Work.defaults(s, i) + Work.virtual(s, i) + Work.nested(i) + Work.statics(i) + Work.concat(i).length();
        var map = new java.util.TreeMap<Integer, Integer>();
        for (int i = 0; i < 4000; i++) map.merge(i * 31 % 101, i, Integer::sum);
        System.out.println(r + " " + map.hashCode() + " " + Counts.first);
      }
    }`,
  };
  const uses = (linked: string[], method: string) => linked.some((n) => n.startsWith(`Work.${method}(`));
  compile(dir, sources);
  await run(dir);
  const before = await run(dir);
  assert.equal(before.out, java(dir));
  const changes: [string, string, string][] = [
    ["defaults", "Shape", "public interface Shape { int size(); default int twice() { return size() * 5; } }"],
    ["virtual", "Small", "public class Small extends Crate { int weigh(int x) { return x & 15; } }"],
    ["virtual", "Small", sources.Small],
    ["virtual", "Box", "public class Box implements Shape { public int size() { return 3; } int weigh(int x) { return x & 5; } }"],
    ["nested", "Deep", "public class Deep { static int inner(int x) { return (x & 1) == 0 ? x + 2 : x - 4; } }"],
    ["statics", "Counts", "public class Counts { static int second = 2, first = 1; }"],
  ];
  for (const [method, name, text] of changes) {
    assert.ok(uses((await run(dir)).linked, method), `${method} is linked before ${name} changes`);
    sources[name] = text;
    compile(dir, sources);
    const changed = await run(dir);
    assert.equal(changed.out, java(dir), `${name} changed`);
    assert.ok(!uses(changed.linked, method), `${method} was made from the old ${name}`);
  }
  // the bootstrap method of a call site could return another target in each run
  assert.ok(!read(stores(dir)[0]).methods.some((m) => m.name.startsWith("Work.concat(")));
});

test("code made with a JDK class is not used where its name is the program's class", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "DOMException.java"), `package org.w3c.dom;
    public class DOMException extends RuntimeException { public int pad = 7; public short code; public DOMException(short c, String m) { super(m); code = c; } }`);
  writeFileSync(join(dir, "src", "Main.java"), `import org.w3c.dom.DOMException;
    public class Main {
      static class Own extends DOMException { int own = 5; Own() { super((short) 4, "y"); } }
      static int read(DOMException e) { return e.code; }
      static int readOwn(Own o) { return o.own; }
      public static void main(String[] args) {
        var e = new DOMException((short) 3, "x");
        var o = new Own();
        long s = 0, t = 0;
        for (int i = 0; i < 20000; i++) { s += read(e); t += readOwn(o); }
        var map = new java.util.TreeMap<Integer, Integer>();
        for (int i = 0; i < 4000; i++) map.merge(i * 31 % 101, i, Integer::sum);
        System.out.println(s + " " + t + " " + map.hashCode() + " " + DOMException.class.getModule().isNamed());
      }
    }`);
  execFileSync(hotspot("javac"), ["--limit-modules", "java.base", "-d", dir, join(dir, "src", "DOMException.java"), join(dir, "src", "Main.java")]);
  for (const limit of [false, false, true, true, false]) {
    const expected = execFileSync(hotspot("java"), [...(limit ? ["--limit-modules", "java.base"] : []), "-cp", dir, "Main"], { encoding: "utf8" });
    assert.equal((await run(dir, limit ? { "jdk.module.limitmods": "java.base" } : {})).out, expected);
  }
  const again = await run(dir);
  for (const method of ["read", "readOwn"]) assert.ok(again.linked.some((n) => n.startsWith(`Main.${method}(`)), `${method} is linked while nothing changes`);
});

test("a damaged list of the classes code was made from gives a normal run", async () => {
  const dir = tempDir();
  compile(dir, program("return x + 1;", "int n;"));
  const expected = java(dir);
  await run(dir);
  const [file] = stores(dir);
  const image = read(file) as unknown as { classes: unknown; methods: { deps?: unknown }[] };
  const damaged = [
    { ...image, classes: undefined }, { ...image, classes: [null, 3] }, { ...image, classes: "x" },
    { ...image, methods: image.methods.map((m) => (m.deps ? { ...m, deps: [9999] } : m)) },
    { ...image, methods: image.methods.map((m) => (m.deps ? { ...m, deps: [] } : m)) },
    { ...image, methods: image.methods.map(({ deps, ...m }) => m) },
  ];
  for (const data of damaged) {
    writeFileSync(file, gzipSync(JSON.stringify(data)));
    const result = await run(dir);
    assert.equal(result.out, expected);
    assert.deepEqual(own(result.linked), []);
  }
});

test("class path order chooses the class, and the code with it", async () => {
  const dir = tempDir(), one = join(dir, "one"), two = join(dir, "two");
  compile(one, program("return x + 1;", "int n;"));
  compile(two, { Helper: "public class Helper { static int step(int x) { return x + 7; } }" });
  for (const classpath of [[one, two], [two, one], [one, two]]) {
    const expected = execFileSync(hotspot("java"), ["-cp", classpath.join(":"), "Main"], { encoding: "utf8" });
    for (let i = 0; i < 2; i++) assert.equal((await run(dir, {}, classpath)).out, expected);
  }
  // the same class path finds another class where an earlier entry gains one
  compile(one, { Helper: "public class Helper { static int step(int x) { return x + 9; } }" });
  const result = await run(dir, {}, [one, two]);
  assert.equal(result.out, execFileSync(hotspot("java"), ["-cp", `${one}:${two}`, "Main"], { encoding: "utf8" }));
  assert.ok(!result.linked.some((n) => n.startsWith("Work.")));
});

test("code of a class from a program's own loader is not saved", async () => {
  const dir = tempDir(), plugins = join(dir, "plugins");
  compile(plugins, { Plug: "public class Plug implements java.util.function.IntUnaryOperator { public int applyAsInt(int x) { return x + 5; } }" });
  compile(dir, {
    Main: `public class Main {
      static int loop(java.util.function.IntUnaryOperator f, int x) { return f.applyAsInt(x); }
      public static void main(String[] args) throws Exception {
        var loader = new java.net.URLClassLoader(new java.net.URL[] { java.nio.file.Path.of(args.length > 0 ? args[0] : ${JSON.stringify(plugins)}).toUri().toURL() });
        var f = (java.util.function.IntUnaryOperator) loader.loadClass("Plug").getConstructor().newInstance();
        int x = 0;
        for (int i = 0; i < 20000; i++) x = loop(f, x);
        System.out.println(x);
      }
    }`,
  });
  const expected = java(dir);
  for (let i = 0; i < 2; i++) {
    const result = await run(dir);
    assert.equal(result.out, expected);
    assert.ok(!result.linked.some((n) => n.startsWith("Plug.") || n.startsWith("Main.loop")));
  }
  const names = read(stores(dir)[0]).methods.map((m) => m.name);
  assert.ok(!names.some((n) => n.startsWith("Plug.") || n.startsWith("Main.loop")), `${own(names)}`);
});
