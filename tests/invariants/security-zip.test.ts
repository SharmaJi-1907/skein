import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { zipSync } from "fflate";
import { extractZip } from "../../src/intake/zip.js";

/** Zip intake (INV-7..11): bombs are refused before they are inflated, and extraction stays in a private folder. */
describe("security: zip intake", () => {
  async function write(name: string, data: Uint8Array): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-sec-zip-"));
    const p = path.join(dir, name); await fs.writeFile(p, data); return p;
  }

  it("refuses a decompression bomb without inflating it", async () => {
    const big = new Uint8Array(256 * 1024 * 1024); // 256 MiB of zeros compresses to ~250 KB, ratio ~1000
    const zip = zipSync({ "a.py": big, "b.py": big, "c.py": big }, { level: 9 });
    const p = await write("bomb.zip", zip);
    const before = process.memoryUsage().arrayBuffers;
    await expect(extractZip(p)).rejects.toThrow(/decompression bomb/);
    // the check runs on declared sizes, so the entries were never allocated
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(200 * 1024 * 1024);
  });

  it("rejects traversal and absolute names and extracts into a folder only this user can read", async () => {
    const zip = zipSync({ "../../escape.py": new Uint8Array([120]), "/abs.py": new Uint8Array([120]), "ok/a.py": new TextEncoder().encode("def f():\n    pass\n") });
    const p = await write("trav.zip", zip);
    const z = await extractZip(p);
    try {
      expect(z.rejected.map((r) => r.reason).sort()).toEqual(["absolute path", "path escapes the archive root"]);
      expect(path.relative(os.tmpdir(), z.root).startsWith("..")).toBe(false);
      if (process.platform !== "win32") {
        const base = path.dirname(z.root);
        const st = await fs.lstat(base);
        expect(st.isSymbolicLink()).toBe(false);
        expect(st.mode & 0o077).toBe(0);
        expect(path.basename(base)).toBe(`skein-${process.getuid!()}`);
      }
    } finally { await z.cleanup(); }
  });
});
