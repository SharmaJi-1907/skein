// Builds the extension into a small self-contained package:
//   dist/extension.js           extension host code (CJS, `vscode` external)
//   engine/dist/mcp/skein.mjs   the engine and all its dependencies in one ESM file (MCP server + CLI)
//   engine/dist/mcp/web-tree-sitter.wasm   tree-sitter runtime, found next to the bundle
//   engine/grammars/            vendored grammars (loaded lazily, sha256-checked against manifest.json)
//   media/                      the viewer bundle (viewer/dist)
// Usage: node build.mjs [--production]   (production: minified, no source maps)
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync, existsSync, readdirSync, statSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const prod = process.argv.includes("--production");
const require = createRequire(join(root, "package.json"));

// Build into a staging folder and swap only when everything succeeded, so a failed build (for example while the engine
// source is mid-edit) never leaves the extension without an engine.
const stage = join(here, ".build-stage");
rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, "dist"), { recursive: true });

await build({
  entryPoints: [join(here, "src", "extension.ts")], bundle: true, platform: "node", format: "cjs", target: ["node20"],
  external: ["vscode"], outfile: join(stage, "dist", "extension.js"), sourcemap: !prod, minify: prod, logLevel: "warning",
});

// The engine: one ESM file. CJS dependencies inside an ESM bundle need a real `require`.
const engineOut = join(stage, "engine", "dist", "mcp", "skein.mjs");
await build({
  entryPoints: [join(here, "src", "engine-main.ts")], bundle: true, platform: "node", format: "esm", target: ["node22"],
  outfile: engineOut, sourcemap: false, minify: prod, logLevel: "warning", legalComments: "linked",
  banner: { js: "import { createRequire as __skeinCreateRequire } from 'node:module'; const require = __skeinCreateRequire(import.meta.url);" },
});
const wts = join(root, "node_modules", "web-tree-sitter");
cpSync(join(wts, "web-tree-sitter.wasm"), join(dirname(engineOut), "web-tree-sitter.wasm"));
cpSync(join(root, "grammars"), join(stage, "engine", "grammars"), { recursive: true, filter: (s) => !s.endsWith(".map") });
if (existsSync(join(root, "skills"))) cpSync(join(root, "skills"), join(stage, "engine", "skills"), { recursive: true });
cpSync(join(root, "THIRD_PARTY_NOTICES.md"), join(stage, "engine", "THIRD_PARTY_NOTICES.md"));

cpSync(join(root, "viewer", "dist"), join(stage, "media"), { recursive: true });
// Brand files live in the repo's images/ folder (source of truth); the package needs its own copy.
cpSync(join(root, "images"), join(stage, "images"), { recursive: true, filter: (s) => !/banner-|social-|screenshots\/(?!guide-(map|changes))/.test(s) });
for (const d of ["dist", "engine", "media", "images"]) { rmSync(join(here, d), { recursive: true, force: true }); renameSync(join(stage, d), join(here, d)); }
rmSync(stage, { recursive: true, force: true });

const size = (p) => { const s = statSync(p); return s.isDirectory() ? readdirSync(p).reduce((a, n) => a + size(join(p, n)), 0) : s.size; };
const count = (p) => { const s = statSync(p); return s.isDirectory() ? readdirSync(p).reduce((a, n) => a + count(join(p, n)), 0) : 1; };
console.log(`extension built${prod ? " (production)" : ""}: dist ${(size(join(here, "dist")) / 1024).toFixed(0)} KB, engine ${(size(join(here, "engine")) / 1048576).toFixed(1)} MB in ${count(join(here, "engine"))} files, media ${(size(join(here, "media")) / 1024).toFixed(0)} KB`);
