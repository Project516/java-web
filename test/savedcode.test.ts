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
async function run(dir: string, props: Record<string, string> = {}) {
  let out = "";
  const vm = nodeVm({ classpath: [dir], snapshotDir: dir, props, stdout: (b) => (out += new TextDecoder().decode(b)) });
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
  assert.ok(!names.some((n) => n.startsWith("Main.")), "no code of the class path");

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
