import { createHash } from "node:crypto";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Fingerprint of the code that turns a workspace into a graph: every module of this Skein build, the vendored grammar
 * manifest (it carries each grammar's sha256) and the tree-sitter runtime. Cached parse results and the no-change fast
 * path are only trusted when this matches the run that wrote them, so any change to an adapter, a resolver, a grammar or
 * the runtime makes the next index parse and resolve everything again. Computed once per process (a few milliseconds).
 */
let cached: string | null = null;
export function codeFingerprint(): string {
  if (cached) return cached;
  const h = createHash("sha256");
  const moduleRoot = dirname(dirname(fileURLToPath(import.meta.url))); // dist/ or src/
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|mjs|cjs|ts|json|wasm)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) files.push(p);
    }
  };
  walk(moduleRoot);
  for (const p of files) { h.update(p.slice(moduleRoot.length)); h.update("\0"); h.update(readFileSync(p)); h.update("\0"); }
  for (const d of [join(moduleRoot, "..", "grammars"), join(moduleRoot, "..", "..", "grammars")]) {
    if (!existsSync(d)) continue;
    const manifest = join(d, "manifest.json");
    if (existsSync(manifest)) h.update(readFileSync(manifest));
    else for (const w of readdirSync(d).filter((n) => n.endsWith(".wasm")).sort()) { h.update(w); h.update(readFileSync(join(d, w))); }
    break;
  }
  try {
    const main = createRequire(import.meta.url).resolve("web-tree-sitter");
    h.update(readFileSync(main));
    const wasm = join(dirname(main), "web-tree-sitter.wasm");
    if (existsSync(wasm)) h.update(readFileSync(wasm));
  } catch { h.update("no-runtime"); }
  cached = h.digest("hex").slice(0, 32);
  return cached;
}
