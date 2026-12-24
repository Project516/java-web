// The JDK image as `pnpm build` packages it in dist/, read from disk under
// Node: boot.pack holds the index and the files and image ranges a typical
// start reads, and the rest is read at its offset in the images, jdk/<image>/<n>.pack.

import * as fs from "node:fs";
import * as path from "node:path";
import { IMAGE_PART, imageFile, imagePart, listIndex, packedRange, parsePack } from "./browser/http.ts";
import type { Pack } from "./browser/http.ts";
import type { Backend, Stat } from "./fs.ts";
import { ModuleDirs } from "./jimage.ts";

// The JDK image is read for every boot class, so each image file stays open
// once opened, shared by the VMs that read it. A VM keeps the descriptor it
// started with: an upgrade can replace the file while VMs that read its index
// are still running, and new VMs then open the new file.
const imageFds = new Map<string, number>();
export function imageFd(file: string): number {
  const key = `${file}\0${fs.statSync(file).ino}`;
  let fd = imageFds.get(key);
  if (fd === undefined) imageFds.set(key, (fd = fs.openSync(file, "r")));
  return fd;
}

// image files a read failed in, warned about once
const unreadable = new Set<string>();

export class ImageBackend implements Backend {
  readonly writable = false;
  // this VM's descriptors of each image's files
  private readonly fds = new Map<string, number[]>();
  private readonly dir: string;
  private readonly pack: Pack;
  // modules of the JDK whose image is not there
  private leftOut: Set<string> | undefined;
  private moduleDirs: ModuleDirs | undefined;

  // dir holds boot.pack and jdk/
  constructor(dir: string) {
    this.dir = path.resolve(dir);
    if (!fs.existsSync(path.join(this.dir, "jdk", imageFile("image", 0)))) {
      throw new Error(`no packaged JDK image in ${this.dir}: boot.pack needs jdk/ next to it`);
    }
    const buf = fs.readFileSync(path.join(this.dir, "boot.pack"));
    this.pack = parsePack(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  }

  stat(p: string): Stat | null {
    const size = this.pack.index!.get(p);
    return size === undefined ? null : { dir: size < 0, size: Math.max(size, 0), mtime: 0 };
  }

  read(p: string): Uint8Array | null {
    const size = this.pack.index!.get(p);
    return size === undefined || size < 0 ? null : this.readRange(p, 0, size);
  }

  readRange(p: string, off: number, len: number): Uint8Array | null {
    const data = this.range(p, off, len);
    const dirs = this.pack.dirs.get(p);
    if (!data || !dirs || off + data.length <= dirs[0] || off >= dirs[1]) return data;
    if (this.leftOut === undefined) {
      const images = (this.pack.parts.get(p) ?? []).map((part) => part.image.slice(1));
      this.leftOut = new Set(images.filter((m) => !fs.existsSync(path.join(this.dir, "jdk", imageFile(m, 0)))));
    }
    if (!this.leftOut.size) return data;
    this.moduleDirs ??= ModuleDirs.read((o, n) => this.range(p, o, n));
    return this.moduleDirs.hide(off, data, (m) => this.leftOut!.has(m));
  }

  private range(p: string, off: number, len: number): Uint8Array | null {
    const size = this.pack.index!.get(p);
    if (size === undefined || size < 0) return null;
    len = Math.max(0, Math.min(len, size - off));
    const packed = this.pack.files.get(p);
    if (packed) return packed.subarray(off, off + len);
    const part = packedRange(this.pack, p, off, len);
    if (part) return part;
    if (!this.pack.offsets.has(p)) return null;
    const out = new Uint8Array(len);
    let n = 0, image = "";
    try {
      while (n < len) {
        const at = imagePart(this.pack, p, off + n)!;
        image = at.image;
        let fds = this.fds.get(image);
        if (!fds) this.fds.set(image, (fds = this.open(image)));
        const from = at.at % IMAGE_PART;
        const got = fs.readSync(fds[Math.floor(at.at / IMAGE_PART)], out, n, Math.min(len - n, at.len, IMAGE_PART - from), from);
        if (got === 0) break;
        n += got;
      }
    } catch {}
    if (n === len) return out;
    // a missing, short or unreadable image reads as missing rather than cut off
    const file = path.join(this.dir, "jdk", image);
    if (!unreadable.has(file)) {
      unreadable.add(file);
      console.warn(`java-web: cannot read ${file}, so the classes in it do not load`);
    }
    return null;
  }

  // All files of an image at once, so that an upgrade replaces none of them between two reads.
  private open(image: string): number[] {
    const files = fs.readdirSync(path.join(this.dir, "jdk", image)).filter((f) => f.endsWith(".pack"));
    return files.map((_, n) => imageFd(path.join(this.dir, "jdk", imageFile(image, n))));
  }

  list(p: string): string[] | null {
    return listIndex(this.pack.index!, p);
  }
}
