import { test } from "node:test";
import assert from "node:assert/strict";
import { addIndex, HttpBackend, PackIndex } from "../src/browser/http.ts";
import type { Pack } from "../src/browser/http.ts";

// files fetched ahead: none, unless a test serves them
globalThis.fetch = () => Promise.reject(new Error("offline"));

test("HTTP file reads preserve reserved characters in filenames", (t) => {
  const files = new Map([
    ["/app/a#b.txt", new Uint8Array([1, 2, 3])],
    ["/app/a?b.txt", new Uint8Array([4, 5, 6])],
    ["/app/a%20b.txt", new Uint8Array([7, 8, 9])],
    ["/app/a\\b-é.txt", new Uint8Array([10, 11, 12])],
  ]);
  class XHR {
    status = 404;
    response = new ArrayBuffer(0);
    private url!: URL;
    private range = false;
    open(_method: string, url: string) { this.url = new URL(url); }
    setRequestHeader() { this.range = true; }
    getResponseHeader(name: string) {
      if (name === "Content-Length") return "3";
      if (name === "Content-Range" && this.range) return "bytes 0-2/3";
      return null;
    }
    send() {
      const data = files.get(decodeURIComponent(this.url.pathname));
      if (!data || this.url.search || this.url.hash) return;
      this.status = this.range ? 206 : 200;
      this.response = data.slice().buffer;
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: XHR });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  });

  for (const [path, data] of files) {
    const name = path.slice("/app".length);
    const backend = new HttpBackend("https://example.test/app");
    assert.equal(backend.stat(name)?.size, data.length, path);
    assert.deepEqual(backend.read(name), data, path);
    assert.deepEqual(new HttpBackend("https://example.test/app").readRange(name, 1, 1), data.subarray(1, 2), path);
  }
});

test("class metadata and contents use one request without Content-Length", (t) => {
  const calls: string[] = [];
  class XHR {
    status = 404;
    response = new ArrayBuffer(0);
    private method = "";
    private url = "";
    open(method: string, url: string) { this.method = method; this.url = url; }
    getResponseHeader(name: string) { return name === "Content-Type" ? "text/html" : null; }
    send() {
      calls.push(`${this.method} ${this.url}`);
      if (this.url.endsWith("/Found.class")) {
        this.status = 200;
        this.response = Uint8Array.of(1, 2, 3).buffer;
      }
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: XHR });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  });
  const backend = new HttpBackend("https://example.test/app");
  assert.deepEqual(backend.stat("/Found.class"), { dir: false, size: 3, mtime: 0 });
  assert.deepEqual(backend.read("/Found.class"), Uint8Array.of(1, 2, 3));
  assert.equal(backend.stat("/Missing.class"), null);
  assert.equal(backend.read("/Missing.class"), null);
  assert.deepEqual(backend.stat("/folder"), { dir: true, size: 0, mtime: 0 });
  // the site has no listing at its root, so no other directory is asked for one
  assert.deepEqual(calls, [
    "GET https://example.test/app/Found.class", "GET https://example.test/app/Missing.class",
    "GET https://example.test/app/java-web.list", "HEAD https://example.test/app/folder",
  ]);
});

test("directory listings list directories and say what is in them", (t) => {
  const enc = new TextEncoder();
  const files = new Map<string, Uint8Array>([
    ["/app/java-web.list", enc.encode("java-web.list\nconfig.ini\nplugins/\n")],
    ["/app/plugins/java-web.list", enc.encode("a.jar\r\nb_1.0/\r\n")],
    ["/app/plugins/a.jar", Uint8Array.of(1, 2, 3, 4)],
  ]);
  const calls: string[] = [];
  class XHR {
    status = 404;
    response = new ArrayBuffer(0);
    private method = "";
    private url!: URL;
    open(method: string, url: string) { this.method = method; this.url = new URL(url); }
    getResponseHeader(name: string) { return name === "Content-Length" ? String(files.get(this.url.pathname)?.length ?? 0) : null; }
    send() {
      calls.push(`${this.method} ${this.url.pathname}`);
      const data = files.get(this.url.pathname);
      if (!data) return;
      this.status = 200;
      if (this.method === "GET") this.response = data.slice().buffer;
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: XHR });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  });
  const backend = new HttpBackend("https://example.test/app");
  assert.deepEqual(backend.list("/"), ["config.ini", "plugins"]);
  assert.deepEqual(backend.list("/plugins"), ["a.jar", "b_1.0"]);
  assert.deepEqual(backend.stat("/plugins"), { dir: true, size: 0, mtime: 0 });
  assert.deepEqual(backend.stat("/plugins/b_1.0"), { dir: true, size: 0, mtime: 0 });
  assert.deepEqual(backend.stat("/plugins/a.jar"), { dir: false, size: 4, mtime: 0 });
  assert.equal(backend.stat("/plugins/c.jar"), null);
  // a directory without a listing cannot be listed
  assert.equal(backend.list("/plugins/b_1.0"), null);
  assert.deepEqual(calls, [
    "GET /app/java-web.list", "GET /app/plugins/java-web.list", "HEAD /app/plugins/a.jar", "GET /app/plugins/b_1.0/java-web.list",
  ]);
});

test("a listing root under a subpath turns on listings below it and nowhere else", (t) => {
  const enc = new TextEncoder();
  const files = new Map<string, Uint8Array>([
    // the origin root's listing belongs to another site
    ["/java-web.list", enc.encode("other/\n")],
    ["/sub/java-web.list", enc.encode("plugins/\n")],
    ["/sub/plugins/java-web.list", enc.encode("a.jar\n")],
  ]);
  const calls: string[] = [];
  class XHR {
    status = 404;
    response = new ArrayBuffer(0);
    private method = "";
    private url!: URL;
    open(method: string, url: string) { this.method = method; this.url = new URL(url); }
    getResponseHeader() { return null; }
    send() {
      calls.push(`${this.method} ${this.url.pathname}`);
      const data = files.get(this.url.pathname);
      if (!data) return;
      this.status = 200;
      this.response = data.slice().buffer;
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: XHR });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  });
  const backend = new HttpBackend("https://example.test/", undefined, "/sub");
  assert.deepEqual(backend.list("/sub/plugins"), ["a.jar"]);
  assert.deepEqual(backend.list("/sub"), ["plugins"]);
  assert.equal(backend.stat("/sub/missing"), null);
  assert.equal(backend.list("/"), null);
  assert.equal(backend.list("/other"), null);
  assert.equal(backend.list("/subway"), null);
  assert.deepEqual(calls, ["GET /sub/java-web.list", "GET /sub/plugins/java-web.list"]);
});

test("a file split across image files reads each part by range, and a missing one warns once", (t) => {
  // /lib/modules is "HEAD" "MOD" "TAIL", the middle in jdk.other.jar, which the server lacks at first
  const files = new Map([["/jdk/image.jar", new TextEncoder().encode("xHEADTAIL")], ["/jdk/jdk.other.jar", new TextEncoder().encode("MOD")]]);
  const calls: string[] = [];
  class XHR {
    status = 404;
    response = new ArrayBuffer(0);
    private url!: URL;
    private range: [number, number] | null = null;
    open(_method: string, url: string) { this.url = new URL(url); }
    setRequestHeader(_name: string, value: string) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(value)!;
      this.range = [+m[1], +m[2]];
    }
    getResponseHeader() { return null; }
    send() {
      calls.push(this.url.pathname);
      const data = files.get(this.url.pathname);
      if (!data || !this.range) return;
      this.status = 206;
      this.response = data.slice(this.range[0], this.range[1] + 1).buffer;
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: XHR });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (m: string) => warnings.push(m));
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  });
  const pack = (): Pack => {
    const p: Pack = { files: new Map(), index: new PackIndex(), lazy: new Map(), offsets: new Map(), parts: new Map(), ranges: new Map(), lazyRanges: new Map(), dirs: new Map() };
    addIndex(p, "d /lib\nf /lib/modules 11 image:1\np /lib/modules 4 jdk.other:0\np /lib/modules 7 image:5");
    return p;
  };
  const text = (d: Uint8Array | null) => d && new TextDecoder().decode(d);
  const b = new HttpBackend("https://example.test/jdk", pack());
  assert.equal(text(b.readRange("/lib/modules", 0, 11)), "HEADMODTAIL");
  assert.equal(text(b.readRange("/lib/modules", 5, 4)), "ODTA");
  files.delete("/jdk/jdk.other.jar");
  const left = new HttpBackend("https://example.test/jdk", pack());
  assert.equal(text(left.readRange("/lib/modules", 7, 4)), "TAIL");
  calls.length = 0;
  assert.equal(left.readRange("/lib/modules", 4, 3), null);
  assert.equal(left.readRange("/lib/modules", 5, 1), null);
  assert.deepEqual(calls, ["/jdk/jdk.other.jar"]);
  assert.deepEqual(warnings, ["java-web: https://example.test/jdk/jdk.other.jar is missing, so the classes in it do not load"]);
});

test("small files are fetched while others are sized, up to a number that nothing reads", async (t) => {
  const calls: string[] = [];
  class XHR {
    status = 0;
    response = new ArrayBuffer(0);
    private call = "";
    private size = 0;
    open(method: string, url: string) {
      this.call = `${method} ${new URL(url).pathname}`;
      this.size = url.endsWith("big.bin") ? 1 << 20 : 3;
      this.status = url.endsWith("/java-web.list") ? 404 : 200;
    }
    getResponseHeader(name: string) { return name === "Content-Length" ? String(this.size) : null; }
    send() {
      calls.push(this.call);
      this.response = Uint8Array.of(7, 7, 7).buffer;
    }
  }
  let inFlight = 0, most = 0;
  let serve = () => new Response(Uint8Array.of(1, 2, 3));
  t.mock.method(globalThis, "fetch", async (url: string) => {
    most = Math.max(most, ++inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    calls.push(`ahead ${new URL(url).pathname}`);
    return serve();
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: XHR });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  });
  // no request under way, and none started since the last look
  const settled = async () => {
    for (let seen = -1; inFlight > 0 || seen !== calls.length;) {
      seen = calls.length;
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const backend = new HttpBackend("https://example.test/app");
  for (const f of ["/a.txt", "/b.txt", "/big.bin"]) backend.stat(f);
  // not there yet: read as before
  assert.deepEqual(backend.read("/a.txt"), Uint8Array.of(7, 7, 7));
  await settled();
  const before = calls.length;
  assert.deepEqual(backend.read("/a.txt"), Uint8Array.of(7, 7, 7));
  assert.deepEqual(backend.read("/b.txt"), Uint8Array.of(1, 2, 3));
  assert.equal(calls.length, before);
  assert.ok(!calls.includes("ahead /app/big.bin"));

  // sizes n files and returns how many of them were fetched
  let sized = 0;
  const size = async (n: number) => {
    const from = calls.length;
    for (let i = 0; i < n; i++) backend.stat(`/${sized++}.txt`);
    await settled();
    return calls.slice(from).filter((c) => c.startsWith("ahead ")).length;
  };
  // failed fetches and files larger than announced leave room for others
  serve = () => new Response(null, { status: 503 });
  assert.equal(await size(70), 64);
  serve = () => new Response(new Uint8Array(1 << 17));
  assert.equal(await size(70), 64);
  serve = () => new Response(Uint8Array.of(1, 2, 3));
  assert.equal(await size(200), 64);
  assert.equal(await size(5), 0);
  // a read makes room for one more
  backend.read("/140.txt");
  assert.equal(await size(5), 1);
  assert.ok(most > 1 && most <= 4);
});
