// Page-side API. Load java-web.js with a script tag, then:
//
//   await cheerpjInit();
//   cheerpjCreateDisplay(800, 600);
//   await cheerpjRunJar("/app/app.jar");
//
// The names match CheerpJ so existing pages can switch. /app/ maps to the
// web server root, /files/ is writable storage, /str/ holds strings added
// with cheerpOSAddStringFile.

import { Bridge, messageOf, nativeTable } from "../bridge.ts";
import type { LibraryReply, LibraryRequest } from "../library.ts";
import { heapSize } from "../heapsize.ts";
import type { FromWorker, ToWorker } from "./protocol.ts";

const LM_CLASS = 1, LM_JAR = 2;

export interface InitOptions {
  // accepted for CheerpJ compatibility and ignored
  version?: number;
  status?: string;
  preloadResources?: unknown;
  // called with the bytes of the runtime downloaded so far and in all
  preloadProgress?: (done: number, total: number) => void;
  // "key=value" strings, as in CheerpJ
  javaProperties?: string[];
  // what InetAddress.getLocalHost() reports
  hostName?: string;
  // "KEY=value" strings that System.getenv() returns, as in CheerpJ
  env?: string[];
  // load the formats and names of locales other than English
  localeData?: boolean;
  // save library VMs once their calls have warmed them up, and restore them on later starts
  warmSnapshot?: boolean;
  // log VM events (snapshots, missing natives) to the console, as --debug does under Node
  debug?: boolean;
  // what Runtime.maxMemory() reports and the cap on live Java memory: bytes, or "256m" as in -Xmx
  maxHeap?: number | string;
  // where java-web.js, the worker and jdk/ live; defaults to the script's directory
  runtime?: string;
  // the folder under /app/ whose java-web.list turns on listings for it and the folders below it; defaults to /app/
  listingRoot?: string;
  // receives output instead of the page console element
  onOutput?: (text: string, stream: "stdout" | "stderr") => void;
  // native methods as in CheerpJ: Java_pkg_Class_method(lib, this, ...args), may be async
  natives?: Record<string, (lib: object, ...args: any[]) => unknown>;
  // share 127.0.0.1 with the VMs of other same-origin frames on the page that set it too
  sharedLoopback?: boolean;
  // the options of -agentlib:jdwp=, to serve a debugger in each program run
  jdwp?: string;
  // -javaagent options, "<jar>[=<options>]" each, for each program run
  javaAgents?: string[];
}

const inPage = typeof document !== "undefined";

function keyValues(list: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of list) {
    const eq = p.indexOf("=");
    out[eq < 0 ? p : p.slice(0, eq)] = eq < 0 ? "" : p.slice(eq + 1);
  }
  return out;
}

// about:blank frames have no location of their own but inherit the base URL.
// A Web Worker has no document; the stack names the script that importScripts loaded.
const scriptUrl = inPage
  ? (document.currentScript as HTMLScriptElement | null)?.src || document.baseURI
  : /(https?:\/\/[^\s)]+?|blob:[^\s)]+?):\d+:\d+/.exec(new Error().stack ?? "")?.[1] ?? self.location.href;
const baseUrl = () => (inPage ? document.baseURI : self.location.href);

let worker: Worker | null = null;
let ready: Promise<void> | null = null;
// settles once cheerpjInit has been called and the worker is ready
let initStarted!: (p: Promise<void>) => void;
const initDone = new Promise<void>((resolve) => (initStarted = resolve));
// ids of runs, libraries and requests
let nextRun = 1;
const runs = new Map<number, (code: number) => void>();
let output: InitOptions["onOutput"] | null = null;
let display: HTMLElement | null = null;
let appBase = "";
const decoders = { 1: new TextDecoder(), 2: new TextDecoder() };

function send(m: ToWorker, transfer: Transferable[] = []) {
  worker!.postMessage(m, transfer);
}

function consoleElement(): HTMLElement | null {
  return inPage ? document.getElementById("console") ?? display : null;
}

// The browser console gets whole lines, so print("a"); print("b") logs "ab".
// A partial line that stays for 100 ms is logged anyway.
const partial = { stdout: "", stderr: "" };
const partialTimer: Partial<Record<"stdout" | "stderr", ReturnType<typeof setTimeout>>> = {};

function logLines(stream: "stdout" | "stderr", text: string) {
  const log = stream === "stderr" ? console.error : console.log;
  const lines = (partial[stream] + text).split("\n");
  partial[stream] = lines.pop()!;
  for (const line of lines) log(line);
  clearTimeout(partialTimer[stream]);
  if (partial[stream]) partialTimer[stream] = setTimeout(() => flushLog(stream), 100);
}

function flushLog(stream: "stdout" | "stderr") {
  clearTimeout(partialTimer[stream]);
  if (!partial[stream]) return;
  (stream === "stderr" ? console.error : console.log)(partial[stream]);
  partial[stream] = "";
}

function write(text: string, stream: "stdout" | "stderr") {
  if (output) return output(text, stream);
  const el = consoleElement();
  if (el) {
    const span = document.createElement("span");
    if (stream === "stderr") span.style.color = "#c33";
    span.textContent = text;
    el.appendChild(span);
  }
  logLines(stream, text);
}

// Hands a file Java wrote under /files/downloads/ to the browser's downloads.
function download(name: string, data: Uint8Array<ArrayBuffer>) {
  if (!inPage) return;
  const url = URL.createObjectURL(new Blob([data]));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// System.loadLibrary("name"): imports name.js and takes its default export as natives.
async function loadLibrary(id: number, path: string, bytes?: Uint8Array<ArrayBuffer>) {
  try {
    if (!bytes && !path.startsWith("/app/")) throw new Error("no bytes for a module outside /app/");
    const url = bytes ? URL.createObjectURL(new Blob([bytes], { type: "text/javascript" })) : new URL(path.slice("/app/".length), appBase).href;
    let mod: any;
    try {
      mod = await import(url);
    } finally {
      if (bytes) URL.revokeObjectURL(url);
    }
    const table = nativeTable(mod);
    Object.assign(natives, table);
    send({ type: "libraryLoaded", id, names: Object.keys(table) });
  } catch (e) {
    send({ type: "libraryLoaded", id, error: e instanceof Error ? e.message : String(e) });
  }
}

// Reads a response, reporting progress. The length of a compressed body is
// the compressed size, so the count stops at it. With no length, total is 0
// until the last report.
async function readBody(res: Response, progress: InitOptions["preloadProgress"]): Promise<ArrayBuffer> {
  if (!progress || !res.body) return res.arrayBuffer();
  const total = Number(res.headers.get("content-length")) || 0;
  const chunks: Uint8Array[] = [];
  let done = 0;
  const reader = res.body.getReader();
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    chunks.push(r.value);
    done += r.value.length;
    progress(total ? Math.min(done, total) : done, total);
  }
  progress(total || done, total || done);
  const all = new Uint8Array(done);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return all.buffer;
}

async function fetchBootPack(url: URL, progress: InitOptions["preloadProgress"]) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`cannot load ${res.url}: ${res.status}`);
  const data = await readBody(res, progress);
  send({ type: "bootPack", data }, [data]);
}

export function cheerpjInit(options: InitOptions = {}): Promise<void> {
  if (ready) return ready;
  const runtime = new URL(options.runtime ?? ".", scriptUrl).href;
  appBase = new URL("/", baseUrl()).href;
  output = options.onOutput ?? null;
  const props = keyValues(options.javaProperties);
  const env = keyValues(options.env);
  const maxHeap = options.maxHeap === undefined ? 0 : typeof options.maxHeap === "number" ? options.maxHeap : /^\d+[kmg]?$/i.test(options.maxHeap) ? heapSize(options.maxHeap) : NaN;
  if (!(maxHeap === 0 || maxHeap >= 2 ** 21)) throw new Error(`java-web: invalid maxHeap ${options.maxHeap}`);
  const root = options.listingRoot ?? "/app/";
  const segments: string[] = [];
  for (const s of root.split("/")) {
    if (s === "..") segments.pop();
    else if (s && s !== ".") segments.push(s);
  }
  if (root[0] !== "/" || segments[0] !== "app") throw new Error(`java-web: listingRoot is not a folder under /app/: ${root}`);
  const listingRoot = `/${segments.slice(1).join("/")}`;
  worker = new Worker(new URL("java-web-worker.js", runtime));
  ready = new Promise((resolve, reject) => {
    worker!.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      switch (m.type) {
        case "ready": resolve(); break;
        case "out": write(decoders[m.fd].decode(m.data, { stream: true }), m.fd === 1 ? "stdout" : "stderr"); break;
        case "exit":
          flushLog("stdout");
          flushLog("stderr");
          runs.get(m.id)?.(m.code);
          runs.delete(m.id);
          break;
        case "loadLibrary": loadLibrary(m.id, m.path, m.bytes as Uint8Array<ArrayBuffer> | undefined); break;
        case "download": download(m.name, m.data as Uint8Array<ArrayBuffer>); break;
        case "listening": shared?.listening(m.port, m.on); break;
        case "connect": shared?.connect(m.port, m.from, m.link); break;
        case "error": console.error("java-web:", m.message); reject(new Error(m.message)); break;
        case "native": callNative(m.vm, m.id, m.name, m.args); break;
        case "reply": {
          const p = requests.get(m.id);
          requests.delete(m.id);
          if (m.error !== undefined) p?.reject(Object.assign(new Error(m.error), { throwable: m.throwable }));
          else p?.resolve({ value: m.value, back: m.back });
          break;
        }
      }
    };
    // an error in the page's callback must not stop the download
    const progress = options.preloadProgress && ((done: number, total: number) => {
      try {
        options.preloadProgress!(done, total);
      } catch (e) {
        console.error("java-web: preloadProgress:", e);
      }
    });
    fetchBootPack(new URL("boot.pack", runtime), progress).catch((e) => {
      console.error("java-web:", e.message);
      reject(e);
    });
  });
  natives = options.natives ?? {};
  if (options.sharedLoopback) shared = new SharedLoopback();
  send({ type: "init", runtime, app: appBase, listingRoot, props, hostName: options.hostName, env, localeData: !!options.localeData, warmSnapshot: !!options.warmSnapshot, debug: !!options.debug, maxHeap, natives: Object.keys(natives), sharedLoopback: !!options.sharedLoopback, jdwp: options.jdwp, javaAgents: options.javaAgents ?? [] });
  initStarted(ready);
  return ready;
}

let natives: NonNullable<InitOptions["natives"]> = {};

// Compares bits, as Java tells 0.0 from -0.0 and one NaN from another.
function sameBits(a: ArrayBufferView, b: ArrayBufferView): boolean {
  const Words = a.byteLength % 4 ? Uint8Array : Int32Array;
  const words = (v: ArrayBufferView) => new Words(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength / Words.BYTES_PER_ELEMENT);
  return sameWords(words(a), words(b));
}

// Apart from sameBits because Safari often fails to optimize a loop in the function that creates its arrays, and it then runs 70 times slower.
function sameWords(x: Int32Array | Uint8Array, y: Int32Array | Uint8Array): boolean {
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

async function callNative(vm: number, id: number, name: string, args: unknown[]) {
  try {
    // what the native did not change need not go back
    const before = args.map((a) => (ArrayBuffer.isView(a) ? (a as Int8Array).slice() : null));
    const r = await bridge.native(vm, natives[name], args);
    const back = r.back?.map((b, i) => (b && !sameBits(b, before[i]!) ? b : null));
    send({ type: "nativeResult", id, value: r.value, back: back?.some(Boolean) ? back : undefined });
  } catch (e) {
    send({ type: "nativeResult", id, error: messageOf(e) });
  }
}

const requests = new Map<number, { resolve: (v: LibraryReply) => void; reject: (e: Error) => void }>();

function request(m: { type: "library"; lib: number; classpath: string[] } | { type: "call"; lib: number; req: LibraryRequest } | { type: "readFile"; path: string }): Promise<LibraryReply> {
  if (!ready) throw new Error("call cheerpjInit() first");
  return ready.then(() => new Promise((resolve, reject) => {
    const id = nextRun++;
    requests.set(id, { resolve, reject });
    send({ ...m, id } as ToWorker);
  }));
}

const bridge = new Bridge({
  call: (lib, req) => request({ type: "call", lib, req }),
  release: (lib, ids) => send({ type: "release", lib, ids }),
});

function start(mode: number, what: string, classpath: string[], args: string[]): Promise<number> {
  if (!ready) throw new Error("call cheerpjInit() first");
  return ready.then(() => new Promise<number>((resolve) => {
    const id = nextRun++;
    runs.set(id, resolve);
    send({ type: "run", id, mode, what, classpath, args });
  }));
}

// Runs a main class. classPath is ":"-separated, e.g. "/app/lib.jar:/app/classes/".
export function cheerpjRunMain(className: string, classPath: string, ...args: string[]): Promise<number> {
  return start(LM_CLASS, className, classPath.split(":").filter(Boolean), args.map(String));
}

export function cheerpjRunJar(jarPath: string, ...args: string[]): Promise<number> {
  return start(LM_JAR, jarPath, [jarPath], args.map(String));
}

// Starts a VM whose classes JS can call, as in CheerpJ: `await lib.pkg.Class`
// gives the class; call its static methods, read its static fields, make
// objects with `await new Class()` and call theirs. Can be called before
// cheerpjInit, and then waits for it.
export function cheerpjRunLibrary(classPath: string): Promise<any> {
  const lib = nextRun++;
  return initDone
    .then(() => request({ type: "library", lib, classpath: classPath.split(":").filter(Boolean) }))
    .then(() => bridge.root(lib));
}

// Reads a file from the VM's file system, e.g. one Java wrote under /files/.
export function cjFileBlob(path: string): Promise<Blob> {
  return request({ type: "readFile", path }).then((r) => new Blob([r.value as Uint8Array<ArrayBuffer>]));
}

// Creates the element program output goes to (and, later, AWT windows).
export function cheerpjCreateDisplay(width: number, height: number, parent?: HTMLElement): HTMLElement {
  if (!inPage) throw new Error("cheerpjCreateDisplay needs a page, not a Web Worker");
  display = document.createElement("pre");
  display.className = "cheerpjDisplay";
  Object.assign(display.style, {
    width: width < 0 ? "100%" : `${width}px`,
    height: height < 0 ? "100%" : `${height}px`,
    overflow: "auto", margin: "0", whiteSpace: "pre-wrap",
  });
  (parent ?? document.body).appendChild(display);
  return display;
}

// Adds a file under /str/ (or /files/) that Java code can read.
export function cheerpOSAddStringFile(path: string, data: string | Uint8Array) {
  if (!worker) throw new Error("call cheerpjInit() first");
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  send({ type: "file", path, data: bytes });
}

// Same as cheerpOSAddStringFile, under the name CheerpJ 2 used.
export const cheerpjAddStringFile = cheerpOSAddStringFile;

// Removes a file added under /str/ (or /files/). A missing file is ignored.
export function cheerpOSRemoveStringFile(path: string) {
  if (!worker) throw new Error("call cheerpjInit() first");
  send({ type: "removeFile", path });
}

// Feeds System.in; null ends the input.
export function javaWebWriteStdin(data: string | null) {
  if (!worker) throw new Error("call cheerpjInit() first");
  send({ type: "stdin", data: data === null ? null : new TextEncoder().encode(data) });
}

// The loopback this page's worker shares with other frames' workers: by
// listening port, in a map on the top window, the ports of the pages whose
// VMs listen there, in the order they started. The first gets connections.
class SharedLoopback {
  private readonly listeners: Map<number, MessagePort[]>;
  private readonly newList: () => MessagePort[];
  // receives connections for this page's VMs
  private readonly member = new MessageChannel();
  private readonly mine = new Set<number>();

  constructor() {
    let top: any = globalThis;
    try {
      if (inPage && window.top) top = window.top;
      void top.document;
    } catch {
      top = globalThis;
    }
    // made in the top window's realm, so they outlive this frame
    this.listeners = top.__javaWebLoopback ??= new top.Map();
    this.newList = () => new top.Array();
    this.member.port1.onmessage = (e) => send({ type: "accept", ...e.data }, [e.data.link]);
    if (inPage) addEventListener("pagehide", () => {
      for (const port of this.mine) this.listening(port, false);
    });
  }

  listening(port: number, on: boolean) {
    if (on === this.mine.has(port)) return;
    const pages = this.listeners.get(port) ?? this.newList();
    if (on) {
      this.mine.add(port);
      pages.push(this.member.port2);
    } else {
      this.mine.delete(port);
      const i = pages.indexOf(this.member.port2);
      if (i >= 0) pages.splice(i, 1);
    }
    if (pages.length > 0) this.listeners.set(port, pages);
    else this.listeners.delete(port);
  }

  // the first other page whose VM listens on port
  private other(port: number): MessagePort | undefined {
    return this.listeners.get(port)?.find((p) => p !== this.member.port2);
  }

  // Passes a connection to the page whose VM listens on port; false when none is known.
  connect(port: number, from: number, link: MessagePort): boolean {
    const to = this.other(port);
    if (to === undefined) {
      link.postMessage("refused");
      link.close();
      return false;
    }
    to.postMessage({ port, from, link }, [link]);
    return true;
  }

  // whether only other pages' VMs listen on port: this page's own come first
  has(port: number) {
    return !this.mine.has(port) && this.other(port) !== undefined;
  }
}

let shared: SharedLoopback | null = null;

// A connection from the page to a port a VM listens on: bytes read and written as streams.
export interface JavaWebConnection {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  // closes both directions
  close(): void;
}

// bytes the page writes before it waits for the VM to read them, as a VM's writer does
const HIGH_WATER = 1 << 20;
let nextFrom = 49152;

// Connects to port on 127.0.0.1 in this page's VMs, or with sharedLoopback in
// any frame's. Rejects when nothing listens there.
export function javaWebConnect(port: number): Promise<JavaWebConnection> {
  if (!ready) throw new Error("call cheerpjInit() first");
  return ready.then(() => new Promise((resolve, reject) => {
    const ch = new MessageChannel();
    const link = ch.port1;
    const from = nextFrom;
    nextFrom = nextFrom >= 60999 ? 49152 : nextFrom + 1;
    // chunks the reader has not taken, and the one waiting for them
    const queue: Uint8Array[] = [];
    let ended = false, failed: Error | null = null;
    let wake: (() => void) | null = null;
    // bytes written and not yet read by the VM, and the writer waiting for room
    let unread = 0;
    let room: (() => void) | null = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      link.close();
      room?.();
    };
    const poke = () => {
      const w = wake;
      wake = null;
      w?.();
    };
    link.onmessage = (e) => {
      const m = e.data;
      if (m instanceof Uint8Array) queue.push(m);
      else if (typeof m === "number") {
        unread -= m;
        if (unread < HIGH_WATER) room?.();
      } else if (m === "accepted") resolve({ readable, writable, close: () => { if (!done) link.postMessage("close"); finish(); ended = true; poke(); } });
      else if (m === "refused") {
        finish();
        reject(new Error(`java-web: connection to port ${port} refused`));
      } else if (m === "eof") ended = true;
      else if (m === "close" || m === "reset") {
        ended = true;
        if (m === "reset") failed = new Error("java-web: connection reset");
        finish();
      }
      poke();
    };
    // the VM's end went without a word, as when its frame unloads
    link.addEventListener("close", () => {
      if (done) return;
      ended = true;
      failed = new Error("java-web: connection reset");
      finish();
      poke();
    });
    const readable = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (queue.length === 0 && !ended) await new Promise<void>((r) => (wake = r));
        const chunk = queue.shift();
        if (chunk) {
          controller.enqueue(chunk);
          if (!done) link.postMessage(chunk.length);
        } else if (failed) controller.error(failed);
        else controller.close();
      },
      cancel: () => {
        if (!done) link.postMessage("close");
        finish();
      },
    });
    const writable = new WritableStream<Uint8Array>({
      async write(chunk) {
        if (done) throw new Error("java-web: connection closed");
        const copy = chunk.slice();
        link.postMessage(copy, [copy.buffer]);
        unread += copy.length;
        while (unread >= HIGH_WATER && !done) await new Promise<void>((r) => (room = r));
      },
      close: () => {
        if (!done) link.postMessage("eof");
      },
      abort: () => {
        if (!done) link.postMessage("reset");
        finish();
      },
    });
    if (shared?.has(port)) shared.connect(port, from, ch.port2);
    else send({ type: "accept", port, from, link: ch.port2 }, [ch.port2]);
  }));
}

Object.assign(globalThis, {
  cheerpjInit, cheerpjRunMain, cheerpjRunJar, cheerpjRunLibrary, cheerpjCreateDisplay, cheerpOSAddStringFile,
  cheerpjAddStringFile, cheerpOSRemoveStringFile, cjFileBlob, javaWebWriteStdin, javaWebConnect,
});
