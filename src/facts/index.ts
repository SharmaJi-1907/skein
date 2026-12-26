import { countLines } from "../domain/classify.js";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { GraphStore } from "../graph/store.js";
import type { WalkResult } from "../intake/walk.js";
import type { Fact } from "../domain/kinds.js";
import type { FileRecord } from "../resolve/types.js";
import { dockerEntryTarget } from "./entries.js";
import { tagAttrValues } from "../bridges/text.js";

/** CMD/ENTRYPOINT lines of one Dockerfile traced into the project; later ones are listed without tracing (each trace walks the file's COPY lines). */
const MAX_DOCKER_COMMANDS = 64;

/**
 * Project facts (B1–B7, B9, T11, T12). Everything here is a parsing result about the analysed code.
 * Reading the environment marker files inside walls is allowed; executing anything is not.
 */

const MANIFESTS: Record<string, string> = {
  "pyproject.toml": "Python project", "setup.py": "Python setup", "setup.cfg": "Python setup", "requirements.txt": "Python requirements", "Pipfile": "Pipenv",
  "environment.yml": "Conda environment", "environment.yaml": "Conda environment", "poetry.lock": "Poetry", "uv.lock": "uv",
  "package.json": "Node package", "tsconfig.json": "TypeScript config", "Cargo.toml": "Rust crate", "go.mod": "Go module", "pom.xml": "Maven", "build.gradle": "Gradle", "build.gradle.kts": "Gradle (Kotlin DSL)", "settings.gradle": "Gradle settings", "settings.gradle.kts": "Gradle settings",
  "CMakeLists.txt": "CMake", "Makefile": "Make", "meson.build": "Meson", "platformio.ini": "PlatformIO", "package.xml": "ROS package", "CMakePresets.json": "CMake presets", "conanfile.txt": "Conan", "conanfile.py": "Conan", "vcpkg.json": "vcpkg",
  "AndroidManifest.xml": "Android manifest", "Dockerfile": "Docker", "docker-compose.yml": "Docker Compose", "docker-compose.yaml": "Docker Compose", "compose.yml": "Docker Compose", "compose.yaml": "Docker Compose",
  ".python-version": "Python version pin", "runtime.txt": "Runtime pin", "tox.ini": "tox", "noxfile.py": "nox", "Procfile": "Procfile", "Gemfile": "Ruby gems", "composer.json": "Composer",
};

const AI_PATTERNS: { name: string; re: RegExp; kind: "local" | "cloud" | "framework" }[] = [
  { name: "OpenAI", re: /\b(import\s+openai|from\s+openai\b|api\.openai\.com|require\(["']openai["']\)|from\s+["']openai["'])/, kind: "cloud" },
  { name: "Anthropic", re: /\b(import\s+anthropic|from\s+anthropic\b|api\.anthropic\.com|@anthropic-ai\/sdk)/, kind: "cloud" },
  { name: "Google Gemini", re: /\b(google\.generativeai|from\s+google\s+import\s+genai|generativelanguage\.googleapis\.com|@google\/generative-ai)/, kind: "cloud" },
  { name: "Mistral", re: /\b(mistralai|api\.mistral\.ai)/, kind: "cloud" },
  { name: "Cohere", re: /\b(import\s+cohere|api\.cohere\.ai|api\.cohere\.com)/, kind: "cloud" },
  { name: "Groq", re: /\b(from\s+groq\b|import\s+groq\b|api\.groq\.com)/, kind: "cloud" },
  { name: "AWS Bedrock", re: /\b(bedrock-runtime|boto3\.client\(\s*["']bedrock)/, kind: "cloud" },
  { name: "Azure OpenAI", re: /\b(AzureOpenAI|openai\.azure\.com)/, kind: "cloud" },
  { name: "Ollama", re: /\b(import\s+ollama|from\s+ollama\b|localhost:11434|127\.0\.0\.1:11434|ollama\.chat|ollama\.generate)/, kind: "local" },
  { name: "llama.cpp", re: /\b(llama_cpp|from\s+llama_cpp|llama-cpp-python|LlamaCpp)/, kind: "local" },
  { name: "vLLM", re: /\b(import\s+vllm|from\s+vllm\b)/, kind: "local" },
  { name: "Hugging Face Transformers", re: /\b(from\s+transformers\s+import|import\s+transformers|AutoModel|AutoTokenizer|pipeline\(\s*["']text-generation)/, kind: "local" },
  { name: "Hugging Face Hub", re: /\b(huggingface_hub|hf_hub_download|huggingface\.co\/)/, kind: "local" },
  { name: "sentence-transformers", re: /\b(sentence_transformers|SentenceTransformer)/, kind: "local" },
  { name: "LangChain", re: /\b(from\s+langchain|import\s+langchain|langchain_openai|langchain_community|langchain_core)/, kind: "framework" },
  { name: "LlamaIndex", re: /\b(llama_index)/, kind: "framework" },
  { name: "Model Context Protocol", re: /\b(from\s+mcp\b|import\s+mcp\b|@modelcontextprotocol\/)/, kind: "framework" },
  { name: "PyTorch model loading", re: /\b(torch\.load\(|torch\.hub\.load\(|\.from_pretrained\()/, kind: "local" },
  { name: "ONNX Runtime", re: /\b(onnxruntime|InferenceSession\()/, kind: "local" },
  { name: "TensorFlow / Keras model", re: /\b(tf\.keras\.models\.load_model|tf\.saved_model\.load|keras\.models\.load_model)/, kind: "local" },
  { name: "OpenAI-compatible endpoint", re: /\/v1\/chat\/completions/, kind: "cloud" },
];

export async function collectFacts(store: GraphStore, walk: WalkResult, files: Map<string, FileRecord>, texts: Map<string, string>): Promise<void> {
  store.clearFacts();
  const facts: Fact[] = [];
  const add = (category: string, key: string, value: string, p: string | null = null, line: number | null = null) => facts.push({ category, key, value, path: p, line });

  // --- size ---
  add("size", "files", String(walk.stats.files));
  add("size", "folders", String(walk.stats.folders));
  add("size", "bytes", String(walk.stats.bytes));
  const lineCountOf = (relPath: string): number => { const r = files.get(relPath); if (r) return r.result.lineCount; const t = texts.get(relPath); return t === undefined ? 0 : countLines(t); };
  let lines = 0; for (const f of walk.files) lines += lineCountOf(f.relPath);
  add("size", "lines_of_code", String(lines));
  // Library walls: every library_wall node of the graph, the same set the viewer draws and counts — wall folders found
  // on disk (venv, node_modules, vendor…) plus the synthetic walls resolution created (standard library, external packages).
  const walls = libraryWallCounts(store);
  add("size", "walls", String(walls.total));
  add("size", "noise_entries", String(walk.stats.noise));

  // --- languages ---
  const byLang = new Map<string, { files: number; bytes: number; lines: number }>();
  for (const f of walk.files) {
    const e = byLang.get(f.language) ?? { files: 0, bytes: 0, lines: 0 };
    e.files++; e.bytes += f.size; e.lines += lineCountOf(f.relPath);
    byLang.set(f.language, e);
  }
  const totalBytes = Math.max(1, walk.stats.bytes);
  for (const [lang, e] of [...byLang.entries()].sort((a, b) => b[1].bytes - a[1].bytes)) {
    add("languages", lang, JSON.stringify({ files: e.files, bytes: e.bytes, lines: e.lines, share: Math.round((e.bytes / totalBytes) * 1000) / 10 }));
  }

  // --- manifests, build files, docker, env ---
  for (const f of walk.files) {
    const base = f.relPath.split("/").pop()!;
    const kind = MANIFESTS[base] ?? (base.startsWith("requirements") && base.endsWith(".txt") ? "Python requirements" : base.startsWith("Dockerfile") ? "Docker" : base.startsWith("docker-compose") ? "Docker Compose" : /\.launch(\.py|\.xml)?$/.test(base) ? "ROS launch file" : null);
    if (!kind) continue;
    const cat = kind.startsWith("Docker") ? "docker" : /CMake|Make|Meson|PlatformIO|Gradle|Maven|tox|nox|Conan|vcpkg/.test(kind) ? "build" : "manifests";
    add(cat, f.relPath, kind, f.relPath);
    const text = texts.get(f.relPath);
    if (!text) continue;
    if (base === "pyproject.toml") {
      const rp = text.match(/requires-python\s*=\s*["']([^"']+)["']/); if (rp) add("languages", "python_version_required", rp[1]!, f.relPath);
      // `^\s*name` with `\s*` crossing blank lines retried every line start of a blank run against the whole run; only blanks
      // on the name's own line are possible before it (any line terminator in between is itself a line start for `^`)
      const nm = text.match(/^[^\S\n\r\u2028\u2029]*name\s*=\s*["']([^"']+)["']/m); if (nm) add("manifests", "project_name", nm[1]!, f.relPath);
      const deps = dependencyList(text);
      if (deps !== null) for (const d of deps.split(/[\n,]/).map((s) => s.trim().replace(/^["']|["'],?$/g, "")).filter(Boolean)) add("dependencies", d.split(/[<>=!~\[ ;]/)[0]!, d, f.relPath);
    }
    if (base.startsWith("requirements") && base.endsWith(".txt")) {
      for (const [i, raw] of text.split("\n").entries()) { const l = raw.trim(); if (!l || l.startsWith("#") || l.startsWith("-")) continue; add("dependencies", l.split(/[<>=!~\[ ;]/)[0]!, l, f.relPath, i + 1); }
    }
    if (base === ".python-version") add("languages", "python_version_pinned", text.trim(), f.relPath);
    if (base === "package.json") {
      try { const j = JSON.parse(text) as { name?: string; dependencies?: Record<string, string>; scripts?: Record<string, string>; engines?: { node?: string } };
        if (j.name) add("manifests", "project_name", j.name, f.relPath);
        if (j.engines?.node) add("languages", "node_version_required", j.engines.node, f.relPath);
        for (const [k, v] of Object.entries(j.dependencies ?? {})) add("dependencies", k, `${k}@${v}`, f.relPath);
        for (const [k, v] of Object.entries(j.scripts ?? {})) add("entry_points", `npm run ${k}`, v, f.relPath);
      } catch { /* not valid JSON: the parse failure table has it */ }
    }
    if (base.startsWith("Dockerfile")) {
      let commands = 0;
      for (const [i, raw] of text.split("\n").entries()) {
        const l = raw.trim();
        const from = l.match(/^FROM\s+(\S+)/i); if (from) add("docker", "base_image", from[1]!, f.relPath, i + 1);
        const cmd = l.match(/^(CMD|ENTRYPOINT)\s+(.+)$/i);
        if (cmd) {
          // on the project file the literal command runs, when provable; otherwise on the Dockerfile, saying why
          const t = ++commands > MAX_DOCKER_COMMANDS ? { path: null, why: `more than ${MAX_DOCKER_COMMANDS} CMD/ENTRYPOINT lines in this Dockerfile` } : dockerEntryTarget(cmd[2]!, f.relPath, text, files, texts);
          if (t.path) add("entry_points", `docker ${cmd[1]!.toUpperCase()}`, `${cmd[2]!} → ${t.path}  (${f.relPath}:${i + 1})`, t.path, null);
          else add("entry_points", `docker ${cmd[1]!.toUpperCase()}`, `${cmd[2]!}  (not traced into the project: ${t.why})`, f.relPath, i + 1);
        }
        const expose = l.match(/^EXPOSE\s+(.+)$/i); if (expose) add("docker", "expose", expose[1]!, f.relPath, i + 1);
      }
    }
    if (/^(docker-)?compose\.ya?ml$/.test(base)) {
      for (const m of text.matchAll(/^\s{2}([A-Za-z0-9_-]+):\s*$/gm)) add("docker", "compose_service", m[1]!, f.relPath);
    }
    if (base === "package.xml") { const n = text.match(/<name>([^<]+)<\/name>/); if (n) add("manifests", "ros_package", n[1]!, f.relPath); }
    if (base === "AndroidManifest.xml") {
      for (const m of tagAttrValues(text, /<activity/g, 'android:name="')) add("entry_points", "android activity", m.value, f.relPath);
      for (const m of tagAttrValues(text, /<service/g, 'android:name="')) add("entry_points", "android service", m.value, f.relPath);
    }
    if (base === "CMakeLists.txt") { for (const m of text.matchAll(/add_executable\(\s*([A-Za-z0-9_.-]+)/g)) add("entry_points", "cmake executable", m[1]!, f.relPath); }
    if (base === "platformio.ini") { for (const env of platformioEnvs(text)) add("build", "platformio_env", env, f.relPath); }
  }

  // --- environments (walls) ---
  for (const w of walk.walls) {
    add("walls", w.relPath, w.reason, w.relPath);
    try {
      const cfg = await fs.readFile(path.join(w.absPath, "pyvenv.cfg"), "utf8");
      const v = cfg.match(/^version(?:_info)?\s*=\s*(.+)$/m);
      add("environments", w.relPath, `Python virtual environment${v ? `, Python ${v[1]!.trim()}` : ""}`, w.relPath);
    } catch { /* not a venv */ }
    if (/node_modules$/.test(w.relPath)) add("environments", w.relPath, "Node modules", w.relPath);
  }
  for (const w of walls.synthetic) add("walls", w.qualifiedName, `${w.name} (outside the project; no folder on disk)`);

  // --- git ---
  try {
    const gitDir = path.join(walk.root, ".git");
    const st = await fs.stat(gitDir);
    add("git", "present", "yes", ".git");
    if (st.isDirectory()) {
      const head = (await fs.readFile(path.join(gitDir, "HEAD"), "utf8")).trim();
      const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/);
      add("git", "branch", ref ? ref[1]! : head.slice(0, 12), ".git/HEAD");
      try { const cfg = await fs.readFile(path.join(gitDir, "config"), "utf8"); const url = cfg.match(/url\s*=\s*(.+)/); if (url) add("git", "remote", url[1]!.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, "$1"), ".git/config"); /* never store credentials embedded in the URL (https://user:token@host) */ } catch { /* none */ }
    }
  } catch { add("git", "present", "no"); }

  // --- entry points from code ---
  for (const f of files.values()) {
    for (const n of f.result.nodes) {
      if (n.kind === "module_code" && n.meta?.entryPoint) add("entry_points", f.language === "python" ? "python __main__" : String(n.meta.entryPoint), f.relPath, f.relPath, n.startLine);
      if ((n.kind === "function") && n.name === "main" && n.parentQualifiedName === null) add("entry_points", "main function", `${f.relPath}:${n.name}`, f.relPath, n.startLine);
      // entry points recorded by adapters on other definitions: Java/C#/Scala `main` methods, Arduino setup/loop, Scala `extends App`
      else if (n.kind !== "module_code" && typeof n.meta?.entryPoint === "string") add("entry_points", n.meta.entryPoint === "main" ? "main method" : n.meta.entryPoint, `${f.relPath}:${n.qualifiedName}`, f.relPath, n.startLine);
    }
    const base = f.relPath.split("/").pop()!;
    if (base === "manage.py") add("entry_points", "django manage.py", f.relPath, f.relPath);
    if (base === "app.py" || base === "main.py" || base === "wsgi.py" || base === "asgi.py") add("entry_points", "conventional entry file", f.relPath, f.relPath);
  }

  // --- AI usage ---
  for (const [relPath, text] of texts) {
    for (const p of AI_PATTERNS) {
      const m = p.re.exec(text);
      if (!m) continue;
      const line = text.slice(0, m.index).split("\n").length;
      add("ai_usage", p.name, p.kind, relPath, line);
    }
  }

  store.transaction(() => { for (const f of facts) store.addFact(f); });
}

/** pyproject `dependencies = [...]`, as `/^dependencies\s*=\s*\[([\s\S]*?)\]/m` captures it: a first head with no "]" after it means none. */
function dependencyList(text: string): string | null {
  const h = /^dependencies\s*=\s*\[/m.exec(text); if (!h) return null;
  const a = h.index + h[0].length; const e = text.indexOf("]", a);
  return e < 0 ? null : text.slice(a, e);
}

/** platformio.ini `[env:name]`, as `/^\[env:([^\]]+)\]/gm` finds them (`[^\]]+` crosses lines): no "]" after a head means no more. */
function platformioEnvs(text: string): string[] {
  const out: string[] = []; const head = /^\[env:/gm;
  for (let pos = 0; ;) {
    head.lastIndex = pos; const h = head.exec(text); if (!h) break;
    const a = h.index + 5; const e = text.indexOf("]", a);
    if (e < 0) break;
    if (e > a) { out.push(text.slice(a, e)); pos = e + 1; } else pos = h.index + 1;
  }
  return out;
}

/**
 * The one definition of "library walls" shared by the index report, the facts and the viewer: every `library_wall` node.
 * `folders` are wall folders found on disk; `synthetic` are walls for code outside the project (standard library, external packages).
 */
export function libraryWallCounts(store: GraphStore): { total: number; folders: number; synthetic: { name: string; qualifiedName: string }[] } {
  const rows = store.db.prepare("SELECT name, qualified_name, path FROM nodes WHERE kind = 'library_wall' ORDER BY qualified_name").all() as unknown as { name: string; qualified_name: string; path: string | null }[];
  const synthetic = rows.filter((r) => (r.path ?? "").startsWith("<")).map((r) => ({ name: r.name, qualifiedName: r.qualified_name }));
  return { total: rows.length, folders: rows.length - synthetic.length, synthetic };
}
