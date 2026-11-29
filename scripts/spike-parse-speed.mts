// Phase 0 spike 1: tree-sitter parse speed in Node for Python.
import { PythonAdapter } from "../src/adapters/python/index.js";
const a = new PythonAdapter(); await a.init();
// Synthesize a 10,000-line realistic file.
const chunk = `
class Service${"X"}:
    def __init__(self, repo, cache=None):
        self.repo = repo
        self.cache = cache or {}
    def get(self, key: str) -> dict:
        if key in self.cache:
            return self.cache[key]
        row = self.repo.fetch(key)
        self.cache[key] = transform(row)
        return self.cache[key]
def transform(row):
    out = {}
    for k, v in row.items():
        out[k.lower()] = str(v).strip()
    return out
`;
let src = ""; let i = 0;
while (src.split("\n").length < 10000) { src += chunk.replace("X", String(i++)); }
const lines = src.split("\n").length;
const t0 = performance.now();
const r = a.parse("big.py", src);
const t1 = performance.now();
// Warm run x5
let total = 0; for (let k = 0; k < 5; k++) { const s = performance.now(); a.parse("big.py", src); total += performance.now() - s; }
console.log(`spike1 parse+extract: ${lines} lines, ${r.nodes.length} nodes, ${r.references.length} refs; cold ${(t1 - t0).toFixed(0)} ms, warm avg ${(total / 5).toFixed(0)} ms => ${((total / 5) / (lines / 1000)).toFixed(1)} ms per 1000 lines`);
