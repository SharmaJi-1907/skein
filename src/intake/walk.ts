import { promises as fs } from "node:fs";
import * as path from "node:path";
import { builtFolder, classifyPath, detectLanguage, headerLanguage, shebangLanguage, WALL_MARKER_FILES, type Classification } from "../domain/classify.js";
import type { Language } from "../domain/kinds.js";

/**
 * Intake: walk a folder, classify every entry, never write inside it (IN-4).
 * Produces a flat list. Walls are reported once, as the wall root, and never entered (D6, INV-18).
 */

export interface WalkedFile {
  relPath: string;
  absPath: string;
  size: number;
  language: Language;
  pathClass: "own_code" | "noise";
  classification: Classification;
}

export interface WalkedFolder {
  relPath: string; // "" for root
  absPath: string;
}

export interface Wall {
  relPath: string;
  absPath: string;
  reason: string;
  /** Count of entries inside, from a shallow count only when cheap. -1 = not counted. */
  entryCount: number;
}

export interface WalkResult {
  root: string;
  folders: WalkedFolder[];
  files: WalkedFile[];
  walls: Wall[];
  noise: { relPath: string; reason: string }[];
  skipped: { relPath: string; reason: string }[];
  stats: { folders: number; files: number; bytes: number; walls: number; noise: number };
}

export interface WalkOptions {
  maxFileBytes?: number;       // default 8 MiB; larger own-code files are recorded as skipped (EC-11)
  maxDepth?: number;           // default 64 (EC-10)
  followSymlinks?: false;      // never
}

export async function walkWorkspace(root: string, opts: WalkOptions = {}): Promise<WalkResult> {
  const maxFileBytes = opts.maxFileBytes ?? 8 * 1024 * 1024;
  const maxDepth = opts.maxDepth ?? 64;
  const absRoot = path.resolve(root);
  const result: WalkResult = {
    root: absRoot, folders: [], files: [], walls: [], noise: [], skipped: [],
    stats: { folders: 0, files: 0, bytes: 0, walls: 0, noise: 0 },
  };
  // First pass: find environment markers so a venv named "myenv" still becomes a wall.
  const extraWallRoots = new Set<string>();

  async function visit(absDir: string, relDir: string, depth: number): Promise<void> {
    if (depth > maxDepth) {
      result.skipped.push({ relPath: relDir, reason: `folder nesting deeper than ${maxDepth}` });
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch (e) {
      result.skipped.push({ relPath: relDir, reason: `cannot read folder: ${(e as Error).message}` });
      return;
    }
    // Marker check for this folder's children: a child dir containing pyvenv.cfg is a wall.
    for (const ent of entries) {
      if (ent.isDirectory()) {
        for (const marker of WALL_MARKER_FILES) {
          try {
            await fs.access(path.join(absDir, ent.name, marker));
            extraWallRoots.add(join(relDir, ent.name));
          } catch { /* not a venv */ }
        }
      }
    }
    // Built folders with a name of their own (ROS `install/`, `build_arm/`): their entries say what made them.
    const built = new Map<string, string>();
    for (const ent of entries) {
      if (!ent.isDirectory() || classifyPath(join(relDir, ent.name), true, extraWallRoots).pathClass !== "own_code") continue;
      try { const inside = new Set(await fs.readdir(path.join(absDir, ent.name))); const why = builtFolder(ent.name, (x) => inside.has(x)); if (why) built.set(ent.name, why); }
      catch { /* unreadable: reported when it is visited */ }
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); // determinism
    for (const ent of entries) {
      const rel = join(relDir, ent.name);
      const abs = path.join(absDir, ent.name);
      if (ent.isSymbolicLink()) {
        result.skipped.push({ relPath: rel, reason: "symbolic link not followed" });
        continue;
      }
      const isDir = ent.isDirectory();
      if (isDir && built.has(ent.name)) {
        result.noise.push({ relPath: rel, reason: built.get(ent.name)! });
        result.stats.noise++;
        continue;
      }
      const cls = classifyPath(rel, isDir, extraWallRoots);
      if (cls.pathClass === "library_wall") {
        if (cls.wallRoot === rel) {
          result.walls.push({ relPath: rel, absPath: abs, reason: cls.reason, entryCount: -1 });
          result.stats.walls++;
        }
        continue; // never enter
      }
      if (cls.pathClass === "noise") {
        result.noise.push({ relPath: rel, reason: cls.reason });
        result.stats.noise++;
        continue;
      }
      if (isDir) {
        result.folders.push({ relPath: rel, absPath: abs });
        result.stats.folders++;
        await visit(abs, rel, depth + 1);
        continue;
      }
      if (!ent.isFile()) {
        result.skipped.push({ relPath: rel, reason: "not a regular file" });
        continue;
      }
      let size = 0;
      try {
        size = (await fs.stat(abs)).size;
      } catch (e) {
        result.skipped.push({ relPath: rel, reason: `cannot stat: ${(e as Error).message}` });
        continue;
      }
      if (size > maxFileBytes) {
        result.skipped.push({ relPath: rel, reason: `file is ${size} bytes, over the ${maxFileBytes} byte limit` });
        continue;
      }
      result.files.push({ relPath: rel, absPath: abs, size, language: detectLanguage(rel), pathClass: "own_code", classification: cls });
      result.stats.files++;
      result.stats.bytes += size;
    }
  }

  result.folders.push({ relPath: "", absPath: absRoot });
  await visit(absRoot, "", 0);
  await refineHeaders(result);
  await refineShebangs(result);
  return result;
}

/** `.h` files are C unless their own text shows C++-only constructs (domain/classify.ts headerLanguage). */
async function refineHeaders(result: WalkResult): Promise<void> {
  for (const f of result.files) {
    if (f.language !== "c" || !f.relPath.toLowerCase().endsWith(".h")) continue;
    try { if (headerLanguage(await fs.readFile(f.absPath, "utf8")) === "cpp") f.language = "cpp"; } catch { /* unreadable: left as C; the parse step reports it */ }
  }
}

/** Files with no extension are code only when a `#!` line proves the language (domain/classify.ts shebangLanguage). */
async function refineShebangs(result: WalkResult): Promise<void> {
  for (const f of result.files) {
    if (f.language !== "unknown" || (f.relPath.split("/").pop() ?? "").includes(".")) continue;
    let fh: import("node:fs/promises").FileHandle | null = null;
    try {
      fh = await fs.open(f.absPath, "r");
      const buf = Buffer.alloc(256);
      const { bytesRead } = await fh.read(buf, 0, 256, 0);
      const lang = shebangLanguage(buf.subarray(0, bytesRead).toString("utf8").split("\n")[0] ?? "");
      if (lang) f.language = lang;
    } catch { /* unreadable: stays unknown */ } finally { await fh?.close(); }
  }
}

function join(a: string, b: string): string {
  return a === "" ? b : `${a}/${b}`;
}

/**
 * Read a file as text, or say why it is not text (EC-15, EC-17, EC-19).
 * - Binary content (null bytes, or many control bytes) is skipped with `binary: true`, so the caller can tell data
 *   files apart from source files it failed to read.
 * - Text that is not valid UTF-8 is still read, never skipped for a few bytes: a declared encoding (Python/Ruby/Emacs
 *   `coding:` comment on line 1 or 2) is used when the decoder knows it; otherwise the bad bytes become U+FFFD.
 *   Either way `note` says what was done, so the caller can record it as a non-fatal note.
 */
export async function readText(absPath: string): Promise<{ text: string; bom: boolean; note?: string } | { skip: string; binary?: true }> {
  let buf: Buffer;
  try {
    buf = await fs.readFile(absPath);
  } catch (e) {
    // One unreadable file (permissions, vanished mid-walk) must not abort the whole index: report it and go on.
    const code = (e as NodeJS.ErrnoException).code;
    return { skip: `cannot read file${code ? ` (${code})` : ""}: ${(e as Error).message.replace(/^[A-Z]+: /, "").replace(/, open '.*'$/, "")}` };
  }
  if (buf.length === 0) return { text: "", bom: false };
  const probe = buf.subarray(0, Math.min(buf.length, 8192));
  if (probe.includes(0)) return { skip: "not text: contains null bytes", binary: true };
  // Control bytes other than tab, newline, vertical tab, form feed, carriage return and escape do not occur in text in
  // any encoding Skein reads; compressed or packed data has them throughout (about one byte in ten).
  let control = 0;
  for (const b of probe) if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0b && b !== 0x0c && b !== 0x0d && b !== 0x1b) || b === 0x7f) control++;
  if (control > 0 && control >= probe.length / 50) return { skip: "not text: binary content (control bytes)", binary: true };
  let bom = false;
  let start = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) { bom = true; start = 3; }
  const body = buf.subarray(start);
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(body), bom };
  } catch { /* not valid UTF-8: decided below */ }
  const declared = declaredEncoding(body);
  if (declared) {
    try {
      const dec = new TextDecoder(declared.label);
      if (dec.encoding !== "utf-8") return { text: dec.decode(body), bom, note: `decoded as ${dec.encoding} (declared \`coding: ${declared.raw}\`)` };
    } catch { /* the decoder does not know this encoding: fall through to replacement */ }
  }
  const text = body.toString("utf8");
  const bad = (text.match(/�/g) ?? []).length;
  return { text, bom, note: `${bad} byte sequence(s) are not valid UTF-8${declared ? ` (declared encoding '${declared.raw}' is not supported)` : ""}; they were replaced with U+FFFD and the rest of the file was analysed` };
}

/** PEP 263-style `coding:` / `coding=` declaration on the first two lines (also Ruby `encoding:` and Emacs `-*- coding: x -*-`). */
function declaredEncoding(buf: Buffer): { raw: string; label: string } | null {
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString("latin1").split(/\r?\n/).slice(0, 2);
  for (const line of head) {
    const m = /^[ \t\f]*(?:#|\/\/|\/\*|--|;).*?coding[:=][ \t]*([-\w.]+)/.exec(line);
    if (m) {
      const raw = m[1]!;
      // Python codec names (latin-1, latin_1, cp1252, iso8859-15) → WHATWG decoder labels.
      let label = raw.toLowerCase().replace(/_/g, "-");
      if (/^(latin-?1|l1|iso-?8859-?1|8859)$/.test(label)) label = "latin1";
      else label = label.replace(/^iso-?8859-?(\d+)$/, "iso-8859-$1").replace(/^latin-(\d+)$/, "latin$1");
      return { raw, label };
    }
  }
  return null;
}
