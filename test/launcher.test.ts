// The java launcher's options as the java-web command and the in-VM java take them,
// compared with HotSpot's: -m, --module-path, -version and the module options.

import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const node = join(root, "src", "node.ts");
const dir = mkdtempSync(join(tmpdir(), "launcher-"));
const mods = join(dir, "mods");
const classes = join(dir, "classes");

before(() => {
  const m = join(dir, "src", "app");
  mkdirSync(join(m, "app"), { recursive: true });
  const lib = join(dir, "src", "lib");
  mkdirSync(join(lib, "lib"), { recursive: true });
  writeFileSync(join(lib, "module-info.java"), "module lib { exports lib; }\n");
  writeFileSync(join(lib, "lib", "Lib.java"), "package lib;\npublic class Lib { public static String name() { return \"lib\"; } }\n");
  writeFileSync(join(m, "module-info.java"), "module app { requires lib; exports app; }\n");
  writeFileSync(join(m, "app", "Main.java"), `package app;
public class Main {
  public static void main(String[] args) throws Exception {
    Module m = Main.class.getModule();
    System.out.println(m.getName() + " " + m.isNamed() + " " + lib.Lib.name() + " " + String.join(",", args));
    System.out.println(System.getProperty("jdk.module.main") + " " + ModuleLayer.boot().findModule("app").isPresent());
    if (args.length > 0 && args[0].equals("child")) {
      String java = System.getProperty("java.home") + "/bin/java";
      Process p = new ProcessBuilder(java, "-p", System.getProperty("jdk.module.path"), "-m", "app/app.Main", "grandchild").redirectErrorStream(true).start();
      System.out.print(new String(p.getInputStream().readAllBytes()));
      System.out.println("exit " + p.waitFor());
    }
  }
}
`);
  mkdirSync(classes, { recursive: true });
  mkdirSync(join(dir, "boot", "bp"), { recursive: true });
  writeFileSync(join(dir, "boot", "bp", "Hidden.java"), `package bp;
public class Hidden { public static String hello() { return "hello from " + Hidden.class.getClassLoader() + " " + Hidden.class.getModule().isNamed(); } }
`);
  writeFileSync(join(dir, "boot", "res.txt"), "resource\n");
  writeFileSync(join(classes, "UseBoot.java"), `public class UseBoot {
  public static void main(String[] a) throws Exception {
    System.out.println(bp.Hidden.hello());
    System.out.println(Class.forName("bp.Hidden", false, null).getName());
    System.out.println(ClassLoader.getSystemResource("res.txt") != null);
    System.out.println(Package.getPackage("bp") != null);
  }
}
`);
  mkdirSync(join(dir, "patchsrc", "java", "lang"), { recursive: true });
  writeFileSync(join(dir, "patchsrc", "java", "lang", "PatchedX.java"), "package java.lang;\npublic class PatchedX { public static String hi() { return \"patched \" + PatchedX.class.getModule().getName(); } }\n");
  writeFileSync(join(classes, "UsePatch.java"), "public class UsePatch { public static void main(String[] a) throws Exception { System.out.println(Class.forName(\"java.lang.PatchedX\").getMethod(\"hi\").invoke(null)); } }\n");
  mkdirSync(join(dir, "sqlsrc", "java", "sql"), { recursive: true });
  writeFileSync(join(dir, "sqlsrc", "java", "sql", "DriverPropertyInfo.java"), "package java.sql;\npublic class DriverPropertyInfo { public static String hi() { return \"patched\"; } }\n");
  writeFileSync(join(classes, "UseSqlPatch.java"), "public class UseSqlPatch { public static void main(String[] a) throws Exception { System.out.println(new java.sql.Date(0).getTime() + \" \" + new java.sql.Time(0).getTime()); System.out.println(Class.forName(\"java.sql.DriverPropertyInfo\").getMethod(\"hi\").invoke(null)); } }\n");
  // an upgrade of java.compiler with one class as the image has it, read first, and one of its own
  const compiler = join(dir, "src", "java.compiler"), upgrade = join(dir, "upgrade", "java.compiler");
  mkdirSync(join(compiler, "javax", "tools"), { recursive: true });
  writeFileSync(join(compiler, "module-info.java"), "module java.compiler { exports javax.tools; }\n");
  writeFileSync(join(compiler, "javax", "tools", "ToolProvider.java"), "package javax.tools;\npublic class ToolProvider { public static String hi() { return \"upgraded\"; } }\n");
  execFileSync(hotspot("javac"), ["-d", upgrade, join(compiler, "module-info.java"), join(compiler, "javax", "tools", "ToolProvider.java")]);
  const same = join("java.compiler", "javax", "tools", "OptionChecker.class");
  execFileSync(hotspot("jimage"), ["extract", "--dir", join(dir, "image"), "--include", "glob:/java.compiler/javax/tools/OptionChecker.class", join(dirname(hotspot("java")), "..", "lib", "modules")]);
  copyFileSync(join(dir, "image", same), join(dir, "upgrade", same));
  writeFileSync(join(classes, "UseUpgrade.java"), "public class UseUpgrade { public static void main(String[] a) throws Exception { System.out.println(Class.forName(\"javax.tools.OptionChecker\").getProtectionDomain().getCodeSource().getLocation().getProtocol()); System.out.println(Class.forName(\"javax.tools.ToolProvider\").getMethod(\"hi\").invoke(null)); } }\n");
  writeFileSync(join(classes, "UseLambda.java"), "public class UseLambda { public static void main(String[] a) { Runnable r = () -> System.out.println(\"run\"); r.run(); java.util.function.Supplier<String> s = () -> \"supplied\"; System.out.println(s.get()); } }\n");
  writeFileSync(join(classes, "Plain.java"), "public class Plain { public static void main(String[] a) { System.out.println(\"plain \" + Plain.class.getModule().isNamed()); } }\n");
  execFileSync(hotspot("javac"), ["-d", join(mods, "lib"), join(lib, "module-info.java"), join(lib, "lib", "Lib.java")]);
  execFileSync(hotspot("javac"), ["-d", join(mods, "app"), "-p", mods, join(m, "module-info.java"), join(m, "app", "Main.java")]);
  execFileSync(hotspot("javac"), ["-d", join(dir, "boot"), join(dir, "boot", "bp", "Hidden.java")]);
  execFileSync(hotspot("javac"), ["-d", join(dir, "patch"), "--patch-module", `java.base=${join(dir, "patchsrc")}`, join(dir, "patchsrc", "java", "lang", "PatchedX.java")]);
  execFileSync(hotspot("javac"), ["-d", join(dir, "sqlpatch"), "--patch-module", `java.sql=${join(dir, "sqlsrc")}`, join(dir, "sqlsrc", "java", "sql", "DriverPropertyInfo.java")]);
  execFileSync(hotspot("javac"), ["-d", classes, join(classes, "UseSqlPatch.java"), join(classes, "UseUpgrade.java")]);
  execFileSync(hotspot("javac"), ["-d", classes, "-cp", join(dir, "boot"), join(classes, "Plain.java"), join(classes, "UseBoot.java"), join(classes, "UsePatch.java"), join(classes, "UseLambda.java")]);
  execFileSync(hotspot("jar"), ["cf", join(dir, "boot.jar"), "-C", join(dir, "boot"), "bp", "-C", join(dir, "boot"), "res.txt"]);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const run = (java: string, args: string[]) => {
  const got = java === "hotspot" ? spawnSync(hotspot("java"), args, { encoding: "utf8" })
    : spawnSync(process.execPath, [node, ...args], { encoding: "utf8" });
  return { stdout: got.stdout, stderr: got.stderr, code: got.status };
};

for (const [name, args] of [
  ["-m with a class", () => ["-p", mods, "-m", "app/app.Main", "a", "b"]],
  ["--module=", () => ["--module-path", mods, "--module=app/app.Main", "x"]],
  ["-m, a nested -m child", () => ["-p", mods, "-m", "app/app.Main", "child"]],
  ["--add-modules on the class path", () => ["--module-path", mods, "--add-modules", "app", "-cp", classes, "Plain"]],
  ["--limit-modules", () => ["--limit-modules", "java.base", "-cp", classes, "Plain"]],
  ["-Xbootclasspath/a with a directory", () => [`-Xbootclasspath/a:${join(dir, "boot")}`, "-cp", classes, "UseBoot"]],
  ["-Xbootclasspath/a with a jar", () => [`-Xbootclasspath/a:${join(dir, "boot.jar")}`, "-cp", classes, "UseBoot"]],
  ["-Xbootclasspath/a twice, the one used last", () => [`-Xbootclasspath/a:${join(dir, "patch")}`, `-Xbootclasspath/a:${join(dir, "boot")}`, "-cp", classes, "UseBoot"]],
  ["--patch-module of a boot loader module", () => ["--patch-module", `java.base=${join(dir, "patch")}`, "-cp", classes, "UsePatch"]],
  ["--patch-module of a platform loader module", () => ["--patch-module", `java.sql=${join(dir, "sqlpatch")}`, "-cp", classes, "UseSqlPatch"]],
  ["--upgrade-module-path", () => ["--upgrade-module-path", join(dir, "upgrade"), "--limit-modules", "java.compiler", "-cp", classes, "UseUpgrade"]],
  ["no such module", () => ["-p", mods, "-m", "missing/x.Main"]],
  ["-m without a module", () => ["-m"]],
  ["--module= without a module", () => ["--module="]],
] as [string, () => string[]][]) {
  test(name, () => {
    const a = args();
    const ref = run("hotspot", a);
    assert.deepEqual(run("java-web", a), ref);
  });
}

test("-Djdk.invoke.LambdaMetafactory.dumpProxyClassFiles writes the lambda classes", () => {
  const listing = (java: string) => {
    const cwd = mkdtempSync(join(dir, "dump-"));
    const got = java === "hotspot" ? spawnSync(hotspot("java"), ["-Djdk.invoke.LambdaMetafactory.dumpProxyClassFiles", "-cp", classes, "UseLambda"], { cwd, encoding: "utf8" })
      : spawnSync(process.execPath, [node, "-Djdk.invoke.LambdaMetafactory.dumpProxyClassFiles", "-cp", classes, "UseLambda"], { cwd, encoding: "utf8" });
    const files = readdirSync(join(cwd, "DUMP_LAMBDA_PROXY_CLASS_FILES"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.startsWith("UseLambda")).map((f) => f.replace(/0x[0-9a-f]+/, "0x")).sort();
    return { stdout: got.stdout, code: got.status, files };
  };
  const ref = listing("hotspot");
  assert.ok(ref.files.length >= 2);
  assert.deepEqual(listing("java-web"), ref);
});

test("-version prints three lines on stderr", () => {
  const ref = run("hotspot", ["-version"]);
  const got = run("java-web", ["-version"]);
  assert.equal(got.code, 0);
  assert.equal(got.stdout, "");
  const [first, second] = got.stderr.split("\n");
  assert.equal(first, ref.stderr.split("\n")[0]);
  assert.match(second, /^OpenJDK Runtime Environment /);
  assert.equal(got.stderr.split("\n").length, ref.stderr.split("\n").length);
});
