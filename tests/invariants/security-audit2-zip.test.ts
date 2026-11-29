import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { zipSync } from "fflate";
import { extractZip } from "../../src/intake/zip.js";
import { contentHash } from "../../src/domain/ids.js";

/** Security audit 2: zip intake. Overlapping stored entries, and extraction folders left behind by a failed run. */
async function write(name: string, data: Uint8Array): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-sa2-zip-"));
  const p = path.join(dir, name); await fs.writeFile(p, data); return p;
}

/** The folder extractZip uses for this archive. */
function extractionFolder(zipPath: string): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  return path.join(os.tmpdir(), uid === null ? "skein" : `skein-${uid}`, "zip-" + contentHash(path.resolve(zipPath)).slice(0, 16));
}

/** One stored local file of `data` bytes and `n` central-directory entries all pointing at it, each declaring size 0. */
function overlappingStored(n: number, data: number): Uint8Array {
  const name0 = Buffer.from("a.txt");
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4);
  lh.writeUInt32LE(data, 18); lh.writeUInt32LE(data, 22); lh.writeUInt16LE(name0.length, 26);
  const cds: Buffer[] = [];
  for (let i = 0; i < n; i++) {
    const nm = Buffer.from(`f${i}.txt`); const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0, 10);
    c.writeUInt32LE(data, 20); c.writeUInt32LE(0, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(0, 42);
    cds.push(c, nm);
  }
  const cd = Buffer.concat(cds); const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(n, 8); e.writeUInt16LE(n, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(30 + name0.length + data, 16);
  return new Uint8Array(Buffer.concat([lh, name0, Buffer.alloc(data, 0x41), cd, e]));
}

describe("security audit 2: zip intake", () => {
  it("refuses stored entries that overlap the same bytes before copying them", async () => {
    const p = await write("overlap.zip", overlappingStored(300, 1024 * 1024)); // 1 MB archive, 300 MB if each entry were copied
    const before = process.memoryUsage().arrayBuffers;
    await expect(extractZip(p)).rejects.toThrow(/share or overlap/);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(32 * 1024 * 1024);
    expect(await fs.stat(extractionFolder(p)).catch(() => null)).toBeNull();
  });

  it("still extracts an ordinary archive of stored entries", async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 20; i++) files[`pkg/m${i}.py`] = new TextEncoder().encode(`def f${i}():\n    return ${i}\n`);
    const p = await write("stored.zip", zipSync(files, { level: 0 }));
    const z = await extractZip(p);
    try { expect(z.entries).toBe(20); expect(z.rejected).toEqual([]); } finally { await z.cleanup(); }
  });

  it("an entry that clashes with a folder of the same name is skipped and recorded, not fatal", async () => {
    const p = await write("clash.zip", zipSync({ "a": new TextEncoder().encode("file a\n"), "a/b.py": new TextEncoder().encode("x = 1\n"), "ok.py": new TextEncoder().encode("y = 2\n") }));
    const z = await extractZip(p);
    try {
      expect(z.entries).toBe(2);
      expect(z.rejected).toEqual([{ name: "a/b.py", reason: expect.stringMatching(/clashes/) }]);
      expect(await fs.readFile(path.join(z.root, "a"), "utf8")).toBe("file a\n");
    } finally { await z.cleanup(); }
  });

  it("a failed extraction removes its folder", async () => {
    // a name segment over the file-system limit makes the write fail after the folder was created
    const p = await write("long.zip", zipSync({ "ok.py": new TextEncoder().encode("y = 2\n"), ["x".repeat(400) + ".py"]: new TextEncoder().encode("z = 3\n") }));
    await expect(extractZip(p)).rejects.toThrow();
    expect(await fs.stat(extractionFolder(p)).catch(() => null)).toBeNull();
  });
});
