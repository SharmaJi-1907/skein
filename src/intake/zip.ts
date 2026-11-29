import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { unzipSync } from "fflate";
import { contentHash } from "../domain/ids.js";

/**
 * Zip intake (IN-1, INV-7..11). Extracts into a private temp folder with path-safety checks and size limits.
 * The CLI keeps this for sharing a project without a checkout; the primary input is a folder.
 * Lifetime (decided: clean up, not reuse): the folder is named by the zip's path, so a re-run reuses the same index; the
 * index run removes it when it finishes (indexWorkspace), and source views extract again on demand (sourceRoot).
 * Reuse by content hash was rejected: extraction folders would accumulate with every changed or renamed archive.
 */

export interface ZipExtraction {
  root: string;
  entries: number;
  rejected: { name: string; reason: string }[];
  cleanup: () => Promise<void>;
}

const MAX_COMPRESSED = 512 * 1024 * 1024;
const MAX_TOTAL = 2 * 1024 * 1024 * 1024;
const MAX_RATIO = 200;
const MAX_ENTRIES = 100_000;

/**
 * A private extraction base: `<tmp>/skein-<uid>`, mode 0700, refused when it is a symbolic link or someone else's.
 * A shared `<tmp>/skein` let another local user pre-create it (or a symlink) and read or redirect extracted code.
 */
async function privateBase(): Promise<string> {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const base = path.join(os.tmpdir(), uid === null ? "skein" : `skein-${uid}`);
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(base);
  if (st.isSymbolicLink() || !st.isDirectory() || (uid !== null && st.uid !== uid)) throw new Error(`refusing to extract into ${base}: not a private folder owned by this user`);
  if (uid !== null && (st.mode & 0o077) !== 0) await fs.chmod(base, 0o700);
  return base;
}

export async function extractZip(zipPath: string): Promise<ZipExtraction> {
  const buf = await fs.readFile(zipPath);
  if (buf.length > MAX_COMPRESSED) throw new Error(`zip is ${buf.length} bytes, over the ${MAX_COMPRESSED} byte limit`);
  if (buf.length < 22 || !(buf[0] === 0x50 && buf[1] === 0x4b)) throw new Error("not a zip archive (bad signature)");
  let files: Record<string, Uint8Array>;
  // Check the sizes before anything is inflated: fflate inflates a deflated entry into a buffer of its declared size, and
  // copies a stored (method 0) entry's compressed bytes whatever size it declares. Counting the larger of the two bounds
  // memory: many stored entries pointing at the same bytes, each declaring size 0, used to copy gigabytes from a few MB.
  // Entries of a well-formed archive occupy disjoint bytes of it, so their compressed sizes add up to less than its size;
  // a larger sum means entries share or overlap their data, which only a crafted archive does.
  let declared = 0; let compressed = 0; let count = 0; let limit: string | null = null;
  try {
    files = unzipSync(new Uint8Array(buf), { filter: (f) => {
      declared += Math.max(f.size, f.originalSize); compressed += f.size; count++;
      if (count > MAX_ENTRIES) limit = `archive has more than ${MAX_ENTRIES} entries`;
      else if (compressed > buf.length) limit = "archive entries share or overlap their data (possible decompression bomb)";
      else if (declared > MAX_TOTAL || declared > Math.max(buf.length, 1) * MAX_RATIO) limit = "archive expands beyond the safe size limit (possible decompression bomb)";
      if (limit) throw new Error(limit);
      return true;
    } });
  } catch (e) {
    if (limit) throw new Error(limit);  // INV-10
    const msg = String((e as Error).message ?? e);
    if (/encrypt/i.test(msg)) throw new Error("encrypted zip archives are not supported");
    throw new Error(`corrupt or truncated zip: ${msg}`);
  }
  const root = path.join(await privateBase(), "zip-" + contentHash(path.resolve(zipPath)).slice(0, 16));
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(root, { recursive: true });
  // Any failure past this point removes the extraction folder: nothing is left behind in the temp folder.
  try { return await writeEntries(root, files, buf.length); }
  catch (e) { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); throw e; }
}

async function writeEntries(root: string, files: Record<string, Uint8Array>, zipBytes: number): Promise<ZipExtraction> {
  const rejected: { name: string; reason: string }[] = [];
  let total = 0; let entries = 0;
  const seen = new Set<string>();
  const names = Object.keys(files).sort();
  // Strip a single top-level folder if every entry shares it (GitHub-style archives).
  const tops = new Set(names.map((n) => n.split(/[\\/]/)[0]));
  const strip = tops.size === 1 && names.every((n) => /[\\/]/.test(n)) ? [...tops][0]! : null;
  for (const rawName of names) {
    const data = files[rawName]!;
    let name = rawName.replace(/\\/g, "/");                       // EC-12
    if (strip) name = name.slice(strip.length + 1);
    if (name === "" || name.endsWith("/")) continue;              // directory entry
    if (path.posix.isAbsolute(name) || /^[A-Za-z]:/.test(name)) { rejected.push({ name: rawName, reason: "absolute path" }); continue; }  // INV-9
    const segs = name.split("/");
    if (segs.includes("..")) { rejected.push({ name: rawName, reason: "path escapes the archive root" }); continue; }  // INV-7
    const lower = name.toLowerCase();
    if (seen.has(lower) && process.platform === "win32") { rejected.push({ name: rawName, reason: "case-insensitive duplicate on Windows" }); continue; } // EC-9
    if (seen.has(name)) { rejected.push({ name: rawName, reason: "duplicate entry" }); continue; }  // EC-6
    seen.add(name); seen.add(lower);
    total += data.length;
    if (total > MAX_TOTAL || total > Math.max(zipBytes, 1) * MAX_RATIO) {
      throw new Error("archive expands beyond the safe size limit (possible decompression bomb)");  // INV-10
    }
    const dest = path.join(root, ...segs);
    const rel = path.relative(root, dest);
    if (rel.startsWith("..") || path.isAbsolute(rel)) { rejected.push({ name: rawName, reason: "resolved outside the extraction folder" }); continue; }
    // An entry can clash with another: `a` as a file and `a/b.py` below it, or a name that is a folder already. Skip the
    // entry and record it; the rest of the archive is still extracted.
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, data, { flag: "wx" });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTDIR" || code === "EISDIR") { rejected.push({ name: rawName, reason: "clashes with another entry (a file and a folder of the same name)" }); continue; }
      throw e;
    }
    entries++;
  }
  const cleanup = async () => { await fs.rm(root, { recursive: true, force: true }); };
  return { root, entries, rejected, cleanup };
}
