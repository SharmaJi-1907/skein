// Generates a synthetic Python workspace for viewer and slice measurements.
//   node scripts/gen-synthetic.mjs <out-dir> <files> [--seed=1]
// About 20 symbols per file (2 classes with 4 methods, 6 functions, module code, 2 globals), cross-file imports, calls
// that resolve (certain), calls through attributes (probable or unknown) and dynamic calls (unknown). Deterministic.
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const [out, filesArg, ...rest] = process.argv.slice(2);
if (!out || !filesArg) { console.error("usage: node scripts/gen-synthetic.mjs <out-dir> <files> [--seed=1]"); process.exit(2); }
const nFiles = Number(filesArg);
const seed = Number((rest.find((a) => a.startsWith("--seed=")) ?? "--seed=1").slice(7));
let s = seed >>> 0 || 1;
const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
const pick = (n) => Math.floor(rnd() * n);

rmSync(out, { recursive: true, force: true });
// folders: pkg_a..pkg_h, each with sub_0..sub_k; files spread over them so folders have 5-40 files
const tops = Math.max(2, Math.min(12, Math.round(Math.sqrt(nFiles) / 3)));
const subsPer = Math.max(1, Math.round(nFiles / tops / 18));
const mods = [];
const perTop = Math.ceil(nFiles / tops), perSub = Math.ceil(perTop / subsPer);
for (let i = 0; i < nFiles; i++) {
  // contiguous blocks: neighbouring modules share a folder, as in real packages
  const t = Math.floor(i / perTop), sub = Math.floor((i % perTop) / perSub);
  const pkg = `pkg_${String.fromCharCode(97 + (t % 26))}${t >= 26 ? t : ""}`, subp = `sub_${sub}`;
  mods.push({ i, dir: join(pkg, subp), mod: `${pkg}.${subp}.mod_${i}`, file: join(pkg, subp, `mod_${i}.py`) });
}
const dirs = new Set(mods.map((m) => m.dir));
for (const d of dirs) { mkdirSync(join(out, d), { recursive: true }); writeFileSync(join(out, d, "__init__.py"), ""); writeFileSync(join(out, d.split("/")[0], "__init__.py"), ""); }

for (const m of mods) {
  // neighbours: mostly nearby modules (same folder), some far away, so folders form clusters with cross links
  const deps = new Set();
  const k = 3 + pick(3);
  while (deps.size < Math.min(k, nFiles - 1)) {
    const j = rnd() < 0.7 ? (m.i + 1 + pick(Math.min(24, nFiles - 1))) % nFiles : pick(nFiles);
    if (j !== m.i) deps.add(j);
  }
  const L = [];
  L.push(`"""Synthetic module ${m.i}."""`, "import os", "import json");
  for (const j of deps) L.push(`from ${mods[j].mod} import f_${j}_0, f_${j}_1, f_${j}_2, Cls_${j}_0`);
  L.push("", `LIMIT_${m.i} = ${pick(100)}`, `REGISTRY_${m.i} = {}`, "");
  const depList = [...deps];
  for (let c = 0; c < 2; c++) {
    L.push(`class Cls_${m.i}_${c}:`, `    """Class ${c}."""`, "");
    for (let me = 0; me < 4; me++) {
      L.push(`    def method_${me}(self, x):`);
      const j = depList[pick(depList.length)];
      L.push(`        y = f_${j}_${pick(3)}(x)`);
      if (me > 0) L.push(`        y = self.method_${me - 1}(y)`);
      if (rnd() < 0.25) L.push(`        handler = getattr(self, "method_0")`, `        handler(y)`);
      L.push(`        return y`, "");
    }
  }
  for (let f = 0; f < 6; f++) {
    L.push(`def f_${m.i}_${f}(x):`);
    if (f < 2) L.push(`    global LIMIT_${m.i}`, `    LIMIT_${m.i} = x`);
    else L.push(`    if x > LIMIT_${m.i}:`, `        return x`);
    const calls = 1 + pick(3);
    for (let c = 0; c < calls; c++) { const j = depList[pick(depList.length)]; L.push(`    x = f_${j}_${pick(3)}(x)`); }
    if (f > 2) L.push(`    x = f_${m.i}_${pick(f)}(x)`);
    if (rnd() < 0.3) { const j = depList[pick(depList.length)]; L.push(`    obj = Cls_${j}_0()`, `    obj.method_${pick(4)}(x)`); }
    if (rnd() < 0.15) L.push(`    REGISTRY_${m.i}.get("k")(x)`);
    L.push(`    return x`, "");
  }
  L.push(`if __name__ == "__main__":`, `    print(json.dumps(f_${m.i}_0(1)), os.getcwd())`, "");
  writeFileSync(join(out, m.file), L.join("\n"));
}
writeFileSync(join(out, "requirements.txt"), "requests==2.32.0\n");
console.log(`wrote ${nFiles} files in ${dirs.size} folders to ${out}`);
