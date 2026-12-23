// Keeps a MemoryBackend in IndexedDB, so /files/ survives page reloads, and
// the boot snapshots, hot method profiles and saved code of recent starts. The whole
// file store loads at startup; changes are written back in batches.

import type { MemoryBackend, MemoryEntry } from "../fs.ts";
import type { SnapshotImage, WarmSnapshotImage } from "../snapshot.ts";
import type { CodeImage } from "../savedcode.ts";

const DB = "java-web", STORE = "files";
// its own database, so adding it needs no version change that open pages would block
const SNAPSHOT_DB = "java-web-snapshots";
// snapshot keys, most recently used first
const ORDER = "#order";
const WARM_ORDER = "#warm-order";
const PROFILE_ORDER = "#profile-order";
const CODE_ORDER = "#code-order";
const KEEP_SNAPSHOTS = 4, KEEP_WARM_SNAPSHOTS = 2, KEEP_PROFILES = 16, KEEP_CODE = 4;
// saved code is several megabytes, and /files/ shares the origin's quota with it
const MIN_FREE_FOR_CODE = 200 * 1024 * 1024;

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

// Loads saved files into backend and keeps saving its changes. Without
// IndexedDB (private mode, some workers) the backend stays memory-only.
export async function persist(backend: MemoryBackend): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  let db: IDBDatabase;
  try {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    db = await request(open);
  } catch {
    return;
  }
  const tx = db.transaction(STORE, "readonly").objectStore(STORE);
  const [keys, values] = await Promise.all([request(tx.getAllKeys()), request(tx.getAll())]);
  keys.forEach((k, i) => {
    const v = values[i] as MemoryEntry | "dir";
    if (v === "dir") backend.putDir(k as string);
    else backend.put(k as string, v.data, v.mtime);
  });

  const pending = new Map<string, MemoryEntry | "dir" | null>();
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    for (const [path, entry] of pending) {
      if (entry === null) store.delete(path);
      // a view is stored with its whole buffer, spare room included
      else if (entry !== "dir" && entry.data.length < entry.data.buffer.byteLength) store.put({ ...entry, data: entry.data.slice() }, path);
      else store.put(entry, path);
    }
    pending.clear();
  };
  backend.onChange = (path, entry) => {
    pending.set(path, entry);
    if (!scheduled) {
      scheduled = true;
      setTimeout(flush, 50);
    }
  };
}

// null without IndexedDB
let snapshotDb: Promise<IDBDatabase | null> | null = null;
function openSnapshots(): Promise<IDBDatabase | null> {
  return (snapshotDb ??= (async () => {
    if (typeof indexedDB === "undefined") return null;
    try {
      const open = indexedDB.open(SNAPSHOT_DB, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(STORE);
      return await request(open);
    } catch {
      return null;
    }
  })());
}

// Moves key to the front of the use order, dropping snapshots past the limit.
// image, when given, is stored under key; null deletes it.
async function useSnapshot(key: string, image?: SnapshotImage | null) {
  const db = await openSnapshots();
  if (!db) return;
  const store = db.transaction(STORE, "readwrite").objectStore(STORE);
  if (image) store.put(image, key);
  const order = ((await request(store.get(ORDER))) as string[] | undefined ?? []).filter((k) => k !== key);
  if (image !== null) order.unshift(key);
  for (const k of [...order.slice(KEEP_SNAPSHOTS), ...(image === null ? [key] : [])]) store.delete(k);
  store.put(order.slice(0, KEEP_SNAPSHOTS), ORDER);
}

export async function loadSnapshot(key: string): Promise<SnapshotImage | null> {
  try {
    const db = await openSnapshots();
    if (!db) return null;
    const image = (await request(db.transaction(STORE, "readonly").objectStore(STORE).get(key))) as SnapshotImage | undefined;
    if (!image) return null;
    useSnapshot(key).catch(() => {});
    return image;
  } catch {
    return null;
  }
}

// image must not change afterwards: it is stored once the database is open
export function saveSnapshot(image: SnapshotImage) {
  useSnapshot(image.key, image).catch(() => {});
}

export function dropSnapshot(key: string) {
  useSnapshot(key, null).catch(() => {});
}

async function useWarmSnapshot(key: string, image?: WarmSnapshotImage | null) {
  const db = await openSnapshots();
  if (!db) return;
  const store = db.transaction(STORE, "readwrite").objectStore(STORE);
  const id = `warm:${key}`;
  if (image) store.put(image, id);
  const order = ((await request(store.get(WARM_ORDER))) as string[] | undefined ?? []).filter((k) => k !== id);
  if (image !== null) order.unshift(id);
  for (const k of [...order.slice(KEEP_WARM_SNAPSHOTS), ...(image === null ? [id] : [])]) store.delete(k);
  store.put(order.slice(0, KEEP_WARM_SNAPSHOTS), WARM_ORDER);
}

export async function loadWarmSnapshot(key: string): Promise<WarmSnapshotImage | null> {
  try {
    const db = await openSnapshots();
    if (!db) return null;
    const id = `warm:${key}`;
    const image = (await request(db.transaction(STORE, "readonly").objectStore(STORE).get(id))) as WarmSnapshotImage | undefined;
    if (!image) return null;
    useWarmSnapshot(key).catch(() => {});
    return image;
  } catch { return null; }
}

export function saveWarmSnapshot(image: WarmSnapshotImage) {
  useWarmSnapshot(image.warmKey, image).catch(() => {});
}

export function dropWarmSnapshot(key: string) {
  useWarmSnapshot(key, null).catch(() => {});
}

// Hot method profiles (src/profile.ts) and saved code (src/savedcode.ts), kept
// with the snapshots.
async function loadValue(id: string): Promise<unknown> {
  try {
    const db = await openSnapshots();
    if (!db) return null;
    return await request(db.transaction(STORE, "readonly").objectStore(STORE).get(id));
  } catch {
    return null;
  }
}

// Moves id to the front of the use order, dropping values past the limit.
// value, when given, is stored under id.
async function useValue(id: string, orderKey: string, keep: number, value?: unknown) {
  const db = await openSnapshots();
  if (!db) return;
  const store = db.transaction(STORE, "readwrite").objectStore(STORE);
  if (value !== undefined) store.put(value, id);
  const order = ((await request(store.get(orderKey))) as string[] | undefined ?? []).filter((k) => k !== id);
  order.unshift(id);
  for (const k of order.slice(keep)) store.delete(k);
  store.put(order.slice(0, keep), orderKey);
}

export function loadProfile(key: string): Promise<unknown> {
  return loadValue(`hot:${key}`);
}

export function saveProfile(key: string, methods: string[]) {
  useValue(`hot:${key}`, PROFILE_ORDER, KEEP_PROFILES, methods).catch(() => {});
}

export async function loadCode(key: string): Promise<unknown> {
  const image = await loadValue(`code:${key}`);
  // a run that adds little saves nothing, so a load counts as a use
  if (image) useValue(`code:${key}`, CODE_ORDER, KEEP_CODE).catch(() => {});
  return image;
}

async function hasRoomForCode(): Promise<boolean> {
  const { quota = Infinity, usage = 0 } = (await navigator.storage?.estimate()) ?? {};
  return quota - usage >= MIN_FREE_FOR_CODE;
}

export function saveCode(key: string, image: CodeImage) {
  hasRoomForCode().then((room) => (room ? useValue(`code:${key}`, CODE_ORDER, KEEP_CODE, image) : undefined)).catch(() => {});
}
