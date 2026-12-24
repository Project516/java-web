// Builds dist/: the browser runtime (java-web.js + worker), the Node entry, the JDK image,
// a boot pack with the JDK files a typical start needs, a javac pack the
// worker fetches the first time javac runs, the JDK code compiled ahead, and
// the demo page.
// Run `pnpm jdk` first.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { build } from "esbuild";
import { MemoryBackend, VFS } from "../src/fs.ts";
import type { Backend } from "../src/fs.ts";
import { JVM, LM_CLASS, LM_JAR } from "../src/jvm.ts";
import { BOOT_SNAPSHOT, BROWSER_CWD, BROWSER_PROPS } from "../src/browser/defaults.ts";
import { IMAGE_PART, imageFile } from "../src/browser/http.ts";
import { encodeImage } from "../src/snapshot-codec.ts";
import { LoopbackNet } from "../src/sockets.ts";
import { hotspot } from "./hotspot.ts";
import { NodeBackend } from "../src/node.ts";

const root = join(import.meta.dirname, "..");
const jdk = join(root, "build", "jdk");
const dist = join(root, "dist");
if (!existsSync(join(jdk, "lib", "image.sha256"))) throw new Error("run `pnpm jdk` first");

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "samples"), { recursive: true });

// names the VM code and JDK image, for the worker's boot snapshots
const buildId = createHash("sha256");
for (const f of readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).sort()) {
  buildId.update(f).update(readFileSync(join(root, "src", f)));
}
buildId.update(readFileSync(join(jdk, "lib", "image.sha256")));
const buildName = buildId.digest("hex");
const define = { JAVA_WEB_BUILD: JSON.stringify(buildName) };

for (const [entry, out] of [["api.ts", "java-web.js"], ["worker.ts", "java-web-worker.js"]]) {
  await build({
    define,
    entryPoints: [join(root, "src", "browser", entry)],
    outfile: join(dist, out),
    bundle: true,
    format: "iife",
    target: "es2022",
    minify: true,
    sourcemap: true,
  });
}

// the Node entry (runNode and the java-web command), over the packaged image next to it
await build({
  entryPoints: [join(root, "src", "node.ts")],
  outfile: join(dist, "node.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node23",
  banner: { js: "#!/usr/bin/env node" },
  define,
});
cpSync(join(root, "types", "node.d.ts"), join(dist, "node.d.ts"));
// The java-web command. Node's compile cache covers only modules loaded after
// it is on, so it comes before the VM: later runs skip compiling node.js.
writeFileSync(join(dist, "cli.js"), `#!/usr/bin/env node
import { enableCompileCache } from "node:module";
enableCompileCache?.();
const { main } = await import("./node.js");
main(process.argv.slice(2));
`, { mode: 0o755 });

mkdirSync(join(dist, "jdk"), { recursive: true });

const samples = join(root, "web", "samples");
execFileSync(hotspot("javac"), ["-d", join(dist, "samples"), ...readdirSync(samples).map((f) => join(samples, f))]);
// the demo page, with the source of its drawing in the editor
const demo = join(root, "web", "demo"), demoClasses = join(root, "build", "demo");
const drawing = readFileSync(join(demo, "Drawing.java"), "utf8").replace(/&/g, "&amp;").replace(/</g, "&lt;");
writeFileSync(join(dist, "index.html"), readFileSync(join(root, "web", "index.html"), "utf8").replace("<!-- demo/Drawing.java -->", () => drawing));
cpSync(demo, join(dist, "demo"), { recursive: true, filter: (f) => !f.endsWith(".java") });
rmSync(demoClasses, { recursive: true, force: true });
execFileSync(hotspot("javac"), ["-d", demoClasses, ...["Drawing", "Race", "Studio"].map((c) => join(demo, `${c}.java`))]);
execFileSync(hotspot("jar"), ["cf", join(dist, "demo", "demo.jar"), "-C", demoClasses, "."]);
cpSync(samples, join(dist, "samples"), { recursive: true });

// browser smoke test of library mode, page natives, native libraries, a Web Worker, javac and cjFileBlob
const selftest = join(root, "web", "selftest");
mkdirSync(join(dist, "selftest"), { recursive: true });
execFileSync(hotspot("javac"), ["-d", join(dist, "selftest"), join(selftest, "SelfTest.java")]);
for (const f of ["index.html", "native.js", "worker.js"]) cpSync(join(selftest, f), join(dist, "selftest", f));

class Recorder implements Backend {
  readonly writable = false;
  readonly seen = new Set<string>();
  private inner: Backend;
  constructor(inner: Backend) { this.inner = inner; }
  stat(p: string) { return this.inner.stat(p); }
  list(p: string) { return this.inner.list(p); }
  // parts of files read in ranges (the JDK image), as [start, end) by path
  readonly ranges = new Map<string, [number, number][]>();
  canReadRange(p: string) { return this.inner.canReadRange?.(p) ?? !!this.inner.readRange; }
  readRange(p: string, off: number, len: number) {
    const d = this.inner.readRange?.(p, off, len) ?? null;
    if (d) {
      let r = this.ranges.get(p);
      if (!r) this.ranges.set(p, (r = []));
      r.push([off, off + d.length]);
    }
    return d;
  }
  read(p: string) {
    const d = this.inner.read(p);
    if (d) this.seen.add(p);
    return d;
  }
}
// Runs main (a class, or a jar in LM_JAR mode) over the JDK through rec, with app mounted at /app.
// With errors, main is javac on a program that does not compile.
async function record(rec: Recorder, app: string, classpath: string[], main: string, args: string[] = [], mode = LM_CLASS, errors = false) {
  let stderr = "";
  const vfs = new VFS();
  vfs.mount("/", new MemoryBackend());
  vfs.mount("/jdk", rec);
  vfs.mount("/tmp", new MemoryBackend());
  vfs.mount("/app", new NodeBackend(app));
  const vm = new JVM({
    fs: vfs, javaHome: "/jdk", classpath, cwd: "/tmp",
    props: { "java.io.tmpdir": "/tmp", "user.home": "/tmp" },
    stdout: () => {}, stderr: (b) => { stderr += Buffer.from(b).toString(); },
  });
  const code = await vm.run(mode, main, args);
  // an uncaught exception exits with 1 too, but reports no error in a source file
  if (code !== (errors ? 1 : 0) || errors !== stderr.includes(".java:1: error: ")) throw new Error(`${main} exited with ${code}: ${stderr}`);
}
const recorder = new Recorder(new NodeBackend(jdk));
for (const main of ["Hello", "Primes", "Shapes"]) await record(recorder, dist, ["/app/samples"], main, main === "Primes" ? ["100"] : []);

// The programs scripts/packs holds, built into build/packs: a typical program
// run from jars, and a compile with a jar classpath and an annotation processor.
const packs = join(root, "scripts", "packs"), fixtures = join(root, "build", "packs");
rmSync(fixtures, { recursive: true, force: true });
const javacTo = (out: string, ...args: string[]) => execFileSync(hotspot("javac"), ["-d", join(fixtures, out), ...args]);
javacTo("lib", join(packs, "lib", "Lib.java"));
javacTo("proc", join(packs, "proc", "Generate.java"), join(packs, "proc", "GenerateProcessor.java"));
mkdirSync(join(fixtures, "proc", "META-INF", "services"), { recursive: true });
writeFileSync(join(fixtures, "proc", "META-INF", "services", "javax.annotation.processing.Processor"), "proc.GenerateProcessor\n");
javacTo("app", "-cp", join(fixtures, "lib"), join(packs, "App.java"));
cpSync(join(packs, "app.properties"), join(fixtures, "app", "app.properties"));
javacTo("driver", join(packs, "Compile.java"));
for (const d of ["lib", "proc", "app"]) execFileSync(hotspot("jar"), ["cf", join(fixtures, `${d}.jar`), "-C", join(fixtures, d), "."]);
// A bare start from a jar, by class name and as java -jar, reads a few more classes.
execFileSync(hotspot("jar"), ["cfe", join(fixtures, "hello.jar"), "Hello", "-C", join(dist, "samples"), "Hello.class"]);
await record(recorder, fixtures, ["/app/hello.jar"], "Hello");
await record(recorder, fixtures, ["/app/hello.jar"], "/app/hello.jar", [], LM_JAR);
cpSync(join(packs, "src"), join(fixtures, "src"), { recursive: true });
const appRecorder = new Recorder(new NodeBackend(jdk));
await record(appRecorder, fixtures, ["/app/app.jar", "/app/lib.jar"], "App");

// Record what javac reads: the compile above, the one the browser self test
// runs, and the javac command as a page runs it, with and without errors to report.
const javacRecorder = new Recorder(new NodeBackend(jdk));
await record(javacRecorder, fixtures, ["/app/driver"], "Compile", ["/app/lib.jar:/app/proc.jar", "/app/proc.jar", "/tmp", "/app/src/Model.java", "/app/src/Uses.java"]);
const JAVAC = "com.sun.tools.javac.Main";
await record(javacRecorder, dist, [], JAVAC, ["-d", "/tmp/out", ...readdirSync(samples).map((f) => `/app/samples/${f}`)]);
writeFileSync(join(fixtures, "Broken.java"), "class Broken { int f(String s) { retrun s.size() } int g() { return missing; } }\n");
writeFileSync(join(fixtures, "Wrong.java"), "class Wrong { int f(String s) { return s.size(); } int g() { return missing; } String h() { return 1; } }\n");
for (const f of ["Broken", "Wrong"]) await record(javacRecorder, fixtures, [], JAVAC, ["-d", "/tmp/out", `/app/${f}.java`], LM_CLASS, true);
{
  const vfs = new VFS();
  vfs.mount("/", new MemoryBackend());
  vfs.mount("/jdk", javacRecorder);
  vfs.mount("/tmp", new MemoryBackend());
  vfs.mount("/files", new MemoryBackend());
  vfs.mount("/app", new NodeBackend(dist));
  const vm = new JVM({
    fs: vfs, javaHome: "/jdk", classpath: ["/app/selftest"], cwd: "/files",
    props: { "java.io.tmpdir": "/tmp", "user.home": "/files" },
    stdout: () => {}, stderr: (b) => process.stderr.write(b),
  });
  await vm.startLibrary();
  const src = "public class Hi { public static void main(String[] a) { System.out.println(\"hi \" + a.length); } }";
  const r = await vm.callStatic("SelfTest", "compile", ["/files/out", "Hi", src]);
  if (r !== "true ") throw new Error(`javac in the VM failed: ${r}`);
  vm.halt(0);
}

// The snapshot after boot of a page's VM with no options, built from the VM in
// dist/ and its image, so a first visit restores instead of booting.
async function bootSnapshot(): Promise<Uint8Array> {
  const vfs = new VFS();
  vfs.mount("/", new MemoryBackend());
  vfs.mount("/jdk", recorder);
  vfs.mount("/tmp", new MemoryBackend());
  vfs.mount("/files", new MemoryBackend());
  vfs.mount("/app", new NodeBackend(dist));
  let snapshot: Uint8Array | undefined;
  const vm = new JVM({
    fs: vfs, javaHome: "/jdk", classpath: ["/app/samples"], cwd: BROWSER_CWD, props: { ...BROWSER_PROPS },
    // a page's loopback can fetch, which sets the proxy properties
    net: new LoopbackNet(undefined, fetch),
    snapshots: { build: JSON.parse(define.JAVA_WEB_BUILD), load: () => null, wants: () => true, save: (image) => { snapshot = encodeImage(image); }, drop: () => {} },
    stdout: () => {}, stderr: (b) => process.stderr.write(b),
  });
  const code = await vm.run(LM_CLASS, "Hello", []);
  if (code !== 0 || !snapshot) throw new Error(`no boot snapshot: Hello exited with ${code}`);
  return snapshot;
}
const snapshot = await bootSnapshot();

// The JDK code the build ships (src/savedcode.ts): what a VM compiles while
// javac compiles small programs and some of the class library's own sources.
const training = join(root, "build", "train");
rmSync(training, { recursive: true, force: true });
mkdirSync(join(training, "jdk"), { recursive: true });
execFileSync(hotspot("javac"), ["-d", join(training, "classes"), join(root, "scripts", "train", "Train.java")]);
for (const f of [join(packs, "App.java"), join(packs, "Compile.java"), join(packs, "lib", "Lib.java"), join(selftest, "SelfTest.java"), ...readdirSync(samples).map((f) => join(samples, f))]) {
  cpSync(f, join(training, "programs", basename(f)));
}
cpSync(join(fixtures, "src"), join(training, "src"), { recursive: true });
for (const jar of ["lib.jar", "proc.jar"]) cpSync(join(fixtures, jar), join(training, jar));
writeFileSync(join(training, "Broken.java"), readFileSync(join(fixtures, "Broken.java")));
const LIBRARY_SOURCES = ["java.base/java/util/stream/", "java.base/java/util/HashMap.java", "java.base/java/util/TreeMap.java", "java.base/java/util/ArrayList.java", "java.base/java/time/Duration.java"];
execFileSync(hotspot("jar"), ["xf", join(root, "build", "hotspot", "lib", "src.zip"), ...LIBRARY_SOURCES], { cwd: join(training, "jdk") });
const sources = (dir: string) => readdirSync(join(training, dir), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".java")).sort().map((f) => `/app/${dir}/${f}`);
// javac command lines, each after a "--"
const compiles = [
  ["-d", "/tmp/a", "-g", "-Xlint:all", ...sources("programs")],
  ["-d", "/tmp/b", "-cp", "/app/lib.jar:/app/proc.jar", "-processorpath", "/app/proc.jar", ...sources("src")],
  ["-d", "/tmp/c", "--patch-module", "java.base=/app/jdk/java.base", ...sources("jdk/java.base")],
  ["-d", "/tmp/d", "-Xdiags:verbose", "/app/Broken.java"],
].flatMap((command) => ["--", ...command]);
const trainingRecorder = new Recorder(new NodeBackend(jdk));
async function javacCode() {
  const vfs = new VFS();
  vfs.mount("/", new MemoryBackend());
  vfs.mount("/jdk", trainingRecorder);
  vfs.mount("/tmp", new MemoryBackend());
  vfs.mount("/app", new NodeBackend(training));
  let output = "";
  const vm = new JVM({
    fs: vfs, javaHome: "/jdk", classpath: ["/app/classes"], cwd: "/tmp",
    props: { "java.io.tmpdir": "/tmp", "user.home": "/tmp" },
    // only collects the code the run compiles
    shipped: { build: buildName, load: () => null },
    stdout: (b) => { output += Buffer.from(b).toString(); }, stderr: (b) => { output += Buffer.from(b).toString(); },
  });
  const code = await vm.run(LM_CLASS, "Train", compiles);
  if (code !== 0) throw new Error(`the javac training run exited with ${code}: ${output}`);
  const image = vm.codes!.image(buildName);
  image.methods.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.loader - b.loader));
  const json = JSON.stringify(image);
  writeFileSync(join(dist, "jdk", "javac.code.json"), json);
  console.log(`jdk/javac.code.json ${(json.length / 1024).toFixed(0)} KB, ${image.methods.length} methods`);
}
await javacCode();

// Sorted [start, end) spans covering the given ones. Spans less than GAP apart
// join, since a pack entry costs more than a few bytes of filler.
const GAP = 256;
function merge(spans: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [s, e] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + GAP) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}
// the parts of spans that covered leaves out
function subtract(spans: [number, number][], covered: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (let [s, e] of spans) {
    for (const [cs, ce] of covered) {
      if (ce <= s || cs >= e) continue;
      if (cs > s) out.push([s, cs]);
      s = Math.max(s, ce);
      if (s >= e) break;
    }
    if (s < e) out.push([s, e]);
  }
  return out;
}
// the parts of spans inside within
function intersect(spans: [number, number][], within: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [s, e] of spans) {
    for (const [ws, we] of within) {
      const a = Math.max(s, ws), b = Math.min(e, we);
      if (a < b) out.push([a, b]);
    }
  }
  return out;
}
// boot.pack holds what a bare start reads, from a class folder or a jar. app.pack, fetched the first time a
// program reads one of its parts, holds what the typical program reads beyond
// that and every java.base part javac reads. javac.pack holds the rest of what
// javac reads: the compiler's own modules.
const linked = new Set(/^MODULES="(.*)"$/m.exec(readFileSync(join(jdk, "release"), "utf8"))![1].split(" "));
const compiler = merge(moduleRuns(readFileSync(join(jdk, "lib", "modules")))
  .filter(([m]) => m !== "java.base" && linked.has(m)).map(([, s, e]): [number, number] => [s, e]));
const bootRanges = new Map([...recorder.ranges].map(([p, r]) => [p, merge(r)]));
const beyondBoot = (rec: Recorder) => new Map([...rec.ranges].map(([p, r]) => [p, subtract(merge(r), bootRanges.get(p) ?? [])]));
const appRanges = beyondBoot(appRecorder), javacRanges = new Map<string, [number, number][]>();
for (const [p, r] of beyondBoot(javacRecorder)) {
  const own = p === "/lib/modules" ? intersect(r, compiler) : [];
  appRanges.set(p, merge([...(appRanges.get(p) ?? []), ...subtract(r, own)]));
  javacRanges.set(p, own);
}
// The training compiles use more of the compiler. What they read of java.base
// stays out: it would make app.pack larger for every program.
for (const [p, r] of beyondBoot(trainingRecorder)) {
  if (p === "/lib/modules") javacRanges.set(p, merge([...(javacRanges.get(p) ?? []), ...intersect(r, compiler)]));
}
const jdkFiles = new NodeBackend(jdk);
const rangeEntries = (ranges: Map<string, [number, number][]>) =>
  [...ranges].flatMap(([p, spans]) => spans.map(([s, e]): [string, Uint8Array] => [`@${s}:${p}`, jdkFiles.readRange(p, s, e - s)!]));
const appFiles = [...new Set([...appRecorder.seen, ...javacRecorder.seen])].filter((p) => !recorder.seen.has(p)).sort();
const inAppPack = new Set(appFiles);

// A jimage's resources as runs of one module's, [module, start, end) in image
// order. Empty resources and module-info.class are left out: jlink puts the
// latter with the index, and javac reads them all.
function moduleRuns(image: Uint8Array): [string, number, number][] {
  const v = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const count = v.getUint32(16, true);
  const locations = 28 + count * 8, strings = locations + v.getUint32(20, true);
  const resources = strings + v.getUint32(24, true);
  const str = (off: number) => {
    let s = "";
    for (let i = strings + off; image[i]; i++) s += String.fromCharCode(image[i]);
    return s;
  };
  const found: [string, number, number][] = [];
  for (let i = 0; i < count; i++) {
    let p = locations + v.getUint32(28 + count * 4 + i * 4, true);
    const attrs = Array<number>(8).fill(0);
    while (image[p] > 7) {
      const b = image[p++];
      let value = 0;
      for (let n = (b & 7) + 1; n > 0; n--) value = value * 256 + image[p++];
      attrs[b >> 3] = value;
    }
    const size = attrs[6] || attrs[7];
    if (size && !(!attrs[2] && str(attrs[3]) === "module-info")) found.push([str(attrs[1]), resources + attrs[5], resources + attrs[5] + size]);
  }
  const runs: [string, number, number][] = [];
  for (const [module, start, end] of found.sort((a, b) => a[1] - b[1])) {
    const last = runs[runs.length - 1];
    if (last?.[0] === module) last[2] = Math.max(last[2], end);
    else runs.push([module, start, end]);
  }
  return runs;
}

// Where a jimage's directory resources, /modules and /packages and those in
// them, are: one span with no other resource in it.
function directories(image: Uint8Array): [number, number] {
  const tree = new Set(["", "modules", "packages"]);
  const runs = moduleRuns(image);
  const dirs = runs.filter(([m]) => tree.has(m));
  const start = Math.min(...dirs.map(([, s]) => s)), end = Math.max(...dirs.map(([, , e]) => e));
  if (!dirs.length || runs.some(([m, s, e]) => !tree.has(m) && s < end && e > start)) throw new Error("lib/modules has its directories in more than one place");
  return [start, end];
}

// The java.home files go in an image, the files jdk/image/<n>.pack, with the
// index saying where each is, so the worker can stat and list offline. Parts a
// page may never read go in their own images, which a host can leave out: each
// module of lib/modules but java.base in jdk/<module>/, and lib/ct.sym
// (javac --release) in jdk/ct.sym/.
const imageSizes = new Map<string, number>();
// appends data to an image, returning where it starts there
const put = (name: string, data: Uint8Array) => {
  const at = imageSizes.get(name) ?? 0, end = at + data.length;
  mkdirSync(join(dist, "jdk", name), { recursive: true });
  for (let pos = at; pos < end;) {
    const n = Math.floor(pos / IMAGE_PART), next = Math.min(end, (n + 1) * IMAGE_PART);
    appendFileSync(join(dist, "jdk", imageFile(name, n)), data.subarray(pos - at, next - at));
    pos = next;
  }
  imageSizes.set(name, end);
  return at;
};
const lines: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const rel = "/" + relative(jdk, p);
    if (rel === "/legal") continue;
    const st = statSync(p);
    if (st.isDirectory()) {
      lines.push(`d ${rel}`);
      walk(p);
    } else if (rel === "/lib/modules") {
      const data = readFileSync(p);
      const parts: [number, string][] = [];
      let pos = 0;
      for (const [module, start, end] of moduleRuns(data)) {
        if (module === "java.base" || !linked.has(module)) continue;
        if (parts.some(([, m]) => m === module)) throw new Error(`lib/modules has ${module} in more than one place`);
        if (start > pos) parts.push([pos, "image"]);
        parts.push([start, module]);
        pos = end;
      }
      if (pos < data.length) parts.push([pos, "image"]);
      parts.forEach(([start, image], i) => {
        const at = put(image, data.subarray(start, i + 1 < parts.length ? parts[i + 1][0] : data.length));
        lines.push(start ? `p ${rel} ${start} ${image}:${at}` : `f ${rel} ${st.size} ${image}:${at}`);
      });
      const [dirStart, dirEnd] = directories(data);
      lines.push(`t ${rel} ${dirStart} ${dirEnd}`);
    } else {
      const image = rel === "/lib/ct.sym" ? "ct.sym" : "image";
      lines.push(`f ${rel} ${st.size} ${image}:${put(image, readFileSync(p))}${inAppPack.has(rel) ? " app" : ""}`);
    }
  }
};
walk(jdk);
// OpenJDK's licenses and notices ship next to the image as plain files
cpSync(join(jdk, "legal"), join(dist, "jdk", "legal"), { recursive: true, dereference: true });

const enc = new TextEncoder();

function writePack(file: string, entries: [string, Uint8Array][]) {
  const size = entries.reduce((n, [p, d]) => n + 6 + enc.encode(p).length + d.length, 0);
  const pack = new Uint8Array(size);
  const dv = new DataView(pack.buffer);
  let off = 0;
  for (const [p, d] of entries) {
    const name = enc.encode(p);
    dv.setUint16(off, name.length);
    pack.set(name, off + 2);
    off += 2 + name.length;
    dv.setUint32(off, d.length);
    pack.set(d, off + 4);
    off += 4 + d.length;
  }
  writeFileSync(file, pack);
  return `${(size / 1024).toFixed(0)} KB, ${entries.length} files`;
}

// Each line as the length it shares with the line before, then the rest.
function prefixCode(lines: string[]) {
  let previous = "";
  return enc.encode(lines.map((line) => {
    let n = 0;
    while (n < line.length && line[n] === previous[n]) n++;
    // Keep surrogate pairs together when encoding the suffix as UTF-8.
    if (n > 0 && line.charCodeAt(n - 1) >= 0xd800 && line.charCodeAt(n - 1) <= 0xdbff) n--;
    previous = line;
    return `${n} ${line.slice(n)}`;
  }).join("\n"));
}
const lazySpans = (name: string, ranges: Map<string, [number, number][]>): [string, Uint8Array][] => [...ranges].filter(([, r]) => r.length).map(([p, spans]) => {
  const data = new Uint8Array(spans.length * 8);
  const dv = new DataView(data.buffer);
  spans.forEach(([s, e], i) => { dv.setUint32(i * 8, s); dv.setUint32(i * 8 + 4, e); });
  return [`@lazy:${name}:${p}`, data];
});
const boot = writePack(join(dist, "boot.pack"), [
  ...rangeEntries(bootRanges),
  ...lazySpans("app", appRanges),
  ...lazySpans("javac", javacRanges),
  ["/index.prefix", prefixCode(lines)],
  [BOOT_SNAPSHOT, snapshot],
  ...[...recorder.seen].sort().map((p): [string, Uint8Array] => [p, recorder.read(p)!]),
]);
const appPack = writePack(join(dist, "jdk", "app.pack"), [
  ...appFiles.map((p): [string, Uint8Array] => [p, jdkFiles.read(p)!]),
  ...rangeEntries(appRanges),
]);
const javacPack = writePack(join(dist, "jdk", "javac.pack"), rangeEntries(javacRanges));
const mb = (n: number) => `${(n / 2 ** 20).toFixed(0)} MB`;
const others = [...imageSizes].filter(([n]) => n !== "image").reduce((n, [, size]) => n + size, 0);
console.log(`dist/ ready: boot snapshot ${(snapshot.length / 1024).toFixed(0)} KB, boot.pack ${boot}, jdk/app.pack ${appPack}, jdk/javac.pack ${javacPack}, jdk/image/ ${mb(imageSizes.get("image")!)}, ${imageSizes.size - 1} more images ${mb(others)}`);
