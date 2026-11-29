import { Parser, Language } from "web-tree-sitter";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Shared tree-sitter bootstrap. Grammars are loaded from local files only; nothing is downloaded.
 *
 * Lookup: the vendored folder `<package root>/grammars/tree-sitter-<name>.wasm` (written by scripts/copy-grammars.mjs,
 * shipped in the npm package). The wasm bytes are read from disk here and handed to tree-sitter as a buffer, so
 * web-tree-sitter never gets a path or URL it could fetch. When `grammars/manifest.json` lists the grammar, its sha256
 * is checked before loading. Grammars load lazily: only when an adapter for a language present in the workspace inits.
 */

let initPromise: Promise<void> | null = null;
export function ensureParserInit(): Promise<void> {
  if (!initPromise) initPromise = Parser.init();
  return initPromise;
}

const languageCache = new Map<string, Promise<Language>>();

interface ManifestEntry { file: string; package: string; version: string; license: string; sha256: string }

function grammarDirs(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    join(here, "..", "..", "grammars"),        // from src/adapters or dist/adapters
    join(here, "..", "..", "..", "grammars"),  // from dist/adapters/<lang>
  ];
}

let manifestCache: { dir: string; grammars: Record<string, ManifestEntry> } | null | undefined;
function manifest(): { dir: string; grammars: Record<string, ManifestEntry> } | null {
  if (manifestCache !== undefined) return manifestCache;
  manifestCache = null;
  for (const d of grammarDirs()) {
    const p = join(d, "manifest.json");
    if (!existsSync(p)) continue;
    try { manifestCache = { dir: d, grammars: (JSON.parse(readFileSync(p, "utf8")) as { grammars: Record<string, ManifestEntry> }).grammars }; } catch { /* treated as absent */ }
    break;
  }
  return manifestCache;
}

/** Path of the vendored wasm for a grammar. Throws a sentence naming the grammar and the fix when it is missing. */
export function grammarPath(name: string): string {
  for (const d of grammarDirs()) {
    const p = join(d, `tree-sitter-${name}.wasm`);
    if (existsSync(p)) return p;
  }
  const m = manifest();
  const known = m ? Object.keys(m.grammars).sort().join(", ") : "none (grammars/manifest.json is missing)";
  throw new Error(`grammar '${name}' is not vendored: grammars/tree-sitter-${name}.wasm was not found next to Skein. Run \`npm run build\` (or \`node scripts/copy-grammars.mjs\`) to vendor grammars. Vendored grammars: ${known}.`);
}

function readGrammarBytes(name: string): Uint8Array {
  const p = grammarPath(name);
  const bytes = readFileSync(p);
  const entry = manifest()?.grammars[name];
  if (entry) {
    const sum = createHash("sha256").update(bytes).digest("hex");
    if (sum !== entry.sha256) throw new Error(`grammar '${name}' at ${p} does not match grammars/manifest.json (sha256 ${sum.slice(0, 12)}…, expected ${entry.sha256.slice(0, 12)}…). Re-run \`node scripts/copy-grammars.mjs\`.`);
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function loadGrammar(name: string): Promise<Language> {
  let p = languageCache.get(name);
  if (!p) {
    p = ensureParserInit().then(async () => {
      const bytes = readGrammarBytes(name);
      try { return await Language.load(bytes); }
      catch (e) {
        const msg = e instanceof Error && e.message ? e.message : "web-tree-sitter rejected the file without a message (usually an ABI or wasm format mismatch)";
        throw new Error(`grammar '${name}' failed to load from ${grammarPath(name)}: ${msg}`);
      }
    });
    p.catch(() => languageCache.delete(name));
    languageCache.set(name, p);
  }
  return p;
}

export { Parser, Language };
export type { Node as SyntaxNode, Tree, Query, QueryCapture } from "web-tree-sitter";
