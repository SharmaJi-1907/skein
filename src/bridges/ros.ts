import { executableEntries, launchNodes, lineIndex, rosPackages } from "./text.js";

/**
 * How the parts of a ROS project reach each other without naming each other in code: a launch file starts a program by its
 * package and executable name, includes another launch file, hands over a settings file or a robot model; a robot model
 * includes another. Everything here is a name matched to a file of this
 * project, so the links are never more than `probable`; a name that fits several files is reported as such, never guessed.
 */
export interface RosLink { from: string; line: number; raw: string; how: "starts" | "uses"; reason: string; /** One: the target. Several: the name alone cannot tell which. */ to: { file: string; func: string | null; cls?: string }[] }

const FILE_REF = /(["'])([^"'\n]{1,300}?\.(?:launch|py|xml|ya?ml|xacro|urdf|rviz|world|sdf))\1/g;
const PACKAGE_REF = /(?:\$\((?:find|find-pkg-share|find-pkg-prefix)\s+|(?:package|model):\/\/)([\w.-]+)\)?\/?/;

export function rosLinks(texts: Map<string, string>): RosLink[] {
  const packages = rosPackages(texts); const out: RosLink[] = [];
  const byName = new Map<string, string[]>(); for (const p of texts.keys()) { const b = p.slice(p.lastIndexOf("/") + 1); const l = byName.get(b); if (l) l.push(p); else byName.set(b, [p]); }
  const homes = [...packages.values()].flat().sort((a, b) => b.length - a.length); const homeOf = (p: string) => homes.find((d) => p.startsWith(d));
  const components = new Map<string, { file: string; func: null; cls: string }[]>();
  for (const [p, t] of texts) if (/\.(cc|cpp|cxx)$/.test(p) && t.includes("RCLCPP_COMPONENTS_REGISTER_NODE")) for (const m of t.matchAll(/RCLCPP_COMPONENTS_REGISTER_NODE\(\s*([\w:]+)\s*\)/g)) { const l = components.get(m[1]!) ?? []; l.push({ file: p, func: null, cls: m[1]!.split("::").pop()! }); components.set(m[1]!, l); }

  for (const [path, original] of texts) {
    if (original.length > 2_000_000) continue;
    const python = /launch\.py$/.test(path); const xml = /\.launch$/.test(path) || (/\.xml$/.test(path) && /<launch\b/.test(original)); const model = /\.(xacro|urdf|sdf)$/.test(path);
    if (python || xml || model) {
      const text = python ? original.replace(/^[ \t]*#.*$/gm, (s) => " ".repeat(s.length)) : withoutComments(original); const lineAt = lineIndex(text);
      if (!model) {
        for (const n of launchNodes(path, text)) {
          const all = executableEntries(n.pkg, n.exec, texts, packages); const main = all.length > 1 ? all.filter((e) => /\bmain\s*\(/.test(texts.get(e.file)!)) : all; const to = main.length ? main : all;
          if (to.length) out.push({ from: path, line: n.line, raw: `${n.pkg}/${n.exec}`, how: "starts", to: to.length > 1 ? to.slice(0, 1) : to, reason: `the launch file starts the program '${n.exec}' of the package '${n.pkg}', which is built from this file` });
        }
        for (const m of text.matchAll(/\bplugin\s*=\s*["']([\w:]+)["']/g)) { const to = components.get(m[1]!); if (to) out.push({ from: path, line: lineAt(m.index), raw: m[1]!, how: "starts", to, reason: `the launch file loads the component '${m[1]}', registered in this file` }); }
      }
      const named = python ? [...new Set([...text.matchAll(/["']([\w.-]{1,120})["']/g)].map((m) => m[1]!))].flatMap((n) => packages.get(n) ?? []) : [];
      const own = homeOf(path); const folder = path.slice(0, path.lastIndexOf("/") + 1);
      for (const m of text.matchAll(FILE_REF)) {
        let ref = m[2]!.split(/\s/).pop()!; if (/\.py$/.test(ref) && !/launch\.py$/.test(ref)) continue;
        const inPackage = PACKAGE_REF.exec(m[2]!); let dirs: string[];
        if (inPackage) { dirs = packages.get(inPackage[1]!) ?? []; ref = m[2]!.slice(inPackage.index + inPackage[0].length).split(/\s/).pop()!; if (!dirs.length) continue; /* a package from outside the project */ }
        else dirs = [...new Set([...(own === undefined ? [folder] : [own]), ...named])];
        ref = ref.replace(/^.*[)}]/, "").replace(/^(file:\/\/)?(\.?\/)+/, ""); const name = ref.slice(ref.lastIndexOf("/") + 1); if (!name || /[$({]/.test(ref)) continue;
        const beside = !inPackage && texts.has(folder + ref) ? [folder + ref] : [];
        let hits = beside.length ? beside : (byName.get(name) ?? []).filter((p) => (p === ref || p.endsWith("/" + ref)) && dirs.some((d) => p.startsWith(d)));
        // several files of that name: the folder written just before it (`"config", "params.yaml"`) says which
        if (hits.length > 1) { const before = new Set([...text.slice(Math.max(0, m.index - 160), m.index).matchAll(/["']([\w.-]+)["']/g)].map((x) => x[1]!)); const closer = hits.filter((p) => before.has(p.split("/").slice(-2)[0]!)); if (closer.length) hits = closer; }
        hits = hits.filter((p) => p !== path); if (!hits.length) continue;
        out.push({ from: path, line: lineAt(m.index), raw: ref, how: "uses", to: hits.map((file) => ({ file, func: null })), reason: `${model ? "the robot model" : "the launch file"} names the file '${ref}'` });
      }
    }
  }
  return out;
}

/** XML text with its comments blanked, every offset unchanged. */
function withoutComments(text: string): string {
  let out = ""; let at = 0;
  for (;;) { const a = text.indexOf("<!--", at); if (a < 0) break; const e = text.indexOf("-->", a + 4); const end = e < 0 ? text.length : e + 3; out += text.slice(at, a) + text.slice(a, end).replace(/[^\n]/g, " "); at = end; }
  return out + text.slice(at);
}

export interface ParamValue { value: string; note: string }
/**
 * Names taken from a ROS parameter (`topic = self.get_parameter('scan_topic').value`): the variable, or the parameter call
 * itself, → the default the same file declares for it. Read line by line with bounded patterns. A variable that is also
 * set in another way, or a parameter with two different defaults, is left out.
 */
export function rosParameters(path: string, text: string): (written: string) => ParamValue | null {
  const values = new Map<string, Set<string>>(), lines = new Map<string, number>(), param = new Map<string, Set<string>>(), sets = new Map<string, number>();
  const put = (m: Map<string, Set<string>>, k: string, v: string) => { const s = m.get(k); if (s) s.add(v); else m.set(k, new Set([v])); };
  const bare = (v: string) => v.replace(/^(self\.|this->)/, "");
  if (/declare_parameter|get_param|\bparam</.test(text)) {
    const all = text.split("\n");
    for (let i = 0; i < all.length; i++) {
      const l = all[i]!; if (l.length > 1000 || /^\s*(#|\/\/)/.test(l)) continue;
      const set = /^\s*(?:(?:const\s+)?(?:auto|std::string|string)\s*&?\s+)?((?:self\.|this->)?[A-Za-z_]\w{0,80})\s*(?::\s*str\s*)?=(?!=)/.exec(l); if (set) { const k = bare(set[1]!); sets.set(k, (sets.get(k) ?? 0) + 1); }
      if (!l.includes("param")) continue;
      const near = [l, ...all.slice(i + 1, i + 3).filter((x) => x.length <= 1000)].join(" ");
      for (const m of l.matchAll(/(?:declare_parameter|get_param)(?:<[^<>]{0,80}>)?\s*\(/g)) {
        const d = /^\s*["']~?([\w./-]{1,120})["']\s*,\s*["']([^"'\s]{1,200})["']/.exec(near.slice(m.index + m[0].length)); if (d) { put(values, d[1]!, d[2]!); if (!lines.has(d[1]!)) lines.set(d[1]!, i + 1); }
      }
      const three = /\bparam(?:<[^<>]{0,80}>)?\s*\(\s*"~?([\w./-]{1,120})"\s*,\s*(\w{1,80})\s*,\s*(?:std::string\(\s*)?"([^"\s]{1,200})"/.exec(near.slice(0, 2000)); // roscpp nh.param("x", var, "default")
      if (three && l.includes("param") && near.indexOf(three[0]) < l.length) { put(values, three[1]!, three[3]!); lines.set(three[1]!, i + 1); put(param, three[2]!, three[1]!); }
      const got = /(?:get_parameter|declare_parameter|get_param)(?:<[^<>]{0,80}>)?\s*\(\s*["']~?([\w./-]{1,120})["']\s*(?:,\s*([\w>-]{1,80})\s*\))?/.exec(set ? near : l);
      if (got && set) put(param, bare(set[1]!), got[1]!); else if (got?.[2]) put(param, bare(got[2]), got[1]!); // C++ get_parameter("x", var)
    }
  }
  return (written) => {
    const name = bare(written.trim()); const direct = /(?:get_parameter|get_param|declare_parameter)(?:<[^<>]{0,80}>)?\s*\(\s*["']~?([\w./-]{1,120})["']/.exec(written.slice(0, 1000))?.[1];
    const keys = direct ? new Set([direct]) : param.get(name); if (!keys || keys.size !== 1 || (!direct && (sets.get(name) ?? 0) > 1)) return null;
    const key = [...keys][0]!; const v = values.get(key); if (!v || v.size !== 1) return null;
    return { value: [...v][0]!, note: `the name is the parameter '${key}', which is '${[...v][0]}' unless it is set when the program starts (${path}:${lines.get(key)})` };
  };
}
