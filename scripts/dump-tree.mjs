// Development aid for writing a language spec: print the tree-sitter tree of a file with field names.
//   node scripts/dump-tree.mjs <grammar> <file>        e.g. node scripts/dump-tree.mjs java Sample.java
//   echo 'fn main() {}' | node scripts/dump-tree.mjs rust -
// Grammar names are the keys of GRAMMARS in scripts/copy-grammars.mjs. Loads the vendored grammars/ only.
import { Parser, Language } from "web-tree-sitter";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [grammar, file] = process.argv.slice(2);
if (!grammar || !file) { console.error("usage: node scripts/dump-tree.mjs <grammar> <file|->"); process.exit(2); }
const wasm = join(dirname(fileURLToPath(import.meta.url)), "..", "grammars", `tree-sitter-${grammar}.wasm`);
await Parser.init();
const lang = await Language.load(new Uint8Array(readFileSync(wasm)));
const parser = new Parser(); parser.setLanguage(lang);
const tree = parser.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
const show = (n, depth, field) => {
  if (!n.isNamed) return;
  const leaf = n.childCount === 0 ? ` ${JSON.stringify(n.text)}` : "";
  console.log(`${"  ".repeat(depth)}${field ? field + ": " : ""}${n.type}${leaf}  [${n.startPosition.row + 1}]`);
  for (let i = 0; i < n.childCount; i++) show(n.child(i), depth + 1, n.fieldNameForChild(i));
};
show(tree.rootNode, 0, null);
tree.delete();
