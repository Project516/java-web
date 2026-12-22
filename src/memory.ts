// Off-heap memory for Unsafe.allocateMemory and direct buffers.
// One growable ArrayBuffer; address 0 is never handed out.

import { PendingThrow } from "./thread.ts";

const ALIGN = 16, PAGE = 4096;
// Like a failed malloc in HotSpot, going past this throws OutOfMemoryError.
const LIMIT = 512 << 20;
// A smaller buffer is kept, so that using a megabyte or two again and again does
// not make and copy one each time.
const MIN_SHRINK = 8 << 20;

// Each block has a header of four words right before it. Tables beside the
// memory would do, but a JS Map with many entries is slow to update, and
// malloc and free would update several. Blocks are never split or merged, so
// the block before one stays the same.
const HEADER = 16;
// words of the header, from the block's address back
const SIZE = -4, BEFORE = -3, STATE = -2, CHECK = -1;
// STATE of a block in use; a free one has its place in its free list
const USED = 0xffffffff;
// CHECK of a block is its address with these bits flipped, so that freeing
// anything else does nothing
const MARK = 0x5ca1ab1e;

export class NativeMemory {
  buf: ArrayBuffer;
  u8: Uint8Array;
  dv: DataView;
  private words: Uint32Array;
  // the highest block, 0 for none, and the end of it
  private last = 0;
  private top = ALIGN;
  // free blocks by size, those that start a page under the negated size
  private free = new Map<number, number[]>();

  private initial: number;

  constructor(initial = 1 << 20) {
    this.initial = initial;
    this.buf = new ArrayBuffer(initial);
    this.u8 = new Uint8Array(this.buf);
    this.dv = new DataView(this.buf);
    this.words = new Uint32Array(this.buf);
  }

  private resize(size: number) {
    const next = new ArrayBuffer(size);
    new Uint8Array(next).set(this.u8.subarray(0, Math.min(this.top, size)));
    this.use(next);
  }

  private use(buf: ArrayBuffer) {
    this.buf = buf;
    this.u8 = new Uint8Array(buf);
    this.dv = new DataView(buf);
    this.words = new Uint32Array(buf);
  }

  private grow(need: number) {
    if (need > LIMIT) throw new PendingThrow("java/lang/OutOfMemoryError", `Unable to allocate ${need - this.buf.byteLength} bytes`);
    let size = this.buf.byteLength;
    while (size < need) size *= 2;
    size = Math.min(size, LIMIT);
    try { this.resize(size); }
    catch (e) {
      if (e instanceof RangeError) throw new PendingThrow("java/lang/OutOfMemoryError", `Unable to allocate ${size} bytes`);
      throw e;
    }
  }

  // The state of a snapshot: the bytes in use, headers included, and the highest block.
  save(): { bytes: Uint8Array; last: number } {
    return { bytes: this.u8.slice(0, this.top), last: this.last };
  }

  restore({ bytes, last }: { bytes: Uint8Array; last: number }) {
    this.use(new ArrayBuffer(Math.max(this.buf.byteLength, bytes.length)));
    this.u8.set(bytes);
    this.top = bytes.length;
    this.last = last;
    this.free.clear();
    for (let addr = last; addr !== 0; addr = this.word(addr, BEFORE)) {
      if (this.word(addr, STATE) !== USED) this.putFree(addr);
    }
  }

  private word(addr: number, i: number): number {
    return this.words[(addr >> 2) + i];
  }

  private set(addr: number, i: number, v: number) {
    this.words[(addr >> 2) + i] = v;
  }

  private inUse(addr: number): boolean {
    return addr > ALIGN && addr < this.top && addr % ALIGN === 0 && this.word(addr, CHECK) === (addr ^ MARK) && this.word(addr, STATE) === USED;
  }

  private listOf(addr: number): number {
    const size = this.word(addr, SIZE);
    return addr % PAGE === 0 ? -size : size;
  }

  private putFree(addr: number) {
    const key = this.listOf(addr);
    let list = this.free.get(key);
    if (!list) this.free.set(key, (list = []));
    this.set(addr, STATE, list.push(addr) - 1);
  }

  // The order of a free list does not matter, so the last block fills the gap.
  private takeFree(addr: number) {
    const key = this.listOf(addr), list = this.free.get(key)!;
    const at = this.word(addr, STATE);
    const last = list.pop()!;
    if (last !== addr) {
      list[at] = last;
      this.set(last, STATE, at);
    }
    if (!list.length) this.free.delete(key);
    this.set(addr, STATE, USED);
  }

  malloc(n: number, alignment: typeof ALIGN | typeof PAGE = ALIGN): number {
    const size = Math.max(ALIGN, Math.ceil(n / ALIGN) * ALIGN);
    const list = (alignment === ALIGN ? this.free.get(size) : undefined) ?? this.free.get(-size);
    if (list) {
      const addr = list[0];
      this.takeFree(addr);
      return addr;
    }
    const addr = Math.ceil((this.top + HEADER) / alignment) * alignment;
    const top = addr + size;
    if (top > this.buf.byteLength) this.grow(top);
    this.set(addr, SIZE, size);
    this.set(addr, BEFORE, this.last);
    this.set(addr, STATE, USED);
    this.set(addr, CHECK, addr ^ MARK);
    this.last = addr;
    this.top = top;
    return addr;
  }

  freeBlock(addr: number) {
    if (!this.inUse(addr)) return;
    if (addr !== this.last) return this.putFree(addr);
    // Lower top over this block and the free blocks right below it.
    do {
      if (this.word(this.last, STATE) !== USED) this.takeFree(this.last);
      this.set(this.last, CHECK, 0);
      this.last = this.word(this.last, BEFORE);
    } while (this.last !== 0 && this.word(this.last, STATE) !== USED);
    this.top = this.last === 0 ? ALIGN : this.last + this.word(this.last, SIZE);
    if (this.buf.byteLength > MIN_SHRINK && this.top <= this.buf.byteLength / 4) {
      const size = Math.max(this.initial, 2 ** Math.ceil(Math.log2(this.top)));
      // best effort: a free must not fail
      if (size < this.buf.byteLength) {
        try { this.resize(size); }
        catch (e) { if (!(e instanceof RangeError)) throw e; }
      }
    }
  }

  realloc(addr: number, n: number): number {
    if (addr === 0) return this.malloc(n);
    const old = this.inUse(addr) ? this.word(addr, SIZE) : 0;
    if (n <= old) return addr;
    const next = this.malloc(n);
    this.u8.copyWithin(next, addr, addr + old);
    this.freeBlock(addr);
    return next;
  }
}
