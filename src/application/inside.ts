import type { GraphEdge, GraphNode } from "../domain/kinds.js";

/**
 * The inside of one function in plain words: its steps in order, what each one does, and which later steps rely on it.
 * Every sentence is a template over the syntax (D29); the code of a step is always sent with it, so a sentence never has
 * to say more than it knows. What fits no template says so and shows the code. No AI (D4).
 *
 * The text comes from projects that may be hostile (D28): sentences are made from `flat`, a copy in which everything
 * inside brackets and quotes is blanked, with patterns that cannot backtrack over it.
 */

/** A piece of a sentence: plain words, or a bit of code (`ref`: a place in the project it leads to). */
export type Bit = string | { code: string; ref?: string };
export interface InsideCall { ref: string | null; name: string; note: string | null; sure: boolean }
export interface InsideArm { title: Bit[] | null; steps: InsideStep[] }
export interface InsideStep {
  n: number; kind: "set" | "run" | "ask" | "loop" | "try" | "end" | "line"; say: Bit[]; code: string; line: number; endLine: number;
  /** The author's own comment on this step. */ comment: string | null;
  /** Functions of this project it runs. */ calls: InsideCall[]; /** Libraries it uses. */ libraries: InsideCall[]; /** Calls that could not be followed. */ unclear: string[];
  /** Values it needs, and the steps that set them (0: given to the function). */ needs: { name: string; from: number[] }[];
  /** Values it sets, and the later steps that use them. */ sets: { name: string; usedBy: number[] }[];
  /** A value kept on the object or outside the function, and the other functions in this file that mention it. */ kept: { name: string; usedBy: InsideCall[] } | null;
  changed: boolean; arms: InsideArm[];
}
export interface Inside { inputs: { name: string; type: string | null; usedBy: number[] }[]; steps: InsideStep[]; total: number }

interface Level3 { focus: GraphNode; nodes: GraphNode[]; edges: GraphEdge[]; steps: Record<string, { calls: { rawTarget: string | null; targetId: string | null; confidence: string }[] }>; }
export interface InsideContext {
  /** The file, exactly as indexed; null when it cannot be shown. */ lines: string[] | null;
  changedLines: ReadonlySet<number>;
  node(id: string): GraphNode | null;
  own(n: GraphNode, sure: boolean): InsideCall;
  /** Other functions beside this one in which the word appears: of the same class, or of the same file. */ mentions(word: string, inClass: boolean): InsideCall[];
  /** The libraries used on these lines. */ libraries(from: number, to: number): InsideCall[];
}

const MAX_CODE = 1200;
const BLANK = "\u0001";
const code = (c: string, ref?: string | null): Bit => (ref ? { code: c, ref } : { code: c });

/** The same text with everything inside quotes and brackets blanked. Same length, so places in it are places in the text. */
export function flat(text: string): string {
  let out = "", quote = "", depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) { if (c === "\\") { out += BLANK + (i + 1 < text.length ? BLANK : ""); i++; continue; } if (c === quote) { quote = ""; out += depth ? BLANK : c; } else out += BLANK; continue; }
    if (c === '"' || c === "`" || (c === "'" && !(/\w/.test(text[i - 1] ?? "") && /\w/.test(text[i + 1] ?? "")))) {
      // a Rust lifetime ('a) or a digit separator (1'000) opens nothing: the closing quote must be on the same line
      if (c === "'") { const end = text.indexOf("'", i + 1), nl = text.indexOf("\n", i); if (end < 0 || (nl >= 0 && end > nl)) { out += depth ? BLANK : c; continue; } }
      quote = c; out += depth ? BLANK : c; continue;
    }
    if (c === "(" || c === "[" || c === "{") { out += depth ? BLANK : c; depth++; continue; }
    if ((c === ")" || c === "]" || c === "}") && depth) { depth--; out += depth ? BLANK : c; continue; }
    out += depth ? BLANK : c;
  }
  return out;
}
/** Takes off the brackets that are around all of it, and a semicolon. */
function bare(t: string): string {
  let s = t.trim().replace(/[;,]$/, "").trim();
  for (let i = 0; i < 4 && s.startsWith("(") && s.endsWith(")") && flat(s).indexOf(")") === s.length - 1; i++) s = s.slice(1, -1).trim();
  return s;
}
const oneLine = (t: string, max = 90) => { const s = t.replace(/\s+/g, " ").trim(); return s.length > max ? s.slice(0, max - 1) + "…" : s; };
const NOTHING = /^(None|null|nil|undefined|nullptr|NULL|nullopt|std::nullopt)$/;
const NAMES_A_FACT = /(^|[._>])(is|has|can|should|ok|ready|enabled|disabled|done|success|valid|found|exists|empty)([A-Z_]\w*)?(\(\))?$/;
/** In these a condition is always true or false, never an empty list or a zero. */
const STRICT = new Set(["java", "kotlin", "scala", "c_sharp", "go", "rust", "zig"]);

/** What a bare value means as a condition differs by language: an empty list counts as "no" in Python, not in JavaScript. */
function truth(language: string): [string, string] {
  if (STRICT.has(language)) return [" is true", " is not true"]; if (language === "javascript" || language === "typescript") return [" has a value", " has no value, or is zero or false"];
  if (language === "ruby" || language === "lua") return [" has a value", " has no value, or is false"]; if (language === "c" || language === "cpp") return [" has a value", " is missing, zero or false"];
  return [" is not empty, zero or false", " is empty, zero or false"];
}
/** `[ "$x" = 9 ]`, `[[ -f $file ]]`, or a command that has to work. */
function shellWords(t: string): Bit[] {
  const code = (c: string): Bit => ({ code: c.replace(/^"([^"]*)"$/, "$1") }); let s = t.trim().replace(/;\s*$/, ""), no = false; if (s.startsWith("! ")) { no = true; s = s.slice(2).trim(); } const m = s.startsWith("[[") && s.endsWith("]]") ? s.slice(2, -2) : s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s.startsWith("test ") ? s.slice(5) : null;
  if (m === null) return [code(oneLine(s)), no ? " does not work" : " works"]; if (/\]\s*(&&|\|\|)/.test(m)) return [code(oneLine(s, 160)), no ? " is not true" : " is true"]; let u = m.trim(); if (u.startsWith("! ")) { no = !no; u = u.slice(2).trim(); }
  const one = /^-([a-zA-Z])\s+(\S.*)$/.exec(u); if (one && !/\s-[ao]\s|&&|\|\|/.test(u)) { const w: Record<string, [string, string]> = { z: ["is empty", "is not empty"], n: ["is not empty", "is empty"], f: ["exists as a file", "does not exist as a file"], d: ["exists as a folder", "does not exist as a folder"], e: ["exists", "does not exist"], x: ["can be run", "cannot be run"], r: ["can be read", "cannot be read"], w: ["can be written", "cannot be written"], s: ["exists and is not empty", "does not exist or is empty"] }; const x = w[one[1]!]; if (x) return [code(oneLine(one[2]!)), " " + x[no ? 1 : 0]]; }
  const two = /\s(==?|!=|-eq|-ne|-lt|-gt|-le|-ge)\s/.exec(u); if (two && !/\s-[ao]\s|&&|\|\|/.test(u)) { const w: Record<string, [string, string]> = { "=": ["is", "is not"], "==": ["is", "is not"], "-eq": ["is", "is not"], "!=": ["is not", "is"], "-ne": ["is not", "is"], "-lt": ["is less than", "is at least"], "-gt": ["is more than", "is at most"], "-le": ["is at most", "is more than"], "-ge": ["is at least", "is less than"] }; return [code(oneLine(u.slice(0, two.index))), ` ${w[two[1]!]![no ? 1 : 0]} `, code(oneLine(u.slice(two.index + two[0].length)))]; }
  return [code(oneLine(s, 160)), no ? " is not true" : " is true"];
}

/** A condition in words. Operands stay code. */
export function inWords(text: string, language: string, not = false, depth = 0): Bit[] {
  if (language === "shell") return not ? shellWords("! " + text) : shellWords(text);
  const s = bare(text), f = flat(s);
  if (!s) return ["this is true"]; if (depth > 6) return [code(oneLine(s)), not ? " is not true" : " is true"];
  if (!not) for (const [word, re] of [["or", /\s(?:or)\s|\|\|/g], ["and", /\s(?:and)\s|&&/g]] as const) {
    const cuts = [...f.matchAll(re)]; if (!cuts.length) continue; if (cuts.length > 3) return [code(oneLine(s, 160)), " is true"];
    const out: Bit[] = []; let at = 0; cuts.forEach((m, i) => { out.push(...inWords(s.slice(at, m.index), language, false, depth + 1), i === cuts.length - 1 ? ` ${word} ` : word === "or" ? " or " : ", "); at = m.index + m[0].length; });
    return [...out, ...inWords(s.slice(at), language, false, depth + 1)];
  }
  const neg = /^(?:not\s+|!(?!=)\s*)/.exec(s); if (neg && !/[=<>]=|[<>]|\sin\s|\sis\s/.test(f.slice(neg[0].length))) return inWords(s.slice(neg[0].length), language, !not, depth + 1);
  if (/^(true|True|1|;;)$/.test(s)) return ["always"];
  const kind = /^isinstance\(/.test(s) && f.indexOf(")") === s.length - 1 ? s.slice(11, -1) : null; if (kind) { const fk = flat(kind), c = fk.indexOf(","); if (c > 0) return [code(oneLine(kind.slice(0, c))), not ? " is not a " : " is a ", code(oneLine(bare(kind.slice(c + 1))))]; }
  const ros = /^(?:(rclpy\.ok|ros::ok|rclcpp::ok)|rospy\.is_shutdown)\(/.exec(f); if (ros) return [!!ros[1] !== not ? "the robot system is running" : "the robot system has stopped"];
  const op = /\s(is not|not in|is|in|instanceof|eq|ne|lt|gt|le|ge)\s|(===|!==|==|!=|<=|>=|<|>)/.exec(f.replace(/->|=>|<<|>>/g, "\u0002\u0002"));
  if (op && op.index > 0) {
    const a = bare(s.slice(0, op.index)), b = bare(s.slice(op.index + op[0].length)); const o = (op[1] ?? op[2])!; const rest = flat(b);
    if (a && b && !/[<>]=?|[!=]=|\s(is|in)\s/.test(rest.replace(/->|=>|<<|>>/g, ""))) {
      const no = /^(!==|!=|is not|not in|ne)$/.test(o) !== not;
      if (/^(===?|!==?|is|is not|eq|ne)$/.test(o)) return NOTHING.test(b) ? [code(oneLine(a)), no ? " has a value" : " is missing"] : /^(true|True)$/.test(b) ? [code(oneLine(a)), no ? " is not true" : " is true"] : /^(false|False)$/.test(b) ? [code(oneLine(a)), no ? " is true" : " is not true"] : [code(oneLine(a)), no ? " is not " : " is ", code(oneLine(b))];
      if (/^(in|not in)$/.test(o)) return [code(oneLine(a)), no ? " is not in " : " is in ", code(oneLine(b))];
      if (o === "instanceof") return [code(oneLine(a)), no ? " is not a " : " is a ", code(oneLine(b))];
      const words: Record<string, [string, string]> = { "<": ["is less than", "is at least"], lt: ["is less than", "is at least"], ">": ["is more than", "is at most"], gt: ["is more than", "is at most"], "<=": ["is at most", "is more than"], le: ["is at most", "is more than"], ">=": ["is at least", "is less than"], ge: ["is at least", "is less than"] };
      return [code(oneLine(a)), ` ${words[o]![not ? 1 : 0]} `, code(oneLine(b))];
    }
  }
  if (op) return [code(oneLine(s, 160)), not ? " is not true" : " is true"];
  if (NAMES_A_FACT.test(f.replace(/\([^)]*\)$/, "()"))) return [code(oneLine(s)), not ? " is not true" : " is true"];
  return [code(oneLine(s)), truth(language)[not ? 1 : 0]];
}

/** The outermost call when the whole text is one call: `a.b(x)` gives name "b", on "a". */
function wholeCall(text: string): { name: string; on: string | null; args: string } | null {
  let s = text.replace(/[;?!]+$/, "").trim(); s = s.replace(/^(?:await|co_await|go|defer|try|new)\s+/, ""); if (s.length > MAX_CODE) return null;
  const f = flat(s); if (!f.endsWith(")")) return null; const open = f.lastIndexOf("("); const head = s.slice(0, open).trim(), fh = f.slice(0, open).trim();
  if (!head || /[\s=+*/%&|^,;]/.test(fh.replace(/<[^<>]*>$/, ""))) return null;
  const m = /([\w$]+)(?:<[^<>]*>)?!?$/.exec(fh); if (!m) return null; const on = head.slice(0, m.index).replace(/(\.|::|->|\?\.|#)$/, "");
  return { name: m[1]!, on: on || null, args: s.slice(open + 1, -1).trim() };
}
const LITERAL = /^(-?\d[\w.]*|"[^"]*"|'[^']*'|`[^`]*`|[rbf]"[^"]*"|[rbf]'[^']*'|true|false|True|False|None|null|nil|undefined|nullptr|NULL)$/;
const EMPTY_LIST = /^(\[\]|\{\}|\(\)|list\(\)|dict\(\)|set\(\)|new (Array|Map|Set|ArrayList|HashMap|HashSet|List|Dictionary)(<[^()]*>)?\(\)|vec!\[\]|Vec::new\(\)|HashMap::new\(\)|array\(\))$/;
const SHOWS = /^(e?print(ln|f)?|Print(ln|f)?|puts|echo|print_r|var_dump|writeln|WriteLine|cout)$/;
const LOGS = /^(log|debug|info|warn|warning|error|exception|critical|fatal|trace|loginfo|logwarn|logerr|logdebug|RCLCPP_\w+|ROS_(INFO|WARN|ERROR|DEBUG|FATAL)\w*)$/;

/** The arguments of a call, as written. */
function argsOf(args: string): string[] { const f = flat(args), out: string[] = []; let at = 0; for (let i = 0; i <= f.length; i++) if (i === f.length || f[i] === ",") { const a = args.slice(at, i).trim(); if (a) out.push(a); at = i + 1; } return out.slice(0, 12); }
const quoted = (a: string | undefined) => (a && /^[rbfu]?(["'`]).*\1$/s.test(a) ? a.replace(/^[rbfu]?["'`]/, "").slice(0, -1) : null);
/** `callback=self.on_scan`, `std::bind(&Node::on_scan, this, _1)`, `lambda m: …`: the name of what runs, when it has one. */
const handler = (a: string | undefined): string | null => { if (!a) return null; const s = a.replace(/^callback\s*=\s*/, ""); const b = /^(?:std::|boost::)?bind\(\s*&?([\w:]+)/.exec(s); const n = b ? b[1]!.split("::").pop()! : s.replace(/^&/, ""); return /^[\w.:$]+$/.test(n) ? n.replace(/^(self|this)\./, "") : null; };
const every = (n: string): string => { const m = /(milliseconds|seconds|microseconds|minutes)[^(]*\(([\d.]+)\)$/.exec(n) ?? /^()([\d.]+)(ms|s)$/.exec(n); return m ? `, every ${m[2]} ${m[1] || (m[3] === "ms" ? "milliseconds" : "seconds")}` : `, every ${oneLine(n, 40)}`; };
const ROBOT = /^(rclpy|rospy|rclcpp|ros)$/;
/** Calls whose meaning is the same in every project: robots first, then waiting. `keep`: what the result is kept as. */
function known(c: { name: string; on: string | null; args: string }, keep: Bit[] | null): Bit[] | null {
  const a = argsOf(c.args), topic = a.map(quoted).find((x) => x) ?? null, on = topic ? [" on the topic ", code(oneLine(topic))] : [], as = keep ? [", kept as ", ...keep] : []; const ros = !!c.on && ROBOT.test(c.on.replace(/::$/, ""));
  const cb = a.filter((x) => !quoted(x)).slice(/^(create_subscription|Subscriber)$/.test(c.name) ? 1 : 0).map(handler).find((x) => x && !/^\d|^(qos|10|1)/.test(x) && !/::msg|QoS|^None$|\bqos/.test(x)) ?? null;
  if (/^(create_publisher|advertise)$/.test(c.name) || (c.name === "Publisher" && ros)) return ["Gets ready to send messages", ...on, ...as];
  if (c.name === "create_subscription" || (/^(Subscriber|subscribe)$/.test(c.name) && (ros || (c.on ?? "").match(/^(n|nh|nh_|node|_nh)$/)))) return ["Listens for messages", ...on, ...(cb ? [", and runs ", code(cb), " for each one"] : []), ...as];
  if (/^(create_timer|create_wall_timer)$/.test(c.name) || (c.name === "Timer" && c.on === "rospy")) { const n = a[0] ?? ""; const f = a.slice(1).map(handler).find((x) => x); return [f ? "Runs " : "Runs something", ...(f ? [code(f)] : []), " again and again", ...(/^[\d.]+$/.test(n) ? [`, every ${n} seconds`] : n ? [every(n)] : []), ...as]; }
  if (c.name === "create_service" || (c.name === "Service" && c.on === "rospy")) return ["Answers requests", ...(topic ? [" sent to ", code(topic)] : []), ...(cb ? [", using ", code(cb)] : []), ...as]; if (c.name === "create_client" || (c.name === "ServiceProxy" && ros)) return ["Gets ready to send requests", ...(topic ? [" to ", code(topic)] : []), ...as];
  if (c.name === "publish" && c.on && a.length === 1) return ["Sends ", code(oneLine(a[0]!, 60)), " out through ", code(oneLine(c.on, 40))];
  if (/^spin/.test(c.name) && ros) return [c.name === "spin" ? "Keeps the program running and waits for messages" : "Deals with the messages that have come in"]; if (/^init(_node)?$/.test(c.name) && ros) return ["Connects this program to the robot system", ...(c.name === "init_node" && topic ? [" under the name ", code(topic)] : [])]; if (c.name === "shutdown" && ros) return ["Disconnects this program from the robot system"];
  if (/^(sleep|sleep_for|delay|usleep|msleep|Sleep)$/.test(c.name) && !keep) return a[0] && a[0].length < 40 ? ["Waits (", code(oneLine(a[0])), /^(sleep)$/.test(c.name) && c.on === "time" && /^[\d.]+$/.test(a[0]) ? " seconds)" : ")"] : ["Waits"];
  if (c.name === "__init__" && /^super\(/.test(c.on ?? "")) return ["Sets up what this is built on first", ...(topic ? [", with the name ", code(topic)] : [])]; if (c.name === "super" && !c.on) return ["Sets up what this is built on first"];
  if (/^(exit|_exit|quit|Exit)$/.test(c.name) && (!c.on || /^(sys|os|process|std|System|Environment|std::process)$/.test(c.on))) return ["Stops the whole program"];
  if (/^(each|forEach|foreach|each_with_index)$/.test(c.name) && c.on) return ["Does something for each one in ", code(oneLine(c.on, 60))];
  return null;
}

interface Row { id: string; node: GraphNode; kind: string; form: string; a: [number, number]; z: [number, number]; kids: Row[]; parent: Row | null }
const before = (p: [number, number], q: [number, number]) => p[0] < q[0] || (p[0] === q[0] && p[1] <= q[1]);

export function insideOf(v: Level3, ctx: InsideContext): Inside {
  const language = v.focus.language; const byId = new Map(v.nodes.map((n) => [n.id, n]));
  const rows: Row[] = v.nodes.filter((n) => ["statement", "branch", "loop", "exit"].includes(n.kind) && n.anchor).map((n) => ({ id: n.id, node: n, kind: n.kind, form: String(n.meta?.form ?? ""), a: [n.anchor!.startLine, Number(n.meta?.col ?? 0)] as [number, number], z: [n.anchor!.endLine, Number(n.meta?.endCol ?? 1e6)] as [number, number], kids: [], parent: null as Row | null }))
    .sort((x, y) => x.a[0] - y.a[0] || x.a[1] - y.a[1] || y.z[0] - x.z[0] || y.z[1] - x.z[1]);
  const text = (from: [number, number], to: [number, number]): string => {
    if (!ctx.lines) return ""; const L = ctx.lines; if (from[0] === to[0]) return (L[from[0] - 1] ?? "").slice(from[1], to[1]);
    const out = [(L[from[0] - 1] ?? "").slice(from[1])]; for (let i = from[0]; i < to[0] - 1 && out.length < 80; i++) out.push(L[i] ?? ""); out.push((L[to[0] - 1] ?? "").slice(0, to[1])); return out.join("\n");
  };
  // what holds what, by where it stands in the file
  const top: Row[] = []; const open: Row[] = [];
  for (const r of rows) { while (open.length && !before(r.z, open[open.length - 1]!.z)) open.pop(); r.parent = open[open.length - 1] ?? null; (r.parent?.kids ?? top).push(r); if (r.kind !== "exit") open.push(r); }
  const flows = v.edges.filter((e) => e.kind === "flows_to" && e.targetId); const into = new Map<string, { from: string; label: string }[]>(); const next = new Map<string, string[]>();
  for (const e of flows) { const l = { from: e.sourceId, label: String(e.meta?.label ?? "next") }; (into.get(e.targetId!) ?? into.set(e.targetId!, []).get(e.targetId!)!).push(l); (next.get(e.sourceId) ?? next.set(e.sourceId, []).get(e.sourceId)!).push(e.targetId!); }
  const reads = new Map<string, Set<string>>(), writes = new Map<string, Set<string>>();
  for (const e of v.edges) if (e.targetId && (e.kind === "reads_local" || e.kind === "writes_local")) { const m = e.kind === "reads_local" ? reads : writes; (m.get(e.sourceId) ?? m.set(e.sourceId, new Set()).get(e.sourceId)!).add(e.targetId); }

  // "t.x = 1", "out.push(v)": the value is changed, not replaced. "Twist t;" makes it.
  const locals = v.nodes.filter((n) => n.kind === "local" || n.kind === "parameter"); const localAt = (name: string, line: number) => { const c = locals.filter((n) => n.name === name); return c.filter((n) => (n.anchor?.startLine ?? 0) <= line).pop() ?? c[0]; };
  const changes = new Map<string, Set<string>>(); const put = (m: Map<string, Set<string>>, id: string, x: string) => (m.get(id) ?? m.set(id, new Set()).get(id)!).add(x);
  for (const r of rows) {
    if (r.kind !== "statement") continue; const t = (text(r.a, r.kids.length ? r.kids[0]!.a : r.z) || String(r.node.meta?.text ?? "")).slice(0, MAX_CODE), f = flat(t); const m = /^\s*(?:await\s+)?([A-Za-z_$][\w$]*)\s*(?:\.|->|\?\.|\[)/.exec(f); const x = m && !/^(self|this|cls)$/.test(m[1]!) ? localAt(m[1]!, r.a[0]) : undefined;
    if (x && (/(^|[^=!<>])=(?![=>~])/.test(f.slice(m![0].length).replace(/[=!<>]=|=>/g, "\u0002\u0002")) || /\)\s*;?\s*$/.test(f) || /<<|\+\+|--/.test(f))) put(changes, r.id, x.id);
    for (const n of locals) if (n.kind === "local" && n.anchor!.startLine === r.a[0] && Number(n.meta?.col ?? 0) >= r.a[1] && (r.z[0] > r.a[0] || Number(n.meta?.col ?? 0) < r.z[1]) && !writes.get(r.id)?.has(n.id) && ![...writes.values()].some((w) => w.has(n.id) && w === writes.get(r.id))) put(changes, r.id, n.id);
  }
  // values kept on the object are followed by name inside this function, like its own values
  const nameOf = (id: string) => (id.startsWith("kept:") ? id.slice(5) : byId.get(id)?.name ?? "");
  const heads = new Map(rows.map((r) => [r.id, head(r)])); const keptNames = new Set<string>(); for (const r of rows) { const k = r.kind === "statement" ? keptName(r, heads.get(r.id)!) : null; if (k && keptNames.size < 40) { keptNames.add(k); put(writes, r.id, `kept:${k}`); } }
  for (const k of keptNames) { const w = new RegExp(`(^|[^\\w$.>@])${k.replace(/[$.]/g, "\\$&")}(?![\\w$])(?!\\s*=(?![=>~]))`); for (const r of rows) if (w.test(heads.get(r.id)!)) put(reads, r.id, `kept:${k}`); }
  // which steps a value reaches: along the flow until something else is put in it
  const reach = (start: string, name: string): string[] => {
    const seen = new Set<string>(), hit: string[] = [], todo = [...(next.get(start) ?? [])];
    while (todo.length) { const x = todo.pop()!; if (seen.has(x)) continue; seen.add(x); if (reads.get(x)?.has(name)) hit.push(x); if (writes.get(x)?.has(name)) continue; todo.push(...(next.get(x) ?? [])); }
    return hit;
  };

  /** Row to step. An "otherwise, if" has no step of its own: what it needs belongs to the first check. */
  const made = new Map<string, InsideStep>(); let count = 0;
  const steps = (list: Row[]): InsideStep[] => list.filter((r) => !isDoc(r)).map(step);
  const isDoc = (r: Row) => r.kind === "statement" && !r.kids.length && /^[rbuRBU]?("""|'''|"|')/.test(String(r.node.meta?.text ?? "")) && LITERAL.test(flat(String(r.node.meta?.text ?? "").trim()).replace(/"""|'''/g, '"').replace(/""+/g, '"'));
  const names = (ids: Set<string> | undefined) => [...(ids ?? [])].map((id) => byId.get(id)?.name).filter((x): x is string => !!x);

  function comment(r: Row): string | null {
    if (!ctx.lines) return null; const hash = /^(python|ruby|shell|php)$/.test(language), dash = language === "lua"; const mark = hash ? /^\s*#+(?!!)\s?(.*)$/ : dash ? /^\s*--+\s?(.*)$/ : /^\s*(?:\/\/+[!/]?|\/\*+|\*(?!\/))\s?(.*?)(?:\*+\/)?\s*$/;
    const clean = (t: string) => { const s = t.trim(); return /[A-Za-z\u00a0-\uffff]{3}/.test(s) && !/^(TODO|FIXME|noqa|type:|pylint|eslint|ts-|@|region|endregion|pragma|NOLINT)/.test(s) && !/[;{}]$|^\w+\(.*\)$|^\w+ = /.test(s) ? oneLine(s, 220) : null; };
    const last = r.kids.length ? r.a[0] : r.z[0], after = r.kids.length ? "" : (ctx.lines[last - 1] ?? "").slice(r.z[1]); const tail = (hash ? /^[\s;,)\]}]*#+\s?(.*)$/ : dash ? /^[\s;,)\]}]*--+\s?(.*)$/ : /^[\s;,)\]}]*\/\/+\s?(.*)$/).exec(after.slice(0, 400)); if (tail) { const t = clean(tail[1]!); if (t) return t; }
    if ((ctx.lines[r.a[0] - 1] ?? "").slice(0, r.a[1]).trim()) return null; // not the first thing on its line
    const out: string[] = []; for (let i = r.a[0] - 2; i >= Math.max(0, v.focus.anchor!.startLine) && out.length < 6; i--) { const m = mark.exec((ctx.lines[i] ?? "").slice(0, 400)); if (!m) break; if (m[1]!.trim()) out.unshift(m[1]!.trim()); }
    return out.length ? clean(out.join(" ")) : null;
  }

  /** The last line that is a row's own, not that of a step inside it. */
  const ownEnd = (r: Row) => (r.kids.length ? Math.max(r.a[0], r.kids[0]!.a[0] - 1) : r.z[0]);
  /** The functions and libraries a row uses, added to its step. Returns this project's functions by the name used in the code. */
  function uses(r: Row, s: InsideStep): Map<string, InsideCall> {
    const targets = new Map<string, InsideCall>(); for (const l of ctx.libraries(r.a[0], ownEnd(r))) if (!s.libraries.some((x) => x.ref === l.ref)) s.libraries.push(l);
    for (const c of v.steps[r.id]?.calls ?? []) {
      const t = c.targetId ? ctx.node(c.targetId) : null; const last = (c.rawTarget ?? "").replace(/\(.*$/s, "").split(/\.|::|->/).pop() ?? "";
      if (!t) { const raw = oneLine(c.rawTarget ?? "", 60); if (raw && !s.unclear.includes(raw)) s.unclear.push(raw); continue; }
      if (t.isWall) continue; // libraries are found by line
      const own = ctx.own(t, c.confidence === "certain"); if (!s.calls.some((x) => x.ref === own.ref)) s.calls.push(own); targets.set(last, own); targets.set(t.name, own);
    }
    return targets;
  }
  /** Did a line of this row change? What is inside it answers for itself. */
  const isNew = (r: Row): boolean => { for (let l = r.a[0], end = ownEnd(r); l <= end; l++) if (ctx.changedLines.has(l)) return true; return false; };
  function head(r: Row): string {
    const t = ((r.kids.length ? text(r.a, r.kids[0]!.a) : text(r.a, r.z)) || String(r.node.meta?.text ?? r.node.name)).slice(0, MAX_CODE);
    // "switch (x) { case 1:" is the switch and its first case: only the first belongs to the row
    if (r.kind === "branch" && language !== "python" && /switch|match|when|select/.test(r.form)) { const at = flat(t).indexOf("{"); if (at > 0) return t.slice(0, at + 1); }
    return t;
  }

  /** `self.x = …`, `this->x = …`, `@x = …`, `last_ = …`: the name of what is kept after the function has ended. */
  function keptName(r: Row, raw: string): string | null {
    const m = /^\s*(self\.|this\.|this->|\$this->|@{1,2})?([A-Za-z_$][\w$]*)[^=;()]{0,80}?(?:=(?![=>~])|\+\+|--)/.exec(flat(raw)); if (!m) return null;
    if (!m[1] && (localAt(m[2]!, r.a[0]) || v.focus.kind === "module_code" || /^(python|javascript|typescript|ruby|php|rust|lua|shell)$/.test(language) || !/^\s*[A-Za-z_$][\w$]*\s*([-+*/|&^.[]|=|->)/.test(raw))) return null;
    return (m[1] ?? "") + m[2];
  }
  const kept = (r: Row): InsideStep["kept"] => { const name = r.kind === "statement" ? keptName(r, heads.get(r.id)!) : null; return name ? { name, usedBy: ctx.mentions(name, /\W/.test(name) || v.focus.kind === "method") } : null; };

  function step(r: Row): InsideStep {
    const raw = heads.get(r.id)!; const s: InsideStep = { n: ++count, kind: "line", say: [], code: tidy(raw, r), line: r.a[0], endLine: r.z[0], comment: comment(r), calls: [], libraries: [], unclear: [], needs: [], sets: [], kept: kept(r), changed: isNew(r), arms: [] };
    made.set(r.id, s); const own = uses(r, s); [s.kind, s.say] = sentence(r, raw, own); if (givesBack(r, raw, s)) { s.kind = "end"; const c = wholeCall(bare(raw)); s.say = c && own.has(c.name) ? ["Gives back what ", code(own.get(c.name)!.name, own.get(c.name)!.ref), " returns"] : raw.length <= 60 && !raw.includes("\n") ? ["Gives back ", code(oneLine(raw.replace(/^=>\s*/, "")))] : ["Gives back a result"]; }
    s.arms = arms(r, s); return s;
  }
  /** The code of a step without what is inside it, pulled to the left. */
  function tidy(raw: string, r: Row): string { const lines = raw.replace(/\s+$/, "").split("\n"); const pad = " ".repeat(Math.max(0, r.a[1])); return lines.map((l, i) => (i && l.startsWith(pad) ? l.slice(pad.length) : i ? l.trimStart() : l)).slice(0, 14).join("\n") + (lines.length > 14 ? "\n…" : ""); }

  /** Where the last line, or the whole body, is the result without saying "return". */
  function givesBack(r: Row, raw: string, s: InsideStep): boolean {
    if (r.kind !== "statement" || r.kids.length || s.kind === "set" || s.kind === "end" || !ctx.lines) return false; const t = raw.trim();
    if (/^=>/.test(t) || (/^(javascript|typescript|c_sharp|scala|kotlin)$/.test(language) && /=>\s*\(?$/.test((ctx.lines[r.a[0] - 1] ?? "").slice(0, r.a[1])))) return true;
    if (r.parent || top[top.length - 1] !== r) return false; if (language === "rust") return !/[;}]$/.test(t) && !/;\s*$/.test((ctx.lines[r.z[0] - 1] ?? "").slice(r.z[1])); return (language === "ruby" || language === "scala") && s.kind === "line";
  }

  function sentence(r: Row, raw: string, own: Map<string, InsideCall>): [InsideStep["kind"], Bit[]] {
    const t = raw.trim();
    const runs = (c: { name: string; on: string | null }): Bit => { const o = own.get(c.name); return code(o?.name ?? c.name, o?.ref); };
    if (r.kind === "exit") {
      if (r.form === "break") { let p = r.parent; while (p && p.kind !== "loop" && !(/switch/.test(p.form))) p = p.parent; return ["end", [p && p.kind !== "loop" ? "Done with this case" : "Leaves the loop"]]; } if (r.form === "continue") return ["end", ["Goes to the next round"]];
      const what = bare(t.replace(/^(return|raise|throw|yield from|yield|co_return|goto|co_yield)\b/, ""));
      if (r.form === "goto") return ["end", ["Jumps to ", code(oneLine(what))]];
      if (/raise|throw/.test(r.form)) { if (!what) return ["end", ["Passes the error on"]]; const c = wholeCall(what); const msg = c && /^["'`]/.test(c.args) && LITERAL.test(flat(c.args)) ? c.args.slice(1, -1) : null; return ["end", ["Stops with an error: ", c ? code(oneLine((c.on ? c.on + "." : "") + c.name)) : code(oneLine(what)), ...(msg ? [` “${oneLine(msg, 120)}”`] : [])]]; }
      if (language === "shell") { const m = /^(exit|return)?\s*(\S*)$/.exec(what); const k = m?.[2] ? ` with the result ${m[2] === "0" ? "“all is well”" : `“${oneLine(m[2], 20)}”${/^\d+$/.test(m[2]) ? ", which means that something is wrong" : ""}`}` : ""; return ["end", [`${/^exit/.test(t) ? "Stops the program" : "Ends here"}${k}`]]; }
      const c = wholeCall(what); const word = /yield/.test(r.form) ? "Hands out" : "Gives back";
      if (!what) return ["end", [/yield/.test(r.form) ? "Pauses here" : "Ends here"]]; if (NOTHING.test(what)) return ["end", ["Ends here and gives back nothing"]]; if (EMPTY_LIST.test(what)) return ["end", [`${word} an empty list`]];
      if (c && own.has(c.name)) return ["end", [`${word} what `, runs(c), " returns"]];
      const two = either(what); if (two) return ["end", [`${word} `, ...two]];
      return ["end", what.length <= 60 ? [`${word} `, code(oneLine(what))] : [`${word} a result`]];
    }
    if (r.kind === "loop") return ["loop", loop(r, t)];
    if (language === "ruby") { const err = /^raise\s+([\w:]+)\s*,?\s*(.*)$/s.exec(t); if (err) return ["end", ["Stops with an error: ", code(err[1]!), ...(quoted(err[2]) ? [` “${oneLine(quoted(err[2])!, 120)}”`] : [])]]; const add = /^([\w.@$]+)\s*<<\s*(.+)$/s.exec(t); if (add) return ["set", ["Adds ", code(oneLine(add[2]!, 50)), " to ", code(add[1]!)]]; }
    const helper = /^(?:async\s+)?(?:function\*?|def|fun|func|fn)\s+([\w$]+)/.exec(t); if (helper) return ["line", ["Prepares a small function called ", code(helper[1]!), ", used below"]];
    if (r.kind === "branch") {
      if (/try/.test(r.form)) return ["try", ["Tries this, because it can fail"]];
      const head = cond(t); if (/switch|match|case|select|when/.test(r.form)) return ["ask", head ? ["Looks at ", code(oneLine(head)), " and chooses"] : ["Chooses one of these"]];
      if (/unless/.test(r.form)) return ["ask", ["If ", ...inWords(head, language, true)]];
      const init = flat(head).indexOf(";"); // Go and C++: if x := f(); x > 0
      return ["ask", ["If ", ...inWords(init > 0 ? head.slice(init + 1) : head, language)]];
    }
    if (/^with\b/.test(t) || /with|using/.test(r.form)) { const h = t.replace(/^(async\s+)?(with|using)\b/, "").replace(/[:{]\s*$/, "").trim(); const m = /\sas\s/.exec(flat(h)); if (h) return ["run", m ? ["Opens ", code(oneLine(h.slice(0, m.index))), " as ", code(oneLine(h.slice(m.index + 4))), ", and closes it afterwards"] : ["Uses ", code(oneLine(bare(h))), " for the steps below, and closes it afterwards"]]; }
    if (/^(pass|\.\.\.|;|:)$/.test(t) || /^(\(void\)\s*\w+|void\s+\w+|_ = \w+);?$/.test(t)) return ["line", ["Does nothing"]];
    if (/^(import|from|require|use)\b/.test(t)) return ["line", ["Loads what it needs from another file or library"]];
    if (/^(global|nonlocal)\s/.test(t)) return ["line", ["Uses the shared value ", code(oneLine(t.replace(/^\w+\s+/, "")))]];
    if (/^del\s/.test(t)) return ["line", ["Removes ", code(oneLine(t.slice(4)))]];
    if (/^assert\b/.test(t)) { const h = bare(t.replace(/^assert\w*!?/, "")); const c = flat(h).indexOf(","); return ["ask", ["Makes sure that ", ...inWords(c > 0 ? h.slice(0, c) : h, language), ", or stops with an error"]]; }
    const f = flat(t); const inc = /^(?:\+\+|--)?([\w$.>\-[\]\u0001]+?)(\+\+|--)?;?$/.exec(f); if (inc && /\+\+|--/.test(f)) return ["set", [/\+\+/.test(f) ? "Adds 1 to " : "Takes 1 away from ", code(oneLine(t.replace(/\+\+|--|;/g, "")))]];
    const eq = /(\+|-|\*\*|\*|\/\/|\/|%|&|\||\^|<<|>>|\?\?|\|\||&&|\.\.|:|\.)?=(?![=>~])/.exec(f.replace(/[=!<>]=|=>/g, "\u0002\u0002")); const w = names(writes.get(r.id)).filter((x) => x && x !== "_");
    const go = language === "go" ? /^(go|defer)\s/.exec(t) : null; if (go) { const c = wholeCall(t); const what: Bit[] = c && c.name !== "func" ? [runs(c)] : ["the code below"]; return ["run", go[1] === "go" ? ["Starts ", ...what, ", and does not wait for it"] : ["At the very end, runs ", ...what]]; }
    if (eq && eq.index > 0) {
      const lhs = t.slice(0, eq.index).trim(), rhs = bare(t.slice(eq.index + eq[0].length)); const op = eq[1] && eq[1] !== ":" ? eq[1] : ""; const plain = lhs.replace(/^(?:export\s+|pub\s+|static\s+|final\s+|const\s+|let\s+|var\s+|val\s+|mut\s+|local\s+|my\s+|auto\s+)+/, "");
      const declared = /^[\w:<>,\s*&]+\s[*&\s]*[\w$]+\s*\[\u0001*\]$/.test(flat(plain).slice(0, 200)); const simple = w.length && (declared || !/[.[>]/.test(flat(plain).replace(/\u0001/g, "").replace(/:.*$/s, "").replace(/<[^<>]*>/g, ""))); const target: Bit[] = simple ? list(w) : [code(oneLine((/^[\w$.]+\s*:/.test(plain) ? plain.replace(/:.*$/s, "") : plain).trim(), 60))];
      if (op === "+" || op === ".." || op === ".") return ["set", ["Adds ", rhs.length <= 50 ? code(oneLine(rhs)) : "a result", " to ", ...target]]; if (op === "-") return ["set", ["Takes ", rhs.length <= 50 ? code(oneLine(rhs)) : "a result", " away from ", ...target]];
      if (op === "*" || op === "/") return ["set", [op === "*" ? "Multiplies " : "Divides ", ...target, " by ", code(oneLine(rhs, 50))]]; if (op) return ["set", ["Changes ", ...target, " using ", code(oneLine(rhs, 50))]];
      const two = either(rhs); if (two) return ["set", ["Sets ", ...target, " to ", ...two]];
      const c = wholeCall(rhs); if (/^_$/.test(plain)) return ["run", c ? ["Runs ", runs(c), " and does not use the result"] : ["Does nothing with ", code(oneLine(rhs, 60))]];
      const k = c && !own.has(c.name) ? known(c, target) : null; if (k) return ["run", k]; if (EMPTY_LIST.test(rhs)) return ["set", ["Starts ", ...target, " empty"]]; if (LITERAL.test(flat(rhs)) || LITERAL.test(rhs)) return ["set", ["Sets ", ...target, " to ", code(oneLine(rhs, 60))]];
      if (c && (/^new\s/.test(rhs) || (/^(python|kotlin|scala)$/.test(language) && /^[A-Z]\w*[a-z]/.test(c.name) && (!c.on || /^[a-z_]\w*$/.test(c.on))))) return [own.has(c.name) ? "run" : "set", ["Makes ", ...target, ", a new ", runs(c)]];
      if (c && own.has(c.name)) return ["run", ["Runs ", runs(c), " and keeps the result as ", ...target]]; if (c) return ["set", ["Gets ", ...target, " from ", code(oneLine((c.on && c.on.length <= 40 ? c.on + "." : "") + c.name))]];
      return ["set", rhs.length <= 40 && !/[\n{]/.test(rhs) ? ["Sets ", ...target, " to ", code(oneLine(rhs))] : ["Works out ", ...target]];
    }
    if (/^(std::)?(cout|cerr)\b/.test(t)) return ["run", ["Shows a message"]];
    const c = wholeCall(bare(t)); if (c && !own.has(c.name)) { if (LOGS.test(c.name) && (c.on === null ? /^(log|loginfo|logwarn|logerr|logdebug|RCLCPP|ROS_)/.test(c.name) : /log|console|rospy/i.test(c.on))) return ["run", ["Writes a message to the log"]]; if (SHOWS.test(c.name)) return ["run", ["Shows a message"]]; const k = known(c, null); if (k) return ["run", k]; }
    if (c) return ["run", ["Runs ", runs(c), ...(c.on && !own.has(c.name) && c.on.length <= 50 ? [" on ", code(oneLine(c.on))] : [])]];
    if (/^echo\b|^printf\b/.test(t)) return ["run", ["Shows a message"]]; if (language === "shell") { const src = /^(?:\.|source)\s+(\S{1,120})/.exec(t); if (src) return ["run", ["Runs the file ", code(src[1]!.replace(/^"([^"]*)"$/, "$1")), " as part of this one"]]; const m = /^[\w./-]+(?: [a-z][\w-]*){0,2}(?=\s|$|;)/.exec(t) ?? /^[\w./-]+/.exec(t); if (m) return ["run", ["Runs the command ", code(m[0])]]; }
    if (w.length) return ["set", ["Makes ", ...list(w)]];
    const each = language === "ruby" ? /^([\w.@$]{1,80})\.(each\w*|times)\s*(\{|do\b)/.exec(t) : null; if (each) return ["loop", each[2] === "times" ? ["Repeats ", code(each[1]!), " times"] : ["Does something for each one in ", code(each[1]!)]];
    if (own.size) { const o = [...own.values()][0]!; return ["run", ["Runs ", code(o.name, o.ref)]]; }
    if (f.endsWith(")") || /\);$/.test(f)) { const what = t.slice(0, f.lastIndexOf("(")).trim(); if (what && what.length <= 60) return ["run", ["Runs ", code(oneLine(what))]]; }
    if (language === "ruby" && /^[\w.@:]+[?!]?$/.test(t)) return ["run", ["Runs ", code(t)]]; const made1 = /^[\w:<>*&,\s]{1,120}[\s*&]([A-Za-z_]\w*);$/.exec(t); if (made1 && !/^(return|throw|using|typedef)\b/.test(t)) return ["set", ["Makes ", code(made1[1]!)]];
    return ["line", ["Does this"]];
  }
  /** One of two values: `a if c else b`, `c ? a : b`. */
  function either(t: string): Bit[] | null {
    if (t.length > 160 || t.includes("\n")) return null; const f = flat(t); let c = "", a = "", b = "";
    if (language === "python") { const i = f.indexOf(" if "), e = f.indexOf(" else ", i); if (i < 1 || e < 0) return null; a = t.slice(0, i); c = t.slice(i + 4, e); b = t.slice(e + 6); }
    else { const i = f.search(/\?(?![.?:])(?<!\?\?)/), e = f.indexOf(" : ", i); if (i < 1 || e < 0 || f.indexOf("?", i + 1) > 0 && f.indexOf("?", i + 1) < e) return null; c = t.slice(0, i); a = t.slice(i + 1, e); b = t.slice(e + 3); }
    a = bare(a); b = bare(b); return a && b && a.length <= 60 && b.length <= 60 ? [code(oneLine(a)), " if ", ...inWords(c, language), ", otherwise ", code(oneLine(b))] : null;
  }
  const list = (xs: string[]): Bit[] => xs.slice(0, 4).flatMap((x, i, a): Bit[] => (i === 0 ? [code(x)] : [i === a.length - 1 && xs.length <= 4 ? " and " : ", ", code(x)])).concat(xs.length > 4 ? [` and ${xs.length - 4} more`] : []);
  /** What stands between the keyword and the body. */
  function cond(t: string): string { return bare(t.replace(/^\}?\s*(?:else\s+if|elsif|elseif|elif|else|if\s+constexpr|if|unless|while|until|switch|match|case|when|select)\b!?\s*/, "").replace(/(?:\bthen|\bdo|\bin|\bmatch\s*\{|[:{])\s*$/, "").replace(/\{\s*$/, "").replace(/;\s*$/, "").trim()); }

  function loop(r: Row, whole: string): Bit[] {
    const t = whole.replace(/^(?:'?\w+\s*:|\w+@)\s*(?=(?:for|while|loop|do)\b)/, ""); const zig = language === "zig" ? /^for\s*\(([^()]{1,80})\)\s*\|([^|]{1,40})\|/.exec(t) : null; if (zig) return ["For each ", code(zig[2]!), " in ", code(zig[1]!)];
    if (/^do\b/.test(t) && !/^do\s+\w+\s+while/.test(t)) return ["Does this at least once, then again as long as the check at the end holds"];
    if (/^(while|until)\b/.test(t)) { const w = inWords(cond(t), language, /^until/.test(t)); return w[0] === "always" ? ["Again and again, until something below stops it"] : ["As long as ", ...w]; }
    if (/^loop\b|^for\s*(\(\s*;\s*;\s*\))?\s*\{?\s*$/.test(t)) return ["Again and again, until something below stops it"];
    const h = bare(t.replace(/^(?:async\s+)?(?:for\s+await|foreach|for)\b\s*/, "").replace(/(?:\bdo|[:{])\s*$/, "").trim()); const f = flat(h);
    if (f.includes(";")) { const p = f.split(";"); const a = h.slice(0, p[0]!.length).trim(), b = h.slice(p[0]!.length + 1, p[0]!.length + 1 + p[1]!.length).trim(); const m = /([\w$]+)\s*:?=\s*([^=].*)$/s.exec(a); return ["Repeats", ...(m && m[2]!.length < 40 ? [", counting ", code(m[1]!), " from ", code(oneLine(m[2]!))] : []), ...(b ? [m ? ", as long as " : " as long as ", ...inWords(b, language)] : [])]; }
    const m = /\s(?:in|of|as)\s|\s:=\s*range\s|\srange\s|\s:\s|<-/.exec(f); if (!m) return ["Repeats the steps below"];
    let left = h.slice(0, m.index).trim(), right = bare(h.slice(m.index + m[0].length)); if (/\sas\s/.test(m[0])) [left, right] = [right, left];
    const vars = left.replace(/^(?:const|let|var|val|final|auto|local|my)\b[\s&*]*/, "").replace(/^[([]|[)\]]$/g, "").trim(); const item = /:/.test(m[0]) && !/range/.test(m[0]) ? /[\w$]+$/.exec(vars)?.[0] ?? vars : vars;
    const c = wholeCall(right); if (c && !c.on && c.name === "range") { const k = flat(c.args).split(",").length; return k === 1 ? ["Repeats ", code(oneLine(c.args)), " times, counting with ", code(item)] : ["Repeats, counting ", code(item), " through ", code(oneLine(c.args))]; }
    if (c && !c.on && c.name === "enumerate") { const cut = item.indexOf(","); if (cut > 0) return ["For each ", code(oneLine(item.slice(cut + 1))), " in ", code(oneLine(c.args)), ", counting with ", code(oneLine(item.slice(0, cut)))]; }
    return ["For each ", code(oneLine(item.replace(/^_,\s*/, ""))), " in ", code(oneLine(right))];
  }

  /** The ways a check, a loop or a "try" can go. owner: the step they belong to. */
  function arms(r: Row, owner: InsideStep): InsideArm[] {
    if (!r.kids.length) return [];
    const within = new Set<string>(); const walk = (x: Row) => { within.add(x.id); x.kids.forEach(walk); }; walk(r);
    const isIf = r.kind === "branch" && !/try|switch|match|case|select|when/.test(r.form); const chain = new Set([r.id]); const seen = new Set<string>();
    const labelOf = (k: Row): string | null => { const ls = (into.get(k.id) ?? []).filter((l) => within.has(l.from)); for (const want of [/^finally$/, /^catch/, /^else$/, /^case|^default$/, /^then$|^body$/]) { const hit = ls.find((l) => want.test(l.label) && (chain.has(l.from) || /^(finally|catch)/.test(l.label))); if (hit) return hit.label; } return null; };
    const out: InsideArm[] = []; let last: Row | null = null; const start = (title: Bit[] | null): InsideArm => { const a = { title, steps: [] }; out.push(a); return a; }; let cur: InsideArm | null = null;
    for (const k of r.kids) {
      if (isIf && k.kind === "branch" && (/else-?if|elif/.test(k.form) || (last && /\belse\s*$/.test(text(last.z, k.a))))) {
        chain.add(k.id); made.set(k.id, owner); uses(k, owner); owner.changed ||= isNew(k);
        const inner = arms(k, owner); const title: Bit[] = ["Otherwise, if ", ...inWords(cond(head(k)), language)]; if (inner.length && !inner[0]!.title) inner[0]!.title = title; else inner.unshift({ title, steps: [] });
        out.push(...inner); cur = null; last = k; continue;
      }
      const label = labelOf(k); const opens = !!label && !/^(then|body)$/.test(label) && (!seen.has(label) || label.startsWith("catch"));
      if (opens) { seen.add(label); cur = start(label === "else" ? [r.kind === "loop" ? "When the loop has finished by itself" : /try/.test(r.form) ? "If nothing failed" : "Otherwise"] : label === "finally" ? ["In every case, at the end"] : label.startsWith("catch") ? failing(text(last ? last.z : r.a, k.a)) : label === "default" ? ["In any other case"] : caseTitle(label)); }
      cur ??= out.length ? out[out.length - 1]! : start(null); if (!isDoc(k)) cur.steps.push(step(k)); last = k;
    }
    return out.filter((a) => a.steps.length || a.title);
  }
  const failing = (t: string): Bit[] => { const m = /\b(?:except|catch|rescue)\b([^\n{:]{0,160})/.exec(t.slice(-400)); const what = m ? bare(m[1]!).replace(/^(?:const|final|let)\s+/, "") : ""; const typed = what.replace(/\s+(?:as|=>)\s+\w+$/, "").replace(/^([\w.:]+(?:\s*[|,]\s*[\w.:]+)*)\s*[&*]*\s+\$?\w+$/, "$1"); return typed && /[A-Z.]/.test(typed) && typed !== "..." ? ["If that fails with ", code(oneLine(typed))] : ["If that fails"]; };
  const caseTitle = (label: string): Bit[] => { const x = label.slice(4).trim(); return !x || x === "_" ? ["In any other case"] : ["When it is ", code(oneLine(x))]; };

  const out = steps(top);
  // values: from the step that sets them to the steps that use them
  const sorted = (xs: Iterable<number>) => [...new Set(xs)].sort((a, b) => a - b); const numbers = (ids: string[]) => sorted(ids.map((id) => made.get(id)?.n).filter((x): x is number => x !== undefined));
  const need = (id: string, name: string, from: number) => { const s = made.get(id); if (!s) return; const have = s.needs.find((x) => x.name === name); if (have) have.from = sorted([...have.from, from]); else s.needs.push({ name, from: [from] }); };
  const inputs = v.nodes.filter((n) => n.kind === "parameter" && !/^(self|cls|this)$/.test(n.name)).sort((a, b) => Number(a.meta?.position ?? 0) - Number(b.meta?.position ?? 0)).map((p) => { const hit = reach(v.focus.id, p.id); for (const h of hit) need(h, p.name, 0); return { name: p.name, type: typeof p.meta?.type === "string" ? oneLine(p.meta.type, 60) : null, usedBy: numbers(hit) }; });
  for (const [id, vars] of [...writes, ...changes]) { const s = made.get(id); if (!s) continue; for (const x of vars) { const name = nameOf(x); const hit = reach(id, x); for (const h of hit) need(h, name, s.n); const have = s.sets.find((y) => y.name === name); if (have) have.usedBy = sorted([...have.usedBy, ...numbers(hit)]); else s.sets.push({ name, usedBy: numbers(hit) }); } }
  return { inputs, steps: out, total: count };
}
