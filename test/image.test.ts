// The Node backend over the packaged image (boot.pack and the images in jdk/),
// and dist/node.js, the Node entry `pnpm build` makes; those tests skip until
// dist/ is built.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ImageBackend } from "../src/image.ts";
import { HttpBackend, IMAGE_PART, imageFile, imagePart, listIndex, packedRange, parsePack } from "../src/browser/http.ts";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const enc = new TextEncoder();

// the boot.pack layout: [u16 path length][path][u32 size][bytes], repeated
function pack(entries: [string, string | Uint8Array][]): Uint8Array {
  const parts: number[] = [];
  for (const [p, d] of entries) {
    const name = enc.encode(p), data = typeof d === "string" ? enc.encode(d) : d;
    parts.push(name.length >> 8, name.length & 255, ...name);
    parts.push(data.length >>> 24, (data.length >> 16) & 255, (data.length >> 8) & 255, data.length & 255, ...data);
  }
  return Uint8Array.from(parts);
}

// writes an image, cut into the files the build makes
function writeImage(dir: string, name: string, data: string | Uint8Array) {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  mkdirSync(join(dir, "jdk", name), { recursive: true });
  for (let n = 0; n * IMAGE_PART < bytes.length; n++) writeFileSync(join(dir, "jdk", imageFile(name, n)), bytes.subarray(n * IMAGE_PART, (n + 1) * IMAGE_PART));
}

test("ImageBackend reads the index, packed files and module images", (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (m: string) => warnings.push(m));
  const dir = mkdtempSync(join(tmpdir(), "jw-image-"));
  try {
    writeImage(dir, "image", "BOOTabcdef");
    writeImage(dir, "jdk.other", "XYZ");
    writeFileSync(join(dir, "boot.pack"), pack([
      ["/index.txt", "d /lib\nf /lib/boot 4 image:0\nf /lib/rest 6 image:4\nf /lib/cut 6 jdk.other:1\nd /modules\nd /modules/jdk.other\nf /modules/jdk.other/x 3 jdk.other:0"],
      ["/lib/boot", "BOOT"],
      // a packed part of /lib/rest, which reads come from before the image
      ["@1:/lib/rest", "BCD"],
    ]));
    const b = new ImageBackend(dir);
    assert.deepEqual(b.stat("/lib"), { dir: true, size: 0, mtime: 0 });
    assert.deepEqual(b.stat("/lib/rest"), { dir: false, size: 6, mtime: 0 });
    assert.equal(b.stat("/lib/none"), null);
    assert.deepEqual(b.list("/lib"), ["boot", "rest", "cut"]);
    assert.deepEqual(b.list("/"), ["lib", "modules"]);
    assert.equal(b.list("/lib/boot"), null);
    const text = (d: Uint8Array | null) => d && new TextDecoder().decode(d);
    assert.equal(text(b.read("/lib/boot")), "BOOT");
    assert.equal(text(b.read("/lib/rest")), "abcdef");
    assert.equal(text(b.readRange("/lib/rest", 1, 2)), "BC");
    assert.equal(text(b.readRange("/lib/rest", 3, 2)), "de");
    // a range is cut at the file's end, not read into the next file
    assert.equal(text(b.readRange("/lib/boot", 2, 10)), "OT");
    assert.equal(text(b.readRange("/lib/rest", 4, 10)), "ef");
    assert.equal(text(b.read("/modules/jdk.other/x")), "XYZ");
    assert.equal(b.read("/lib"), null);
    // past the end of a damaged image
    assert.equal(b.read("/lib/cut"), null);
    assert.deepEqual(warnings, [`java-web: cannot read ${join(dir, "jdk", "jdk.other")}, so the classes in it do not load`]);
    rmSync(join(dir, "jdk", "image"), { recursive: true });
    assert.throws(() => new ImageBackend(dir), /no packaged JDK image/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file split across images reads from each part, and a left-out part reads as missing", (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (m: string) => warnings.push(m));
  const dir = mkdtempSync(join(tmpdir(), "jw-image-"));
  try {
    // /lib/modules is "HEAD" "MOD" "TAIL": the middle in its own image
    writeImage(dir, "image", "xHEADTAIL");
    writeImage(dir, "jdk.other", "MOD");
    const boot = pack([["/index.prefix", "0 d /lib\n0 f /lib/modules 11 image:1\n0 p /lib/modules 4 jdk.other:0\n15 7 image:5"]]);
    writeFileSync(join(dir, "boot.pack"), boot);
    const text = (d: Uint8Array | null) => d && new TextDecoder().decode(d);
    const b = new ImageBackend(dir);
    assert.equal(text(b.read("/lib/modules")), "HEADMODTAIL");
    assert.equal(text(b.readRange("/lib/modules", 2, 4)), "ADMO");
    assert.equal(text(b.readRange("/lib/modules", 5, 20)), "ODTAIL");
    rmSync(join(dir, "jdk", "jdk.other"), { recursive: true });
    const left = new ImageBackend(dir);
    assert.equal(text(left.readRange("/lib/modules", 7, 4)), "TAIL");
    assert.equal(left.readRange("/lib/modules", 4, 3), null);
    assert.equal(left.readRange("/lib/modules", 5, 1), null);
    assert.deepEqual(warnings, [`java-web: cannot read ${join(dir, "jdk", "jdk.other")}, so the classes in it do not load`]);
    const image = parsePack(boot.buffer as ArrayBuffer);
    assert.deepEqual(imagePart(image, "/lib/modules", 0), { image: "/image", at: 1, len: 4 });
    assert.deepEqual(imagePart(image, "/lib/modules", 5), { image: "/jdk.other", at: 1, len: 2 });
    assert.deepEqual(imagePart(image, "/lib/modules", 8), { image: "/image", at: 6, len: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a VM keeps reading the image it started with when an upgrade replaces it", () => {
  const dir = mkdtempSync(join(tmpdir(), "jw-image-"));
  try {
    // long enough for two files, read only once both are replaced
    const image = (s: string) => s.padEnd(IMAGE_PART, "-") + s;
    writeImage(dir, "image", image("OLD!"));
    writeFileSync(join(dir, "boot.pack"), pack([["/index.txt", `d /lib\nf /lib/x 4 image:0\nf /lib/y 4 image:${IMAGE_PART}\nf /lib/both 6 image:${IMAGE_PART - 2}`]]));
    const text = (d: Uint8Array | null) => d && new TextDecoder().decode(d);
    const before = new ImageBackend(dir);
    assert.equal(text(before.read("/lib/x")), "OLD!");
    // as a package manager replaces a file: a new one renamed over it
    writeImage(dir, "new", image("NEW!"));
    for (const n of [0, 1]) renameSync(join(dir, "jdk", imageFile("new", n)), join(dir, "jdk", imageFile("image", n)));
    const after = new ImageBackend(dir);
    assert.deepEqual([after.read("/lib/x"), after.read("/lib/y"), after.read("/lib/both")].map(text), ["NEW!", "NEW!", "--NEW!"]);
    assert.deepEqual([before.readRange("/lib/x", 0, 4), before.read("/lib/y"), before.read("/lib/both")].map(text), ["OLD!", "OLD!", "--OLD!"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compact index keeps paths, sizes, offsets, and directory order", () => {
  const buf = pack([["/index.prefix", "0 d /lib\n0 f /lib/one 3 image:0\n7 two 4 image:3 javac\n0 d /modules"]]);
  const image = parsePack(buf.buffer as ArrayBuffer);
  assert.deepEqual([...image.index!], [["/", -1], ["/lib", -1], ["/lib/one", 3], ["/lib/two", 4], ["/modules", -1]]);
  assert.deepEqual(listIndex(image.index!, "/lib"), ["one", "two"]);
  assert.deepEqual(image.offsets.get("/lib/two"), { image: "/image", at: 3 });
  assert.equal(image.lazy.get("/lib/two"), "javac");
});

test("packed image ranges are found by offset, and each lazy pack lists its own", () => {
  const spans = new Uint8Array(16);
  const dv = new DataView(spans.buffer);
  [100, 110, 200, 205].forEach((v, i) => dv.setUint32(i * 4, v));
  const buf = pack([
    ["@10:/lib/modules", "abcdef"],
    ["@0:/lib/modules", "0123"],
    ["@50:/lib/modules", "XY"],
    ["@lazy:javac:/lib/modules", spans],
    ["@lazy:app:/lib/modules", spans.slice(0, 8)],
  ]);
  const image = parsePack(buf.buffer as ArrayBuffer);
  const text = (d: Uint8Array | undefined) => d && new TextDecoder().decode(d);
  assert.equal(image.files.size, 0);
  assert.equal(text(packedRange(image, "/lib/modules", 1, 3)), "123");
  assert.equal(text(packedRange(image, "/lib/modules", 12, 4)), "cdef");
  assert.equal(text(packedRange(image, "/lib/modules", 50, 2)), "XY");
  // across two parts, past a part's end, or between parts: not packed
  assert.equal(packedRange(image, "/lib/modules", 3, 8), undefined);
  assert.equal(packedRange(image, "/lib/modules", 14, 3), undefined);
  assert.equal(packedRange(image, "/lib/modules", 30, 1), undefined);
  assert.equal(packedRange(image, "/lib/other", 0, 1), undefined);
  assert.deepEqual(image.lazyRanges.get("/lib/modules"), [{ name: "javac", spans: [100, 110, 200, 205] }, { name: "app", spans: [100, 110] }]);
});

const node = join(root, "dist", "node.js");
const skip = existsSync(node) ? false : "run `pnpm build` first";
const out = join(root, "build", "test-image");

test("dist/node.js and the java-web command run a program as HotSpot does", { skip }, () => {
  mkdirSync(out, { recursive: true });
  spawnSync(hotspot("javac"), ["-d", out, join(root, "test", "java", "Collections.java")], { stdio: "inherit" });
  const ref = spawnSync(hotspot("java"), ["-cp", out, "Collections"], { encoding: "utf8" });
  for (const entry of [node, join(root, "dist", "cli.js")]) {
    const got = spawnSync(process.execPath, [entry, "-cp", out, "Collections"], { encoding: "utf8" });
    assert.deepEqual({ stdout: got.stdout, stderr: got.stderr, code: got.status }, { stdout: ref.stdout, stderr: ref.stderr, code: ref.status }, entry);
  }
});

test("dist/node.js starts child processes", { skip: skip || process.platform !== "linux" }, () => {
  mkdirSync(out, { recursive: true });
  spawnSync(hotspot("javac"), ["-d", out, join(root, "test", "java", "Processes.java")], { stdio: "inherit" });
  const ref = spawnSync(hotspot("java"), ["-cp", out, "Processes"], { encoding: "utf8" });
  const got = spawnSync(process.execPath, [node, "-cp", out, "Processes"], { encoding: "utf8", timeout: 120_000 });
  assert.equal(got.error, undefined);
  assert.deepEqual({ stdout: got.stdout, stderr: got.stderr, code: got.status }, { stdout: ref.stdout, stderr: ref.stderr, code: ref.status });
});

test("dist/node.js exports runNode, and javac runs on the packaged image", { skip }, async () => {
  mkdirSync(out, { recursive: true });
  spawnSync(hotspot("javac"), ["-d", out, join(root, "test", "java", "Javac.java")], { stdio: "inherit" });
  const ref = spawnSync(hotspot("java"), ["-cp", out, "Javac"], { encoding: "utf8" });
  const { runNode } = await import(node);
  const stdout: Uint8Array[] = [];
  const code = await runNode({ classpath: [out], mainClass: "Javac", stdout: (b: Uint8Array) => stdout.push(b) });
  assert.equal(Buffer.concat(stdout).toString("utf8"), ref.stdout);
  assert.equal(code, ref.status);
});

test("dist/node.js loads the code its build shipped only for javac", { skip }, () => {
  const debug = (cp: string, main: string) => spawnSync(process.execPath, [node, "--debug", "-cp", cp, main], {
    encoding: "utf8", env: { ...process.env, JAVA_WEB_SNAPSHOT_DIR: "" }, maxBuffer: 1 << 26,
  });
  mkdirSync(out, { recursive: true });
  spawnSync(hotspot("javac"), ["-d", out, join(root, "test", "java", "Javac.java")], { stdio: "inherit" });
  const ref = spawnSync(hotspot("java"), ["-cp", out, "Javac"], { encoding: "utf8" });
  const javac = debug(out, "Javac");
  assert.equal(javac.stdout, ref.stdout);
  assert.match(javac.stderr, /shipped code loaded: [1-9]/);
  const hello = debug(join(root, "dist", "samples"), "Hello");
  assert.equal(hello.status, 0);
  assert.doesNotMatch(hello.stderr, /shipped code loaded/);
});

// A copy of dist/ without jdk/jdk.localedata/, as a host may serve it.
function leftOut(): string {
  const dir = join(root, "build", "test-left-out");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "jdk"), { recursive: true });
  // copied, so its own directory is this one
  for (const f of ["node.js", "boot.pack"]) copyFileSync(join(root, "dist", f), join(dir, f));
  for (const f of readdirSync(join(root, "dist", "jdk"))) {
    if (f !== "jdk.localedata") symlinkSync(join(root, "dist", "jdk", f), join(dir, "jdk", f));
  }
  return dir;
}

test("a module whose image file is left out is in no jrt:/ directory, and the rest of the image reads", { skip }, () => {
  const classes = join(out, "jrt-walk");
  mkdirSync(classes, { recursive: true });
  spawnSync(hotspot("javac"), ["-d", classes, join(root, "test", "image", "JrtWalk.java")], { stdio: "inherit" });
  const env = { ...process.env, JAVA_WEB_SNAPSHOT_DIR: "" };
  const walk = (entry: string) => spawnSync(process.execPath, [entry, "-cp", classes, "JrtWalk"], { encoding: "utf8", env, timeout: 600_000 });
  const expect = (listed: boolean) => [
    `jdk.localedata in /modules: ${listed}`, `jdk.localedata in /packages: ${listed}`,
    "modules in /packages are in /modules: true", "java.base files: true", "failed reads: 0", "",
  ].join("\n");
  const dir = leftOut();
  try {
    const got = walk(join(dir, "node.js"));
    assert.deepEqual({ stdout: got.stdout, stderr: got.stderr, code: got.status }, { stdout: expect(false), stderr: "", code: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const all = walk(node);
  assert.deepEqual({ stdout: all.stdout, stderr: all.stderr, code: all.status }, { stdout: expect(true), stderr: "", code: 0 });
});

// A synchronous XMLHttpRequest that serves dir/jdk/ and logs each request to calls
function jdkXhr(dir: string, calls: string[]) {
  return class {
    status = 404;
    response = new ArrayBuffer(0);
    private method = "";
    private path = "";
    open(method: string, url: string) { this.method = method; this.path = new URL(url).pathname.slice("/jdk".length); }
    getResponseHeader() { return null; }
    send() {
      calls.push(`${this.method} ${this.path}`);
      const file = join(dir, "jdk", this.path);
      if (!existsSync(file)) return;
      const data = readFileSync(file);
      this.status = 200;
      if (this.method === "HEAD") return;
      this.response = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    }
  };
}

test("the browser backend hides a module the server lacks as the Node one does", { skip }, (t) => {
  t.mock.method(console, "warn", () => {});
  const dir = leftOut();
  const calls: string[] = [];
  const XHR = jdkXhr(dir, calls);
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: XHR });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    rmSync(dir, { recursive: true, force: true });
  });
  const boot = readFileSync(join(dir, "boot.pack"));
  const image = parsePack(boot.buffer.slice(boot.byteOffset, boot.byteOffset + boot.byteLength));
  const [start, end] = image.dirs.get("/lib/modules")!;
  const backend = new HttpBackend("https://example.test/jdk/", image);
  const http = backend.readRange("/lib/modules", start, end - start);
  const local = new ImageBackend(dir).readRange("/lib/modules", start, end - start);
  const full = new ImageBackend(join(root, "dist")).readRange("/lib/modules", start, end - start);
  assert.ok(http && local && full);
  assert.notDeepEqual(local, full);
  assert.deepEqual(http, local);
  // each module's image is asked for once
  const heads = calls.filter((c) => c.startsWith("HEAD"));
  assert.ok(heads.includes("HEAD /jdk.localedata/0.pack"));
  assert.equal(new Set(heads).size, heads.length);
  const before = calls.length;
  assert.deepEqual(backend.readRange("/lib/modules", start, end - start), local);
  assert.equal(calls.length, before);
});

test("the browser backend learns which module files the server has in parallel, before a listing", { skip }, async (t) => {
  t.mock.method(console, "warn", () => {});
  const dir = leftOut();
  const sync: string[] = [];
  const XHR = jdkXhr(dir, sync);
  let inFlight = 0, most = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(init?.method, "HEAD");
    most = Math.max(most, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return new Response(null, { status: existsSync(join(dir, "jdk", new URL(url).pathname.slice("/jdk".length))) ? 200 : 404 });
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: XHR });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    rmSync(dir, { recursive: true, force: true });
  });
  const boot = readFileSync(join(dir, "boot.pack"));
  const image = parsePack(boot.buffer.slice(boot.byteOffset, boot.byteOffset + boot.byteLength));
  const [start, end] = image.dirs.get("/lib/modules")!;
  const backend = new HttpBackend("https://example.test/jdk/", image);
  await backend.checkImages();
  assert.ok(most > 1);
  assert.deepEqual(backend.readRange("/lib/modules", start, end - start), new ImageBackend(dir).readRange("/lib/modules", start, end - start));
  assert.deepEqual(sync.filter((c) => c.startsWith("HEAD")), []);
});
