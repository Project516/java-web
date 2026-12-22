import assert from "node:assert/strict";
import { test } from "node:test";
import { NativeMemory } from "../src/memory.ts";

test("mapped allocations are page aligned and reusable", () => {
  const mem = new NativeMemory();
  mem.malloc(32);
  const page = mem.malloc(128, 4096);
  assert.equal(page % 4096, 0);
  mem.freeBlock(page);
  assert.equal(mem.malloc(128, 4096), page);
});

test("releases a large top allocation and preserves live blocks", () => {
  const mem = new NativeMemory();
  const first = mem.malloc(32);
  mem.u8[first] = 123;
  const middle = mem.malloc(32);
  const large = mem.malloc(16 << 20, 4096);
  mem.freeBlock(middle);
  mem.freeBlock(large);
  assert.equal(mem.buf.byteLength, 1 << 20);
  assert.equal(mem.u8[first], 123);
  assert.equal(mem.malloc(32), middle);
});

test("a failed allocation leaves memory usable", () => {
  const mem = new NativeMemory();
  const addr = mem.malloc(32);
  assert.throws(() => mem.malloc(512 << 20));
  const next = mem.malloc(32);
  assert.ok(next >= addr + 32 && next < addr + 128);
});

test("freeing blocks in any order lowers top over adjacent free blocks", () => {
  const mem = new NativeMemory();
  const a = mem.malloc(64);
  const b = mem.malloc(64);
  const c = mem.malloc(64);
  mem.freeBlock(b);
  mem.freeBlock(a);
  mem.freeBlock(c);
  assert.equal(mem.malloc(64), a);
});

test("small frees keep the buffer", () => {
  const mem = new NativeMemory(4 << 20);
  const buf = mem.buf;
  mem.freeBlock(mem.malloc(32));
  assert.equal(mem.buf, buf);
});

test("a restored memory lowers top over free blocks", () => {
  const mem = new NativeMemory();
  const a = mem.malloc(64);
  const b = mem.malloc(64);
  const c = mem.malloc(64);
  mem.freeBlock(b);
  const copy = new NativeMemory();
  copy.restore(mem.save());
  copy.freeBlock(c);
  copy.freeBlock(a);
  assert.equal(copy.malloc(64), a);
  assert.equal(copy.malloc(64), b);
});

test("freeing many same-sized blocks then the top merges them all", () => {
  const mem = new NativeMemory();
  const blocks = Array.from({ length: 20000 }, () => mem.malloc(32));
  const top = mem.malloc(32);
  for (let i = blocks.length - 1; i >= 0; i--) mem.freeBlock(blocks[i]);
  mem.freeBlock(top);
  assert.equal(mem.malloc(32), blocks[0]);
  assert.equal(mem.malloc(32), blocks[1]);
});

test("reused free blocks keep the merge index consistent", () => {
  const mem = new NativeMemory();
  const [a, b, c, d] = [mem.malloc(32), mem.malloc(32), mem.malloc(32), mem.malloc(32)];
  mem.freeBlock(a);
  mem.freeBlock(b);
  mem.freeBlock(c);
  assert.equal(mem.malloc(32), a);
  mem.freeBlock(d);
  assert.equal(mem.malloc(32), b);
  mem.freeBlock(a);
  assert.equal(mem.malloc(32), a);
});

test("freeing what is not a block in use does nothing", () => {
  const mem = new NativeMemory();
  const [a, b, c] = [mem.malloc(64), mem.malloc(64), mem.malloc(64)];
  mem.u8.fill(0xff, b, b + 64);
  for (const addr of [0, 8, 16, b + 16, b + 1, c + 64, 1 << 19, 1 << 29]) mem.freeBlock(addr);
  mem.freeBlock(b);
  mem.freeBlock(b);
  assert.equal(mem.malloc(64), b);
  assert.notEqual(mem.malloc(64), b);
  mem.freeBlock(c);
  assert.equal(mem.realloc(a, 40), a);
});

// blocks keep their bytes and never overlap, through random use, growth, shrinking and a snapshot
test("random allocations stay apart and keep their contents", () => {
  let mem = new NativeMemory(1 << 12);
  let seed = 7;
  const next = (n: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
  const live = new Map<number, [size: number, fill: number]>();
  const check = (addr: number, [size, fill]: [number, number]) => {
    for (let i = 0; i < size; i++) if (mem.u8[addr + i] !== fill) assert.fail(`block ${addr} changed`);
  };
  for (let step = 0; step < 20000; step++) {
    // grows for a while, then drains
    if (next(10) < (step % 5000 < 3000 ? 6 : 3)) {
      const size = 1 + next(next(20) === 0 ? 20000 : 200), page = next(12) === 0;
      const addr = mem.malloc(size, page ? 4096 : 16);
      assert.equal(addr % (page ? 4096 : 16), 0);
      assert.equal(live.has(addr), false);
      const fill = next(256);
      mem.u8.fill(fill, addr, addr + size);
      live.set(addr, [size, fill]);
    } else if (live.size) {
      const addr = [...live.keys()][next(live.size)], block = live.get(addr)!;
      check(addr, block);
      live.delete(addr);
      if (next(8) === 0) {
        const size = block[0] + next(300), moved = mem.realloc(addr, size);
        check(moved, block);
        mem.u8.fill(block[1], moved, moved + size);
        live.set(moved, [size, block[1]]);
      } else mem.freeBlock(addr);
    }
    if (step % 4000 === 3999) {
      for (const [addr, block] of live) check(addr, block);
      const copy = new NativeMemory();
      copy.restore(mem.save());
      mem = copy;
    }
  }
  for (const [addr, block] of live) { check(addr, block); mem.freeBlock(addr); }
  assert.equal(mem.save().bytes.length, 16);
});
