import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend, VFS } from "../src/fs.ts";

test("renaming a file onto a directory leaves both intact", () => {
  const fs = new MemoryBackend();
  fs.mkdir("/dir");
  fs.write("/file", new Uint8Array([1]));
  fs.write("/dir/child", new Uint8Array([2]));

  assert.equal(fs.rename("/file", "/dir"), false);
  assert.deepEqual(fs.read("/file"), new Uint8Array([1]));
  assert.equal(fs.stat("/dir")?.dir, true);
  assert.deepEqual(fs.list("/dir"), ["child"]);

  fs.write("/other", new Uint8Array([3]));
  assert.equal(fs.rename("/file", "/other"), true);
  assert.deepEqual(fs.read("/other"), new Uint8Array([1]));
});

test("directories list what is in them after every kind of change", () => {
  const fs = new MemoryBackend();
  const data = new Uint8Array([1]);
  fs.put("/a/b/f", data);
  fs.putDir("/a/c");
  fs.mkdir("/a/bb");
  fs.write("/a/b/g", data);
  fs.write("/a/b/g", data);
  assert.deepEqual(fs.list("/"), ["a"]);
  assert.deepEqual(fs.list("/a")?.sort(), ["b", "bb", "c"]);
  assert.deepEqual(fs.list("/a/b")?.sort(), ["f", "g"]);
  assert.equal(fs.list("/a/b/f"), null);
  assert.equal(fs.remove("/a/b"), false);
  assert.equal(fs.rename("/a/b/g", "/a/c/h"), true);
  assert.equal(fs.remove("/a/b/f"), true);
  assert.deepEqual(fs.list("/a/b"), []);
  assert.deepEqual(fs.list("/a/c"), ["h"]);
  assert.equal(fs.remove("/a/b"), true);
  assert.equal(fs.remove("/a/b"), false);
  assert.equal(fs.write("/a/b/f", data), false);
  assert.equal(fs.remove("/"), false);
  assert.deepEqual(fs.list("/a")?.sort(), ["bb", "c"]);
});

// an entry whose signature cannot be read is reported, not taken as unchanged
test("unknown host signatures are reported and never deduplicated", () => {
  const vfs = new VFS();
  const host = new MemoryBackend();
  host.mkdir("/d");
  let fire: (name: string, event: "create" | "modify" | "delete") => void = () => {};
  Object.assign(host, {
    watch: (_path: string, onEvent: typeof fire) => { fire = onEvent; return () => {}; },
    signature: () => undefined,
  });
  vfs.mount("/", host);
  const seen: string[] = [];
  vfs.watchChanges((path, event) => seen.push(`${path} ${event}`));
  const stop = vfs.watchDirectory("/d");
  assert.equal(vfs.write("/d/x", new Uint8Array([1])), true);
  fire("x", "modify");
  fire("x", "modify");
  fire("", "delete");
  assert.equal(vfs.write("/d/y", new Uint8Array([1])), true);
  assert.deepEqual(seen, ["/d/x create", "/d/x modify", "/d/x modify", "/d delete", "/d/y create"]);
  stop();
});

test("host path resolution leaves other mounts and memory paths lexical", () => {
  const fs = new VFS();
  const host = new MemoryBackend();
  let hostCalls = 0;
  Object.assign(host, { resolvePath: () => { hostCalls++; return "/target/file"; } });
  fs.mount("/", host);
  fs.mount("/jdk", new MemoryBackend());
  assert.equal(fs.resolvePath("/jdk/dir/../file"), "/jdk/file");
  assert.equal(hostCalls, 0);
  assert.equal(fs.resolvePath("/work/link/../file"), "/target/file");
  assert.equal(hostCalls, 1);
  const mountRoot = new MemoryBackend();
  Object.assign(mountRoot, { resolvePath: () => "/" });
  fs.mount("/host", mountRoot);
  assert.equal(fs.resolvePath("/host/dir/.."), "/host");

  const memory = new VFS();
  memory.mount("/files", new MemoryBackend());
  assert.equal(memory.resolvePath("/files/dir/../file"), "/files/file");
});

test("realpath keeps the mount prefix of a mount point", () => {
  const fs = new VFS();
  const withRealpath = () => Object.assign(new MemoryBackend(), { realpath: (p: string) => p });
  fs.mount("/", withRealpath());
  fs.mount("/jdk", withRealpath());
  assert.equal(fs.realpath("/jdk"), "/jdk");
  assert.equal(fs.realpath("/jdk/lib"), "/jdk/lib");
  assert.equal(fs.realpath("/"), "/");
  assert.equal(fs.realpath("/dir/file"), "/dir/file");
});

// Two VMs in one worker share a VFS: what one VM does to a path must not be
// undone by bytes another VM still holds in a descriptor on the old file.
test("a descriptor writes its bytes only while its path names the file it opened", async () => {
  const { OpenFile, syncOpenFiles } = await import("../src/natives/io.ts");
  const text = (s: string) => new TextEncoder().encode(s);
  const vfs = new VFS();
  vfs.mount("/", new MemoryBackend());
  vfs.write("/log", text("old"));
  const open = (bytes: string) => {
    const f = new OpenFile("/log", text(bytes), true);
    f.contents.ident = vfs.identity("/log");
    f.dirty = true;
    return { fs: vfs, state: new Map([["fds", { next: 4, files: new Map([[3, f]]) }]]) } as any;
  };

  // the same file, rewritten by path: its bytes go out
  const same = open("held");
  vfs.write("/log", text("rewritten"));
  syncOpenFiles(same, "/log");
  assert.equal(new TextDecoder().decode(vfs.read("/log")!), "held");

  // another file renamed over the path: it stays
  const replaced = open("stale");
  vfs.write("/tmp-log", text("new"));
  assert.equal(vfs.rename("/tmp-log", "/log"), true);
  syncOpenFiles(replaced, "/log");
  assert.equal(new TextDecoder().decode(vfs.read("/log")!), "new");

  // the file removed: it is not created again
  const removed = open("gone");
  assert.equal(vfs.remove("/log"), true);
  syncOpenFiles(removed, "/log");
  assert.equal(vfs.read("/log"), null);

  // a rename keeps the file's identity, so a descriptor follows it
  vfs.write("/a", text("1"));
  const id = vfs.identity("/a");
  vfs.write("/a", text("2"));
  assert.equal(vfs.rename("/a", "/b"), true);
  assert.equal(vfs.identity("/b"), id);
});
