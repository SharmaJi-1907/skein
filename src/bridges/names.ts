import { lineIndex, setupEntryPoints } from "./text.js";
import type { RosLink } from "./ros.js";

/**
 * Files that start or load a program of the project without importing it, in any kind of project: `package.json` scripts,
 * `pyproject.toml` / setup.py commands, Dockerfiles, compose files, web pages, Makefiles, Procfiles, CI files. Only a path
 * (or `module:function`) that is exactly a file of this project counts, so nothing is guessed from a name alone.
 */
const FILE_TOKEN = /(?<![\w./@-])((?:\.{1,2}\/)*[\w@-][\w./@-]{0,200}\.(?:[cm]?[jt]sx?|py|sh|rb|php|go|lua))(?![\w/])/g;
const RUNS = /\b(?:python[\d.]*|node|tsx|ts-node|bun(?: run)?|deno run|bash|sh|ruby|php|go run|lua)[ \t]+(?:-[\w-]+[ \t]+){0,4}((?:\.{1,2}\/)*[\w@-][\w./@-]{0,200}\.\w{1,4})(?![\w/])/g;
const MODULE_RUN = /\bpython[\d.]*[ \t"',]+-m[ \t"',]+([A-Za-z_][\w.]{0,200})|\b(?:uvicorn|gunicorn|hypercorn|daphne)\b[^\n]{0,200}?[ \t"',]([A-Za-z_][\w.]{0,200}):([A-Za-z_]\w{0,80})/g;

export function namedFiles(texts: Map<string, string>): RosLink[] {
  const out: RosLink[] = [];
  for (const [path, text] of texts) {
    if (text.length > 2_000_000) continue;
    const base = path.slice(path.lastIndexOf("/") + 1), dir = path.slice(0, path.lastIndexOf("/") + 1), low = base.toLowerCase();
    /** The file a path means, seen from the folders it may be written for. */
    const at = (p: string, from: string[]): string | null => { for (const d of from) { const f = join(d, p); if (f !== null && f !== path && texts.has(f)) return f; } return null; };
    const module = (m: string, from: string[]): string | null => { const p = m.replaceAll(".", "/"); for (const d of from) for (const s of ["", "src/"]) for (const e of [".py", "/__main__.py", "/__init__.py"]) if (texts.has(d + s + p + e)) return d + s + p + e; return null; };
    const seen = new Set<string>();
    const add = (line: number, raw: string, file: string | null, reason: string, how: RosLink["how"] = "starts", func: string | null = null) => { if (!file || file === path || seen.has(file + func)) return; seen.add(file + func); out.push({ from: path, line, raw, how, to: [{ file, func }], reason }); };
    const lineAt = lineIndex(text); const lineOf = (s: string) => lineAt(Math.max(0, text.indexOf(s)));

    if (base === "package.json") {
      let p: Record<string, unknown>; try { p = JSON.parse(text) as Record<string, unknown>; } catch { continue; } if (!p || typeof p !== "object") continue;
      const bin = typeof p.bin === "string" ? { [String(p.name ?? "command")]: p.bin } : p.bin && typeof p.bin === "object" ? p.bin as Record<string, unknown> : {};
      for (const [k, v] of Object.entries(bin)) if (typeof v === "string") add(lineOf(JSON.stringify(v)), v, at(v, [dir]), `the command '${k}' of package.json runs this file`);
      for (const k of ["main", "module"]) if (typeof p[k] === "string") add(lineOf(`"${k}"`), p[k] as string, at(p[k] as string, [dir]), `package.json names this file as its '${k}'`);
      if (p.scripts && typeof p.scripts === "object") for (const [k, v] of Object.entries(p.scripts)) if (typeof v === "string") for (const m of v.slice(0, 4000).matchAll(FILE_TOKEN)) add(lineOf(JSON.stringify(k)), m[1]!, at(m[1]!, [dir]), `the script '${k}' of package.json runs this file`);
    } else if (base === "pyproject.toml") {
      const part = /^\[(?:project\.(?:gui-)?scripts|tool\.poetry\.scripts)\][ \t]*$/gm;
      for (const h of text.matchAll(part)) { const a = h.index + h[0].length; const e = text.indexOf("\n[", a); const body = text.slice(a, e < 0 ? undefined : e); for (const m of body.matchAll(/^[ \t]*["']?([\w.-]{1,100})["']?[ \t]*=[ \t]*["']([\w.]{1,200}):([\w.]{1,100})["']/gm)) add(lineAt(a + m.index + (/^\s*/.exec(m[0])![0].length)), m[1]!, module(m[2]!, [dir]), `the command '${m[1]}' starts '${m[3]}' in this file`, "starts", m[3]!); }
    } else if (base === "setup.py" || base === "setup.cfg") {
      if (/console_scripts|gui_scripts/.test(text)) for (const [name, mod, func] of setupEntryPoints(text)) add(lineOf(name), name, module(mod, [dir]), `the command '${name}' starts '${func}' in this file`, "starts", func);
    } else if (/\.html?$/.test(low)) {
      for (const m of text.matchAll(/<(script|link)\b[^<>]{0,500}?\b(?:src|href)\s*=\s*["']([^"'<>{}\s]{1,300})["']/gi)) {
        const ref = m[2]!.replace(/[?#].*$/, ""); if (/^(?:[a-z]+:|\/\/)/i.test(ref)) continue;
        // "/x.js" is seen from the served folder: the page's own, or `public`/`static` beside it, or the top
        add(lineAt(m.index), ref, ref.startsWith("/") ? at(ref.slice(1), [dir, dir + "public/", dir + "static/", ""]) : at(ref, [dir]), "the web page loads this file", "uses");
      }
    } else {
      const docker = /^dockerfile/.test(low) || /\.dockerfile$/.test(low), compose = /^(docker-)?compose[\w.-]*\.ya?ml$/.test(low), ci = /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(path) || base === ".gitlab-ci.yml";
      const make = /^(gnu)?makefile$|\.mk$/.test(low) || low === "justfile" || low === "procfile", shell = /\.(sh|bash|zsh)$/.test(low);
      if (!docker && !compose && !ci && !make && !shell) continue;
      const word = docker ? "the container file" : compose ? "the compose file" : ci ? "the automatic checks" : shell ? "the shell script" : `the ${base}`; const from = [...new Set([dir, ...up(dir)])];
      let k = 0;
      for (const raw of text.split("\n")) {
        k++; if (raw.length > 4000 || /^\s*#/.test(raw)) continue;
        if (docker && !/^\s*(CMD|ENTRYPOINT|RUN|&&|"|\[)/i.test(raw) && !/^\s+/.test(raw)) continue;
        if (compose) { const b = /^\s*(?:build|context)\s*:\s*["']?(\.{0,2}[\w./-]{0,200})["']?\s*$/.exec(raw); if (b && b[1]) add(k, b[1], at(b[1].replace(/\/?$/, "/") + "Dockerfile", [dir]), "the compose file builds this container"); }
        for (const m of raw.matchAll(MODULE_RUN)) add(k, m[1] ?? `${m[2]}:${m[3]}`, module(m[1] ?? m[2]!, from), `${word} starts this module`, "starts", m[3] ?? null);
        const line = docker || compose ? raw.replace(/["',[\]]+/g, " ") : raw;
        for (const m of line.matchAll(RUNS)) add(k, m[1]!, at(m[1]!, from), `${word} runs this file`);
      }
    }
  }
  return out;
}

/** The folders above, nearest first: a command is often written for the top of the project. */
function up(dir: string): string[] { const p = dir.split("/").filter(Boolean); return p.map((_, i) => p.slice(0, p.length - 1 - i).join("/")).map((d) => (d ? d + "/" : "")); }
/** Joins and tidies a relative path; null when it leaves the project. */
function join(dir: string, p: string): string | null {
  const out: string[] = []; for (const s of (dir + p).split("/")) { if (!s || s === ".") continue; if (s === "..") { if (!out.length) return null; out.pop(); } else out.push(s); }
  return out.join("/");
}
