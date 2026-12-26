// Bundles the viewer (three.js + app) into viewer/dist. One bundle, used by the CLI server and the VS Code webview.
// The layout worker is bundled first and inlined as a string; the app starts it from a Blob URL, so the webview only
// needs `worker-src blob:` and no extra file or localResourceRoots entry.
import { build } from "esbuild";
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const src = join(root, "viewer", "src"), dist = join(root, "viewer", "dist");
mkdirSync(dist, { recursive: true });
const worker = await build({
  entryPoints: [join(src, "layout-worker.js")],
  bundle: true, minify: true, format: "iife", target: ["es2022"], write: false, logLevel: "warning",
});
const workerCode = worker.outputFiles[0].text;
await build({
  entryPoints: [join(src, "app.js")],
  bundle: true, minify: true, format: "iife", target: ["es2022"],
  outfile: join(dist, "app.js"),
  define: { __SKEIN_LAYOUT_WORKER__: JSON.stringify(workerCode) },
  legalComments: "none",
  logLevel: "warning",
});
copyFileSync(join(src, "index.html"), join(dist, "index.html"));
writeFileSync(join(dist, "style.css"), readFileSync(join(src, "style.css"), "utf8") + readFileSync(join(src, "town.css"), "utf8"));
cpSync(join(src, "fonts"), join(dist, "fonts"), { recursive: true }); // with their licences
console.log("viewer built → viewer/dist");
