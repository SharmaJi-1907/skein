/**
 * Bridge sides found in file text rather than in adapter references: configuration and environment keys, database tables,
 * Next.js file-based routes and curl in shell scripts. Each pattern below is a fixed syntax of a file format or a library
 * call (data, like catalog.ts); nothing is inferred from names. Comment lines are skipped. Every side keeps file and line so
 * the engine can attribute it to the unit that contains it.
 */

export interface TextSide {
  kind: "config" | "db" | "http";
  role: "provider" | "consumer";
  identifier: string;
  file: string;
  line: number;
  framework: string;
  method?: string | null;
  /** The side's unit is this qualified name in the file (Next.js exported handlers), else the unit containing the line. */
  unitQn?: string;
  /** For the http route of a Next.js page handler: matching skips the method. */
  note?: string;
  /** curl: the absolute URL as written, so the engine can check its host. */
  url?: string;
}
export interface TextDynamic { kind: "config" | "db" | "http"; role: "provider" | "consumer"; framework: string; text: string; file: string; line: number }

const CODE_EXT = /\.(py|pyi|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|java|kt|kts|scala|cs|c|h|cc|cpp|cxx|hpp|hh|hxx|ino|rs|rb|php|swift|lua)$/i;
const COMMENT = /^\s*(#|\/\/|\*|\/\*|--)/;

function lineAt(text: string, offset: number): number { let n = 1; for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) n++; return n; }
function linesOf(text: string): string[] { return text.split("\n"); }

// ------------------------------------------------------------------ configuration and environment keys

const ENV_READERS: { framework: string; ext: RegExp; re: RegExp; dyn?: RegExp }[] = [
  { framework: "python os.environ", ext: /\.pyi?$/, re: /\bos\.(?:environ\.get|getenv)\(\s*[rbuRBU]?["']([A-Za-z_][A-Za-z0-9_]*)["']|\b(?:os\.)?environ\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]|\benv(?:\.str|\.int|\.bool|\.list|\.url|\.db)?\(\s*["']([A-Z_][A-Z0-9_]*)["']/g,
    dyn: /\bos\.(?:environ\.get|getenv)\(\s*([A-Za-z_][\w.]*|f["'][^"']*["'])\s*[,)]|\bos\.environ\[\s*([A-Za-z_][\w.]*|f["'][^"']*["'])\s*\]/g },
  { framework: "node process.env", ext: /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/, re: /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)|\bprocess\.env\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\]|\bimport\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    dyn: /\bprocess\.env\[\s*([A-Za-z_$][\w$.]*|`[^`]*\$\{[^`]*`)\s*\]/g },
  { framework: "go os.Getenv", ext: /\.go$/, re: /\bos\.(?:Getenv|LookupEnv)\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g, dyn: /\bos\.(?:Getenv|LookupEnv)\(\s*([A-Za-z_][\w.]*)\s*\)/g },
  { framework: "jvm System.getenv", ext: /\.(java|kt|kts|scala)$/, re: /\bSystem\.getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g, dyn: /\bSystem\.getenv\(\s*([A-Za-z_][\w.]*)\s*\)/g },
  { framework: "c getenv", ext: /\.(c|h|cc|cpp|cxx|hpp|hh|hxx|ino)$/, re: /\b(?:std::)?(?:secure_)?getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g },
  { framework: "rust std::env", ext: /\.rs$/, re: /\benv::var(?:_os)?\(\s*"([A-Za-z_][A-Za-z0-9_]*)"|\b(?:option_)?env!\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g },
  { framework: "ruby ENV", ext: /\.rb$/, re: /\bENV\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]|\bENV\.fetch\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g },
  { framework: "php getenv/env()", ext: /\.php$/, re: /\bgetenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']|\$_ENV\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']|\benv\(\s*["']([A-Z_][A-Z0-9_]*)["']/g },
  { framework: ".NET Environment", ext: /\.cs$/, re: /\bEnvironment\.GetEnvironmentVariable\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g },
];

export function configSides(path: string, text: string): { sides: TextSide[]; dynamic: TextDynamic[] } {
  const sides: TextSide[] = []; const dynamic: TextDynamic[] = [];
  const base = path.split("/").pop()!;
  const ls = linesOf(text);
  const def = (identifier: string, line: number, framework: string) => sides.push({ kind: "config", role: "provider", identifier, file: path, line, framework });
  // dotenv files
  if (/^\.env(\..+)?$|\.env$/.test(base)) {
    ls.forEach((l, i) => { const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/); if (m && !COMMENT.test(l)) def(m[1]!, i + 1, "dotenv"); });
    return { sides, dynamic };
  }
  // Dockerfile ENV / ARG
  if (/^Dockerfile|\.dockerfile$|^Containerfile/i.test(base)) {
    ls.forEach((l, i) => {
      const m = l.match(/^\s*(ENV|ARG)\s+(.+)$/i); if (!m) return;
      const body = m[2]!;
      if (/=/.test(body)) for (const kv of body.matchAll(/([A-Za-z_][A-Za-z0-9_]*)=/g)) def(kv[1]!, i + 1, `Dockerfile ${m[1]!.toUpperCase()}`);
      else { const k = body.match(/^([A-Za-z_][A-Za-z0-9_]*)/); if (k) def(k[1]!, i + 1, `Dockerfile ${m[1]!.toUpperCase()}`); }
    });
    return { sides, dynamic };
  }
  // YAML: docker-compose `environment:`, Kubernetes `env: - name:`, GitHub Actions / CI `env:` maps
  if (/\.ya?ml$/i.test(base)) {
    const framework = /(^|\/)\.github\/workflows\//.test(path) ? "GitHub Actions env" : /(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(path) ? "docker-compose environment" : /^\s*kind:\s*\w+/m.test(text) && /^\s*apiVersion:/m.test(text) ? "Kubernetes env" : "YAML env";
    for (let i = 0; i < ls.length; i++) {
      const head = ls[i]!.match(/^(\s*)(?:-\s+)?(environment|env):\s*(#.*)?$/);
      if (!head) continue;
      const indent = head[1]!.length + (ls[i]!.includes("- ") ? 2 : 0);
      let childIndent = -1;
      for (let j = i + 1; j < ls.length; j++) {
        const l = ls[j]!; if (/^\s*(#.*)?$/.test(l)) continue;
        const ind = l.match(/^(\s*)/)![1]!.length;
        if (ind <= indent) break;
        if (childIndent < 0) childIndent = ind;
        if (ind !== childIndent) continue;
        const item = l.match(/^\s*-\s*(?:name:\s*)?["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?:[=:]|$)/) ?? l.match(/^\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*:/);
        if (item) def(item[1]!, j + 1, framework);
      }
    }
    return { sides, dynamic };
  }
  if (!CODE_EXT.test(base)) return { sides, dynamic };
  // code that sets a key for itself and its children: `os.environ.setdefault("K", ...)`, `os.environ["K"] = ...`, `process.env.K = ...`
  ls.forEach((l, i) => {
    if (COMMENT.test(l)) return;
    for (const m of l.matchAll(/\bos\.environ\.setdefault\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']|\bos\.environ\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]\s*=(?!=)|\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/g)) {
      const k = m.slice(1).find((x) => x !== undefined); if (k) def(k, i + 1, "set in code");
    }
  });
  for (const r of ENV_READERS) {
    if (!r.ext.test(base)) continue;
    ls.forEach((l, i) => {
      if (COMMENT.test(l)) return;
      for (const m of l.matchAll(r.re)) { const k = m.slice(1).find((x) => x !== undefined); if (/^\s*=(?!=)/.test(l.slice(m.index! + m[0].length))) continue; if (k) sides.push({ kind: "config", role: "consumer", identifier: k, file: path, line: i + 1, framework: r.framework }); }
      if (r.dyn) for (const m of l.matchAll(r.dyn)) { const t = m.slice(1).find((x) => x !== undefined); if (t && !/^["']/.test(t)) dynamic.push({ kind: "config", role: "consumer", framework: r.framework, text: m[0].slice(0, 120), file: path, line: i + 1 }); }
    });
  }
  return { sides, dynamic };
}

// ------------------------------------------------------------------ database tables

const SQL_IDENT = String.raw`[\`"\[]?([A-Za-z_][\w$]*(?:[\`"\]]?\.[\`"\[]?[A-Za-z_][\w$]*)?)[\`"\]]?`;
const CREATE = new RegExp(String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL\s+|LOCAL\s+)?TEMP(?:ORARY)?\s+|UNLOGGED\s+|VIRTUAL\s+)?(TABLE|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?${SQL_IDENT}`, "gi");
const USE = new RegExp(String.raw`\b(FROM|JOIN|INTO|UPDATE|(?:ALTER|DROP|TRUNCATE|LOCK)\s+TABLE(?:\s+IF\s+EXISTS)?)\s+(?:ONLY\s+|IGNORE\s+)?${SQL_IDENT}`, "gi");
const SQL_START = /^\s*\(?\s*(SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP|REPLACE|MERGE|TRUNCATE|UPSERT)\b/i;
const NOT_TABLES = new Set(["select", "lateral", "unnest", "values", "set", "where", "dual", "generate_series", "json_each", "json_table", "jsonb_each", "the", "a", "an", "this", "that", "if", "exists", "only", "fetch"]); // JPQL `JOIN FETCH o.pets`: an association path, not a table

/** ORM and migration declarations that name a table literally (the provider side). */
const TABLE_DECLS: { framework: string; ext: RegExp; re: RegExp }[] = [
  { framework: "Django Meta.db_table", ext: /\.py$/, re: /\bdb_table\s*=\s*["']([\w.]+)["']/g },
  { framework: "SQLAlchemy __tablename__", ext: /\.py$/, re: /\b__tablename__\s*=\s*["']([\w.]+)["']/g },
  { framework: "SQLAlchemy Table()", ext: /\.py$/, re: /\b(?:sa\.|sqlalchemy\.)?Table\(\s*["']([\w.]+)["']\s*,\s*\w*meta/gi },
  { framework: "Alembic create_table", ext: /\.py$/, re: /\bop\.create_table\(\s*["']([\w.]+)["']/g },
  { framework: "TypeORM @Entity", ext: /\.(ts|js)$/, re: /@Entity\(\s*(?:["']([\w.]+)["']|\{[^}]*?\bname:\s*["']([\w.]+)["'])/g },
  { framework: "Sequelize tableName", ext: /\.(ts|js)$/, re: /\btableName:\s*["']([\w.]+)["']/g },
  { framework: "Knex createTable", ext: /\.(ts|js|mjs|cjs)$/, re: /\.createTable(?:IfNotExists)?\(\s*["']([\w.]+)["']/g },
  { framework: "JPA @Table", ext: /\.(java|kt)$/, re: /@Table\(\s*(?:name\s*=\s*)?"([\w.]+)"/g },
  { framework: "ActiveRecord table_name", ext: /\.rb$/, re: /\bself\.table_name\s*=\s*["':]([\w.]+)["']?/g },
  { framework: "Rails create_table", ext: /\.rb$/, re: /\bcreate_table\s*\(?\s*[:"']([\w.]+)["']?/g },
  { framework: "Ecto schema", ext: /\.exs?$/, re: /\bschema\s+"([\w.]+)"\s+do/g },
  { framework: "Laravel Schema::create", ext: /\.php$/, re: /\bSchema::create\(\s*["']([\w.]+)["']/g },
  { framework: "Laravel $table", ext: /\.php$/, re: /\bprotected\s+\$table\s*=\s*["']([\w.]+)["']/g },
];
/** Query builders that name a table literally (the consumer side). */
const TABLE_USES: { framework: string; ext: RegExp; re: RegExp }[] = [
  { framework: "Knex query", ext: /\.(ts|js|mjs|cjs)$/, re: /\b(?:knex|db|trx)\(\s*["']([\w.]+)["']\s*\)|\.(?:from|into|table)\(\s*["']([\w.]+)["']\s*\)/g },
  { framework: "Laravel DB::table", ext: /\.php$/, re: /\bDB::table\(\s*["']([\w.]+)["']/g },
];

const STRING_LIT = /[rRbBuUfF]{0,2}("""[\s\S]*?"""|'''[\s\S]*?'''|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g;

/**
 * Prose ("Update check done", "Delete from file?") starts with the same words as SQL. A literal counts as SQL only when it
 * has a statement's shape, and, unless its first keyword is upper case, also a clause or placeholder only SQL has.
 */
function looksLikeSql(body: string): boolean {
  const shape = /^\s*\(?\s*(SELECT\b[\s\S]+?\bFROM\s+\S|INSERT\s+(?:OR\s+\w+\s+|IGNORE\s+)?INTO\s+\S|UPDATE\s+\S+\s+SET\b|DELETE\s+FROM\s+\S|WITH\s+\w+\s+AS\s*\(|(?:CREATE|ALTER|DROP|TRUNCATE)\b[\s\S]*?\bTABLE\b|REPLACE\s+INTO\s+\S|MERGE\s+INTO\s+\S|UPSERT\s+INTO\s+\S)/i;
  if (!shape.test(body)) return false;
  const first = body.trim().replace(/^\(\s*/, "").split(/\s+/)[0]!;
  if (first === first.toUpperCase()) return true;
  return /\b(WHERE|VALUES|SET|JOIN|GROUP\s+BY|ORDER\s+BY|LIMIT|RETURNING|ON\s+CONFLICT)\b|[?*]|%s|\$\d|:\w+|=\s*\S/i.test(body.replace(/^\s*\w+/, ""));
}

function tableName(raw: string): string { return raw.replace(/[`"[\]]/g, ""); }

export function tableSides(path: string, text: string): { sides: TextSide[]; dynamic: TextDynamic[] } {
  const sides: TextSide[] = []; const dynamic: TextDynamic[] = [];
  const base = path.split("/").pop()!;
  if (/\.sql$/i.test(base)) {
    for (const m of text.matchAll(CREATE)) sides.push({ kind: "db", role: "provider", identifier: tableName(m[2]!), file: path, line: lineAt(text, m.index!), framework: "SQL CREATE " + m[1]!.toUpperCase().replace(/\s+/g, " ") });
    return { sides, dynamic };
  }
  if (/\.prisma$/.test(base)) {
    for (const m of text.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
      const mapped = m[2]!.match(/@@map\(\s*"([\w.]+)"\s*\)/);
      sides.push({ kind: "db", role: "provider", identifier: mapped ? mapped[1]! : m[1]!, file: path, line: lineAt(text, m.index!), framework: "Prisma model" });
    }
    return { sides, dynamic };
  }
  if (!CODE_EXT.test(base) && !/\.exs?$/.test(base)) return { sides, dynamic };
  for (const d of TABLE_DECLS) if (d.ext.test(base)) for (const m of text.matchAll(d.re)) { const t = m.slice(1).find((x) => x !== undefined); if (t) sides.push({ kind: "db", role: "provider", identifier: t, file: path, line: lineAt(text, m.index!), framework: d.framework }); }
  for (const d of TABLE_USES) if (d.ext.test(base)) for (const m of text.matchAll(d.re)) { const t = m.slice(1).find((x) => x !== undefined); if (t) sides.push({ kind: "db", role: "consumer", identifier: t, file: path, line: lineAt(text, m.index!), framework: d.framework }); }
  // SQL statements inside string literals
  for (const m of text.matchAll(STRING_LIT)) {
    const lit = m[1]!; const body = lit.replace(/^("""|'''|["'`])|("""|'''|["'`])$/g, "");
    if (!SQL_START.test(body) || body.length < 10) continue;
    if (!/\b(FROM|INTO|UPDATE|TABLE|JOIN)\b/i.test(body)) continue;
    if (!looksLikeSql(body)) continue;
    const at = m.index! + (m[0].length - lit.length);
    // the line of the literal's start; lines inside a multi-line literal are counted from there
    const startLine = lineAt(text, at);
    const seen = new Set<string>();
    for (const c of body.matchAll(CREATE)) { const t = tableName(c[2]!); seen.add("c:" + t); sides.push({ kind: "db", role: "provider", identifier: t, file: path, line: startLine, framework: "SQL in code (CREATE)" }); }
    for (const u of body.matchAll(USE)) {
      const t = tableName(u[2]!);
      if (NOT_TABLES.has(t.toLowerCase()) || seen.has("c:" + t) || seen.has(t)) continue;
      // `${table}` / `{table}` / `%s` right before means the name is built at runtime
      const after = body.slice(u.index! + u[0].length, u.index! + u[0].length + 2);
      if (/^[{$%]/.test(after) || /[{$]$/.test(u[0])) continue;
      seen.add(t);
      sides.push({ kind: "db", role: "consumer", identifier: t, file: path, line: startLine, framework: "SQL in code" });
    }
    for (const u of body.matchAll(/\b(FROM|JOIN|INTO|UPDATE)\s+(\$\{[^}]*\}|\{[^}]*\}|%s|\?)/gi)) dynamic.push({ kind: "db", role: "consumer", framework: "SQL in code", text: body.slice(Math.max(0, u.index! - 20), u.index! + u[0].length).replace(/\s+/g, " ").slice(0, 120), file: path, line: startLine });
  }
  return { sides, dynamic };
}

// ------------------------------------------------------------------ Next.js file-based routes

/** `pages/api/users/[id].ts` → /api/users/{id}; `app/api/items/route.ts` → /api/items (route groups `(x)` dropped). */
export function nextRoute(path: string): { route: string; router: "pages" | "app" } | null {
  const p = path.replace(/^(?:.*\/)?src\//, (m) => m); // keep any prefix; the markers below anchor the match
  let m = p.match(/(?:^|\/)pages\/(api\/.*)\.(js|jsx|ts|tsx|mjs)$/);
  if (m) return { route: "/" + segs(m[1]!.replace(/\/index$|^index$/, "")), router: "pages" };
  m = p.match(/(?:^|\/)app\/(.*?)\/?route\.(js|ts|mjs)$/);
  if (m) return { route: "/" + segs(m[1]!), router: "app" };
  return null;
}
function segs(s: string): string {
  return s.split("/").filter((x) => x && !/^\(.*\)$/.test(x) && !x.startsWith("@")).map((x) => {
    const c = x.match(/^\[\[?\.\.\.(\w+)\]\]?$/); if (c) return `<path:${c[1]}>`;
    const d = x.match(/^\[(\w+)\]$/); if (d) return `{${d[1]}}`;
    return x;
  }).join("/");
}

// ------------------------------------------------------------------ curl in shell scripts

export function curlSides(path: string, text: string): { sides: TextSide[]; dynamic: TextDynamic[] } {
  const sides: TextSide[] = []; const dynamic: TextDynamic[] = [];
  if (!/\.(sh|bash|zsh)$/.test(path) && !/^#!.*\b(ba|z)?sh\b/.test(text)) return { sides, dynamic };
  linesOf(text).forEach((l, i) => {
    if (COMMENT.test(l) || !/\bcurl\b/.test(l)) return;
    const method = l.match(/\s(?:-X|--request)\s*["']?([A-Z]+)/)?.[1] ?? (/\s(-d|--data\S*|-F|--form)\s/.test(l) ? "POST" : null);
    for (const u of l.matchAll(/["']?((?:https?:\/\/)[^\s"'<>]+)["']?/g)) {
      const url = u[1]!;
      if (/\$/.test(url.replace(/^https?:\/\/[^/]*/, ""))) { dynamic.push({ kind: "http", role: "consumer", framework: "curl", text: url.slice(0, 120), file: path, line: i + 1 }); continue; }
      const pm = url.match(/^https?:\/\/[^/]+(\/[^?#]*)?/);
      sides.push({ kind: "http", role: "consumer", identifier: pm?.[1] ?? "/", file: path, line: i + 1, framework: "curl", method: method ?? "GET", url });
    }
  });
  return { sides, dynamic };
}

// ------------------------------------------------------------------ ROS launch remappings

/** Every `Node(...)` call in a Python launch file, with balanced parentheses: [offset, argument text]. */
export function launchNodeCalls(text: string): [number, string][] {
  const out: [number, string][] = [];
  for (const m of text.matchAll(/\bNode\(/g)) {
    let depth = 0; let i = m.index! + m[0].length - 1; let q: string | null = null;
    for (; i < text.length; i++) {
      const ch = text[i]!;
      if (q) { if (ch === "\\") i++; else if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'") { q = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) break;
    }
    out.push([m.index!, text.slice(m.index! + m[0].length, i)]);
  }
  return out;
}

export interface LaunchNode { pkg: string; exec: string; remaps: [string, string][]; file: string; line: number }

/** Nodes started by a launch file (ROS 1/2 XML, ROS 2 Python) with their literal remappings. */
export function launchNodes(path: string, text: string): LaunchNode[] {
  const out: LaunchNode[] = [];
  const base = path.split("/").pop()!;
  if (/\.launch$|\.launch\.xml$/.test(base) || (/\.xml$/.test(base) && /<launch\b/.test(text))) {
    for (const m of text.matchAll(/<node\b([^>]*?)(\/>|>([\s\S]*?)<\/node>)/g)) {
      const attr = (k: string) => m[1]!.match(new RegExp(`\\b${k}\\s*=\\s*"([^"]*)"`))?.[1];
      const remaps = [...(m[3] ?? "").matchAll(/<remap\b[^>]*\bfrom\s*=\s*"([^"$]+)"[^>]*\bto\s*=\s*"([^"$]+)"/g)].map((r) => [r[1]!, r[2]!] as [string, string]);
      const pkg = attr("pkg"); const exec = attr("type") ?? attr("exec");
      if (pkg && exec) out.push({ pkg, exec, remaps, file: path, line: lineAt(text, m.index!) });
    }
  }
  if (/launch\.py$/.test(base) && /\bNode\(/.test(text)) {
    for (const [at, body] of launchNodeCalls(text)) {
      const kw = (k: string) => body.match(new RegExp(`\\b${k}\\s*=\\s*["']([^"']+)["']`))?.[1];
      const remaps = [...(body.match(/remappings\s*=\s*\[([\s\S]*?)\]/)?.[1] ?? "").matchAll(/\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*\)/g)].map((r) => [r[1]!, r[2]!] as [string, string]);
      const pkg = kw("package"); const exec = kw("executable") ?? kw("node_executable");
      if (pkg && exec) out.push({ pkg, exec, remaps, file: path, line: lineAt(text, at) });
    }
  }
  return out;
}

/**
 * Source files of a ROS executable: the package folder is the one whose package.xml names `pkg`; inside it, CMake
 * `add_executable(exec a.cpp ...)` lists C++ sources, setup.py/setup.cfg `exec = module.path:main` names a Python module.
 */
export function executableSources(pkg: string, exec: string, texts: Map<string, string>): string[] {
  const dirs = [...texts.entries()].filter(([p, t]) => /(^|\/)package\.xml$/.test(p) && new RegExp(`<name>\\s*${pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*</name>`).test(t)).map(([p]) => p.split("/").slice(0, -1).join("/"));
  if (dirs.length !== 1) return [];
  const dir = dirs[0]!; const pre = dir ? dir + "/" : "";
  const out: string[] = [];
  const cm = texts.get(pre + "CMakeLists.txt");
  if (cm) for (const m of cm.matchAll(/add_executable\(\s*([\w.-]+)\s+([^)]*)\)/g)) if (m[1] === exec) for (const src of m[2]!.split(/\s+/)) if (src && !src.startsWith("$") && texts.has(pre + src)) out.push(pre + src);
  for (const setup of ["setup.py", "setup.cfg"]) {
    const t = texts.get(pre + setup); if (!t) continue;
    for (const m of t.matchAll(/["']?([\w.-]+)\s*=\s*([\w.]+):\w+/g)) if (m[1] === exec) { const f = pre + m[2]!.replace(/\./g, "/") + ".py"; if (texts.has(f)) out.push(f); }
  }
  return out;
}
