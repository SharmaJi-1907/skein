import type { Language, PathClass } from "./kinds.js";

/**
 * Path classification (D6, T3). Pure. Works on workspace-relative forward-slash paths.
 */

// `env` is not here: it is also an ordinary package name (`org.openbot.robot.env`, `src/env/`). A virtual environment
// called `env` is still walled by its pyvenv.cfg marker (WALL_MARKER_FILES).
const WALL_DIRS = new Set([
  "node_modules", "site-packages", "dist-packages", "venv", ".venv", ".env",
  "vendor", "third_party", "third-party", "thirdparty", "3rdparty", "_vendor", "vendored", "bower_components", ".tox", ".nox",
  "Pods", ".gradle", "build/_deps", "_deps", "target/debug/deps", "target/release/deps",
  ".cargo/registry", "go/pkg/mod", "__pypackages__", "managed_components", "libdeps",
]);

const NOISE_DIRS = new Set([
  ".git", ".hg", ".svn", "__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache",
  ".idea", ".vscode", ".vs", ".DS_Store", "build", "dist", "out", "bin", "obj", "target",
  ".next", ".nuxt", ".cache", "coverage", "htmlcov", ".eggs", "logs", "log", ".skein",
  "cmake-build-debug", "cmake-build-release", ".turbo", ".parcel-cache", ".pio", ".dart_tool", ".svelte-kit", ".angular",
  "_build", ".elixir_ls", "dist-newstyle", ".stack-work", "zig-cache", ".zig-cache", "zig-out", "elm-stuff", ".bundle", ".serverless", ".aws-sam", ".docusaurus", ".astro",
  ".output", ".vercel", ".expo", ".terraform", ".ipynb_checkpoints", ".yarn", "DerivedData", "__MACOSX",
]);

const NOISE_EXT = new Set([
  ".pyc", ".pyo", ".o", ".obj", ".a", ".so", ".dylib", ".dll", ".exe", ".bin", ".elf", ".hex",
  ".class", ".jar", ".war", ".apk", ".aab", ".dex", ".wasm", ".lock",
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".svg", ".webp", ".tiff", ".psd",
  ".mp3", ".mp4", ".wav", ".ogg", ".avi", ".mov", ".mkv", ".flac",
  ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar", ".tgz",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".log", ".tmp", ".bak", ".swp", ".map", ".min.js", ".min.css", ".db", ".sqlite", ".sqlite3",
  ".pb", ".onnx", ".pt", ".pth", ".h5", ".ckpt", ".safetensors", ".npy", ".npz", ".pkl", ".joblib",
  ".ttf", ".otf", ".woff", ".woff2", ".eot",
]);

const NOISE_FILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "Pipfile.lock",
  "Cargo.lock", "go.sum", "composer.lock", "Gemfile.lock", "uv.lock", "bun.lockb",
]);

/** A venv is a wall even when not named like one: it has one of these inside. Callers pass dir markers. */
export const WALL_MARKER_FILES = new Set(["pyvenv.cfg", "conda-meta", "bin/activate_this.py", "Scripts/activate_this.py"]);

/**
 * A folder that a build tool wrote, whatever its name: copies of the project's code and generated scripts, never the
 * project itself. ROS puts a whole second copy of the workspace in `install/` (`devel/` in ROS 1). Returns the reason, or
 * null. `has` says whether the folder holds an entry. `COLCON_IGNORE` alone proves nothing: people put it in packages of
 * their own to leave them out of a build, so it counts only in folders named like colcon's.
 */
export function builtFolder(name: string, has: (entry: string) => boolean): string | null {
  if (has(".colcon_install_layout") || has("_local_setup_util_sh.py") || has("_setup_util.py")) return "built by ROS (a copy of the project's code)";
  if (/^(build|install|log)/i.test(name) && has("COLCON_IGNORE")) return "built by ROS (a copy of the project's code)";
  if ((has("CMakeCache.txt") || has("build.ninja")) && !has("CMakeLists.txt") && !has("package.json")) return "built by CMake";
  if (has("CACHEDIR.TAG")) return "a cache";
  if (name === "Library" && (has("ArtifactDB") || has("ScriptAssemblies"))) return "built by Unity";
  return null;
}

export interface Classification {
  pathClass: PathClass;
  /** For walls: the wall root (first wall segment). For others: null. */
  wallRoot: string | null;
  reason: string;
}

export function classifyPath(relPath: string, isDir: boolean, extraWallRoots: ReadonlySet<string> = new Set()): Classification {
  const segs = relPath.split("/").filter(Boolean);
  // Walk from the root; the first wall or noise segment decides.
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const prefix = segs.slice(0, i + 1).join("/");
    const isLast = i === segs.length - 1;
    if (extraWallRoots.has(prefix)) {
      return { pathClass: "library_wall", wallRoot: prefix, reason: `inside a detected environment at ${prefix}` };
    }
    if (WALL_DIRS.has(seg) && (!isLast || isDir)) {
      return { pathClass: "library_wall", wallRoot: prefix, reason: `inside library folder ${seg}` };
    }
    if ((NOISE_DIRS.has(seg) || /.\.egg-info$/.test(seg)) && (!isLast || isDir)) {
      return { pathClass: "noise", wallRoot: null, reason: `inside ignored folder ${seg}` };
    }
  }
  if (isDir) return { pathClass: "own_code", wallRoot: null, reason: "folder" };
  const base = segs[segs.length - 1] ?? "";
  if (NOISE_FILES.has(base)) return { pathClass: "noise", wallRoot: null, reason: "lock file" };
  const lower = base.toLowerCase();
  for (const ext of NOISE_EXT) {
    if (lower.endsWith(ext)) return { pathClass: "noise", wallRoot: null, reason: `binary or generated (${ext})` };
  }
  return { pathClass: "own_code", wallRoot: null, reason: "source" };
}

const EXT_LANG: Record<string, Language> = {
  ".py": "python", ".pyi": "python", ".pyw": "python",
  ".c": "c", ".h": "c",
  ".cc": "cpp", ".cpp": "cpp", ".cxx": "cpp", ".hpp": "cpp", ".hh": "cpp", ".hxx": "cpp", ".ino": "cpp", ".cu": "cpp",
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescript",
  ".java": "java", ".kt": "kotlin", ".kts": "kotlin", ".go": "go", ".rs": "rust",
  ".cs": "c_sharp", ".rb": "ruby", ".php": "php", ".lua": "lua", ".scala": "scala", ".sc": "scala", ".zig": "zig",
  ".sh": "shell", ".bash": "shell", ".zsh": "shell",
  ".yml": "yaml", ".yaml": "yaml", ".json": "json", ".toml": "toml", ".xml": "xml",
  ".md": "markdown", ".html": "html", ".htm": "html", ".css": "css", ".scss": "css", ".sql": "sql",
  ".cmake": "cmake", ".proto": "proto", ".launch": "launch",
  // source languages with no adapter yet: detected so `coverage.limitations` names them instead of calling them "unknown"
  // (`.m` is left out: it is Objective-C or MATLAB, and the extension alone cannot tell)
  ".swift": "swift", ".dart": "dart", ".mm": "objc", ".vue": "vue", ".svelte": "svelte",
};

const NAME_LANG: Record<string, Language> = {
  "dockerfile": "dockerfile", "makefile": "make", "gnumakefile": "make", "cmakelists.txt": "cmake",
  "setup.py": "python", "manage.py": "python", "wscript": "python", "sconstruct": "python",
};

export function detectLanguage(relPath: string): Language {
  const base = relPath.split("/").pop() ?? relPath;
  const lower = base.toLowerCase();
  const byName = NAME_LANG[lower];
  if (byName) return byName;
  if (lower.startsWith("dockerfile.")) return "dockerfile";
  if (lower.endsWith(".launch.py")) return "python";
  // Laravel Blade templates are HTML with template directives, not PHP source; parsing them as PHP only produces failures.
  if (lower.endsWith(".blade.php")) return "html";
  if (lower.endsWith(".launch.xml")) return "launch";
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return "unknown";
  return EXT_LANG[lower.slice(dot)] ?? "unknown";
}

/** `.h` is ambiguous between C and C++. Callers may upgrade it when the folder has .cpp files. */
export function isHeader(relPath: string): boolean {
  const l = relPath.toLowerCase();
  return l.endsWith(".h") || l.endsWith(".hpp") || l.endsWith(".hh") || l.endsWith(".hxx");
}

/**
 * `.h` rule (D23, C/C++): a `.h` file is C unless its own text shows a construct that only C++ has. Evidence, looked
 * for outside comments, string literals and `#if(def) __cplusplus` blocks (a C header made includable from C++ is still C):
 * `namespace`, `class X {`/`class X :`, `template <`, an access specifier `public:`, `using namespace`, the scope
 * operator `::`, `operator` overloads, `virtual`, `nullptr`, `constexpr`, `typename`, C++ casts, or an `#include` of a
 * standard header with no extension (`<string>`, `<vector>`). A header with none of these is valid C and parses
 * correctly as C, whoever includes it.
 */
export function headerLanguage(text: string): "c" | "cpp" {
  const code = stripCppGuardedBlocks(stripCommentsAndStrings(text));
  return CPP_EVIDENCE.some((re) => re.test(code)) ? "cpp" : "c";
}

const CPP_EVIDENCE: RegExp[] = [
  /\bnamespace\s+[A-Za-z_]\w*(\s*::\s*[A-Za-z_]\w*)*\s*\{/, /\bnamespace\s*\{/,
  /\bclass\s+[A-Za-z_]\w*(\s+final)?\s*[:{]/, /\btemplate\s*</, /^\s*(public|private|protected)\s*:/m,
  /\busing\s+namespace\b/, /[A-Za-z_>]\s*::\s*~?[A-Za-z_]/, /\boperator\s*(\(\)|\[\]|[-+*/%^&|~!=<>]{1,3}|new\b|delete\b)\s*\(/,
  /\bvirtual\b/, /\bnullptr\b/, /\bconstexpr\b/, /\btypename\b/, /\b(static|dynamic|reinterpret|const)_cast\s*</,
  /^\s*#\s*include\s*<[a-z_]+>/m,
];

function stripCommentsAndStrings(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (m) => (m.startsWith("/") ? m.replace(/[^\n]/g, " ") : '""'));
}

/** Remove `#ifdef __cplusplus` / `#if defined(__cplusplus)` blocks (up to the matching #else/#endif). */
function stripCppGuardedBlocks(s: string): string {
  const out: string[] = [];
  let depth = 0; let skipAt = -1;
  for (const lineText of s.split("\n")) {
    const l = lineText.trim();
    if (/^#\s*if/.test(l)) {
      depth++;
      if (skipAt < 0 && /^#\s*(ifdef\s+__cplusplus\b|if\s+.*\bdefined\s*\(?\s*__cplusplus\b)/.test(l)) skipAt = depth;
      if (skipAt < 0) out.push(lineText);
      continue;
    }
    if (/^#\s*(else|elif)/.test(l) && skipAt === depth) { skipAt = -1; continue; }
    if (/^#\s*endif/.test(l)) { if (skipAt === depth) skipAt = -1; depth--; if (skipAt < 0) out.push(lineText); continue; }
    if (skipAt < 0) out.push(lineText);
  }
  return out.join("\n");
}

/**
 * Language proved by a `#!` line, for files with no extension (`bin/deploy`, `scripts/setup`). Only the generic-tier
 * script languages whose files are otherwise recognised by extension: shell, Ruby, PHP, Lua. Null when not proven.
 */
export function shebangLanguage(firstLine: string): Language | null {
  const m = /^#!\s*(\S+)(?:\s+(?:-\S+\s+)*(\S+))?/.exec(firstLine);
  if (!m) return null;
  const prog = (m[1]!.endsWith("/env") ? (m[2] ?? "") : m[1]!).split("/").pop() ?? "";
  if (/^(ba|z|k|da|a)?sh$/.test(prog)) return "shell";
  if (/^ruby[\d.]*$/.test(prog)) return "ruby";
  if (/^php[\d.]*$/.test(prog)) return "php";
  if (/^(lua[\d.]*|luajit|resty)$/.test(prog)) return "lua";
  return null;
}

/** Lines of text as people count them: the newline that ends the last line does not start another. */
export const countLines = (text: string): number => (text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

/**
 * Files whose text is never returned, whatever their language: keys, tokens and passwords. A prompt-injected agent could
 * otherwise index a folder holding them and ask for the "source" of `id_rsa` or `.env`.
 */
export function isSecretFile(relPath: string): boolean {
  const base = (relPath.split(/[\\/]/).pop() ?? relPath).toLowerCase();
  return /^\.env(\..*)?$/.test(base) || base.endsWith(".env")
    || /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?(\..*)?$/.test(base)
    || /\.(pem|key|p12|pfx|jks|keystore|ppk|gpg|asc|kdbx)$/.test(base)
    || [".npmrc", ".pypirc", ".netrc", "_netrc", ".pgpass", ".git-credentials", ".htpasswd", ".dockercfg", "known_hosts", "authorized_keys"].includes(base)
    || /^\.?credentials(\..*)?$/.test(base)
    || /^\.?secrets?\.(ya?ml|json|toml|ini|cfg|conf|properties|txt)$/.test(base) || /^service[-_]?account[^/]*\.json$/.test(base);
}
