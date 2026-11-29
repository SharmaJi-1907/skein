import type { Fact } from "../domain/kinds.js";
import type { FileRecord } from "../resolve/types.js";
import type { RawReference } from "../adapters/contract.js";
import { launchNodeCalls } from "../bridges/text.js";

/**
 * Entry and exit points beyond the basics in facts/index.ts (D10, PA-2, PA-3): console scripts, package bins, CLI
 * frameworks, test files, schedulers, Android components, Procfile, systemd units, docker-compose services, CI workflows,
 * ROS launch files; and exit points for file writes, subprocesses and hardware writes. Each fact carries the file and,
 * when the target is a unit Skein parsed, its definition line, so the viewer can resolve it to a node and trace from it.
 * Everything is a fixed syntax of a manifest format or a library call; nothing is executed.
 */

type Add = (category: string, key: string, value: string, path: string | null, line: number | null) => void;

export function collectEntryExit(files: Map<string, FileRecord>, texts: Map<string, string>): Fact[] {
  const facts: Fact[] = [];
  const add: Add = (category, key, value, path, line) => facts.push({ category, key, value, path, line });
  const pyFiles = [...files.values()].filter((f) => f.language === "python");
  /** `pkg.mod:func` → the definition in the project, when exactly one file is that module. */
  const pyTarget = (spec: string): { path: string; line: number | null } | null => {
    const [mod, fn] = spec.split(":");
    if (!mod) return null;
    const rel = mod.replace(/\./g, "/");
    const hits = pyFiles.filter((f) => f.relPath === `${rel}.py` || f.relPath.endsWith(`/${rel}.py`) || f.relPath === `${rel}/__init__.py` || f.relPath.endsWith(`/${rel}/__init__.py`));
    if (hits.length !== 1) return null;
    const node = fn ? hits[0]!.result.nodes.find((n) => n.qualifiedName === fn.trim()) : undefined;
    return { path: hits[0]!.relPath, line: node?.startLine ?? null };
  };
  const consoleScript = (manifest: string, line: number, name: string, spec: string, how: string) => {
    const t = pyTarget(spec.trim());
    add("entry_points", how, `${name} → ${spec.trim()}`, t?.path ?? manifest, t ? t.line : line);
  };

  // ---------- manifests and deployment files ----------
  for (const [path, text] of texts) {
    const base = path.split("/").pop()!;
    const ls = text.split("\n");
    if (base === "pyproject.toml") {
      let section = "";
      ls.forEach((l, i) => {
        const h = l.match(/^\s*\[([^\]]+)\]\s*$/); if (h) { section = h[1]!.trim(); return; }
        if (!/^(project\.scripts|project\.gui-scripts|tool\.poetry\.scripts)$/.test(section)) return;
        const m = l.match(/^\s*["']?([\w.-]+)["']?\s*=\s*["']([\w.]+(?::[\w.]+)?)["']/); if (m) consoleScript(path, i + 1, m[1]!, m[2]!, "console script (pyproject)");
      });
    }
    if (base === "setup.cfg") {
      let inEp = false; let inCs = false;
      ls.forEach((l, i) => {
        if (/^\s*\[/.test(l)) { inEp = /^\s*\[options\.entry_points\]/.test(l); inCs = false; return; }
        if (!inEp) return;
        if (/^\s*(console_scripts|gui_scripts)\s*=/.test(l)) { inCs = true; return; }
        if (/^\S/.test(l)) inCs = false;
        const m = inCs ? l.match(/^\s+([\w.-]+)\s*=\s*([\w.]+:[\w.]+)/) : null; if (m) consoleScript(path, i + 1, m[1]!, m[2]!, "console script (setup.cfg)");
      });
    }
    if (base === "setup.py") for (const m of text.matchAll(/["']([\w.-]+)\s*=\s*([\w.]+:[\w.]+)["']/g)) consoleScript(path, lineOf(text, m.index!), m[1]!, m[2]!, "console script (setup.py)");
    if (base === "package.json") {
      try {
        const j = JSON.parse(text) as { name?: string; bin?: string | Record<string, string>; main?: string };
        const dir = path.split("/").slice(0, -1).join("/");
        const bins = typeof j.bin === "string" ? { [j.name ?? "bin"]: j.bin } : j.bin ?? {};
        for (const [name, rel] of Object.entries(bins)) { const p = normJoin(dir, rel); add("entry_points", "package bin", `${name} → ${rel}`, texts.has(p) ? p : path, null); }
      } catch { /* invalid JSON is reported elsewhere */ }
    }
    if (base === "Procfile") ls.forEach((l, i) => { const m = l.match(/^([\w-]+):\s*(.+)$/); if (m) add("entry_points", `Procfile ${m[1]}`, m[2]!.trim(), path, i + 1); });
    if (/\.service$/.test(base)) ls.forEach((l, i) => { const m = l.match(/^\s*ExecStart\s*=\s*(.+)$/); if (m) add("entry_points", "systemd unit", `${base}: ${m[1]!.trim()}`, path, i + 1); });
    if (/(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(path)) {
      let inServices = false;
      ls.forEach((l, i) => {
        if (/^services:\s*$/.test(l)) { inServices = true; return; }
        if (/^\S/.test(l)) inServices = false;
        const m = inServices ? l.match(/^ {2}([\w.-]+):\s*$/) : null;
        if (!m) return;
        let cmd = "";
        for (let j = i + 1; j < ls.length && !/^ {0,2}\S/.test(ls[j]!); j++) { const c = ls[j]!.match(/^\s{4}(command|entrypoint):\s*(.+)$/); if (c) { cmd = c[2]!.trim(); break; } }
        add("entry_points", "compose service", `${m[1]}${cmd ? `: ${cmd}` : ""}`, path, i + 1);
      });
    }
    if (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) {
      const name = text.match(/^name:\s*["']?(.+?)["']?\s*$/m)?.[1] ?? base;
      const on = text.match(/^on:\s*(.+)$/m)?.[1]?.trim() ?? (text.match(/^on:\s*$/m) ? [...text.matchAll(/^ {2}([\w_]+):/gm)].map((m) => m[1]).slice(0, 4).join(", ") : "");
      add("entry_points", "GitHub Actions workflow", `${name}${on ? ` (on ${on})` : ""}`, path, 1);
    }
    if (base === "AndroidManifest.xml") {
      // activities and services are listed by facts/index.ts; receivers and providers here, resolved to their class when parsed
      for (const m of text.matchAll(/<(receiver|provider)\b[^>]*android:name="([^"]+)"/g)) {
        const cls = m[2]!.split(".").pop()!;
        const hit = [...files.values()].flatMap((f) => f.result.nodes.filter((n) => n.kind === "class" && n.name === cls).map((n) => ({ f, n })));
        const t = hit.length === 1 ? hit[0]! : null;
        add("entry_points", `android ${m[1]}`, m[2]!, t ? t.f.relPath : path, t ? t.n.startLine : lineOf(text, m.index!));
      }
    }
    // ROS launch files: the nodes they start, with literal remappings
    if (/\.launch$|\.launch\.xml$/.test(base) || (/\.xml$/.test(base) && /<launch\b/.test(text))) {
      for (const m of text.matchAll(/<node\b([^>]*?)(\/>|>([\s\S]*?)<\/node>)/g)) {
        const attr = (k: string) => m[1]!.match(new RegExp(`\\b${k}\\s*=\\s*"([^"]*)"`))?.[1];
        const exe = attr("type") ?? attr("exec") ?? "?"; const pkg = attr("pkg") ?? "?";
        const remaps = [...(m[3] ?? "").matchAll(/<remap\b[^>]*\bfrom\s*=\s*"([^"]+)"[^>]*\bto\s*=\s*"([^"]+)"/g)].map((r) => `${r[1]}→${r[2]}`);
        add("entry_points", "ROS launch node", `${pkg}/${exe}${attr("name") ? ` as ${attr("name")}` : ""}${remaps.length ? `; remaps ${remaps.join(", ")}` : ""}`, path, lineOf(text, m.index!));
      }
    }
    if (/\.launch\.py$|launch\.py$/.test(base) && /\bNode\(/.test(text)) {
      for (const [at, body] of launchNodeCalls(text)) {
        const kw = (k: string) => body.match(new RegExp(`\\b${k}\\s*=\\s*["']([^"']+)["']`))?.[1];
        const remaps = [...(body.match(/remappings\s*=\s*\[([\s\S]*?)\]/)?.[1] ?? "").matchAll(/\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*\)/g)].map((r) => `${r[1]}→${r[2]}`);
        add("entry_points", "ROS launch node", `${kw("package") ?? "?"}/${kw("executable") ?? kw("node_executable") ?? "?"}${kw("name") ? ` as ${kw("name")}` : ""}${remaps.length ? `; remaps ${remaps.join(", ")}` : ""}`, path, lineOf(text, at));
      }
    }
  }

  // ---------- from references: CLI frameworks, tests, schedulers; exit points ----------
  for (const f of files.values()) {
    const imports = new Set(f.result.imports.map((i) => i.module));
    const has = (re: RegExp) => [...imports].some((m) => re.test(m));
    const base = f.relPath.split("/").pop()!;
    // test files: one fact per file
    const testKind = f.language === "python" && /^test_.*\.py$|_test\.py$/.test(base) && f.result.nodes.some((n) => /^test/.test(n.name)) ? "test file (pytest/unittest)"
      : (f.language === "javascript" || f.language === "typescript") && /\.(test|spec)\.[mc]?[jt]sx?$/.test(base) ? "test file (jest/vitest/mocha)"
      : f.language === "go" && /_test\.go$/.test(base) && f.result.nodes.some((n) => /^Test[A-Z_]/.test(n.name)) ? "test file (go test)"
      : f.language === "ruby" && /_spec\.rb$|_test\.rb$/.test(base) ? "test file (rspec/minitest)"
      : (f.language === "java" || f.language === "kotlin" || f.language === "c_sharp" || f.language === "scala") && f.result.references.some((r) => r.kind === "decorate" && /^(Test|ParameterizedTest|TestMethod|Fact|Theory)$/.test(r.target)) ? "test class (JUnit/xUnit)"
      : null;
    if (testKind) add("entry_points", testKind, f.relPath, f.relPath, null);
    const seenExit = new Set<string>();
    for (const r of f.result.references) {
      if (r.form === "value" || r.form === "jsx") continue;
      const t = r.target;
      const entry = (key: string) => add("entry_points", key, `${r.fromQualifiedName} (${t})`, f.relPath, unitLine(f, r));
      if (r.kind === "decorate") {
        if (/(^|\.)(command|group)$/.test(t) && has(/^(click|typer|asyncclick|rich_click)(\.|$)/)) entry("CLI command (click/typer)");
        else if (/(^|\.)(task|shared_task|periodic_task)$/.test(t) && has(/^celery(\.|$)/)) entry("scheduled/background task (Celery)");
        else if (/(^|\.)scheduled_job$/.test(t)) entry("scheduled job (APScheduler)");
        else if (/^Scheduled$/.test(t)) entry("scheduled method (Spring @Scheduled)");
        else if (/^(Cron|Interval|Timeout)$/.test(t) && has(/^@nestjs\/schedule$/)) entry("scheduled method (NestJS)");
        continue;
      }
      if (r.kind !== "call") continue;
      if (/^(argparse\.)?ArgumentParser$/.test(t) && has(/^argparse$/)) entry("CLI (argparse)");
      else if (/^(fire\.)?Fire$/.test(t) && has(/^fire$/)) entry("CLI (python-fire)");
      else if (/(^|\.)add_job$/.test(t) && has(/^apscheduler(\.|$)/)) entry("scheduled job (APScheduler)");
      else if (/(^|\.)schedule$/.test(t) && has(/^(node-cron|cron)$/)) entry("scheduled job (node-cron)");
      // exit points: one per unit and kind, at the first call site
      const exit = exitKind(f, r, has);
      if (exit) {
        const k = `${r.fromQualifiedName}|${exit}`;
        if (seenExit.has(k)) continue; seenExit.add(k);
        add("exit_points", exit, `${t}  (${r.fromQualifiedName})`, f.relPath, r.line);
      }
    }
  }
  return facts;
}

function exitKind(f: FileRecord, r: RawReference, has: (re: RegExp) => boolean): string | null {
  const t = r.target; const L = f.language;
  const lits = r.literalArgs ?? [];
  if (L === "python") {
    if (/^(io\.)?open$/.test(t) && (r.args?.some((a) => (a.key === "mode" || a.key === undefined) && a.str !== undefined && /^[rbt]*[wax+][bt+]*$/.test(a.str)) ?? lits.some((x) => /^[rbt]*[wax][bt+]*$/.test(x)))) return "file write";
    if (/\.(write_text|write_bytes)$|^(shutil\.(copy\w*|move)|os\.(remove|unlink|rename|replace|makedirs))$|^json\.dump$|^pickle\.dump$|\.to_csv$|\.savefig$|^np\.save\w*$|^cv2\.imwrite$/.test(t)) return "file write";
    if (/^(subprocess\.(run|call|check_call|check_output|Popen)|os\.(system|popen|exec\w*|spawn\w*)|asyncio\.create_subprocess_\w+)$/.test(t)) return "subprocess";
    if (/^GPIO\.(output|PWM)$|\.ChangeDutyCycle$|^(\w+\.)?(write_byte|write_byte_data|write_word_data|write_i2c_block_data|write_block_data)$/.test(t) && has(/^(RPi|smbus2?|Jetson|periphery)(\.|$)/)) return "hardware write";
    if (/\.write$/.test(t) && (r.recvInit && /(^|\.)Serial$/.test(r.recvInit) || has(/^serial(\.|$)/) && /(^|\.)(ser|serial|port|uart)\w*\.write$/i.test(t))) return "hardware write (serial)";
    return null;
  }
  if (L === "javascript" || L === "typescript") {
    if (/^(fs\.|fs\.promises\.|fsp\.|fse\.)?(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|rm|rmSync|unlink|unlinkSync|mkdir|mkdirSync|rename|renameSync|copyFile|copyFileSync)$/.test(t) && (t.includes(".") || has(/^(node:)?fs(\/promises)?$|^fs-extra$/))) return "file write";
    if (/^(child_process\.|cp\.)?(exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)$/.test(t) && has(/^(node:)?child_process$|^execa$|^cross-spawn$/)) return "subprocess";
    if (/^execa(Sync|Command)?$/.test(t)) return "subprocess";
    if (/(^|\.)(digitalWrite|pwmWrite|servoWrite)$/.test(t) && has(/^(onoff|pigpio|johnny-five|rpio)$/)) return "hardware write";
    return null;
  }
  if (L === "c" || L === "cpp") {
    if (/^(fopen|freopen)$/.test(t) && lits.some((x) => /^[rbt]*[wa][bt+]*$/.test(x))) return "file write";
    if (/^(system|popen|execv\w*|execl\w*|posix_spawn\w*|fork)$/.test(t)) return "subprocess";
    if (/^(digitalWrite|analogWrite|ledcWrite|tone|gpio_set_level|gpio_put|HAL_GPIO_WritePin|HAL_GPIO_TogglePin|nrf_gpio_pin_(set|clear|write)|GPIO_PinWrite|PORT_\w*Set|LL_GPIO_(Set|Reset)OutputPin)$/.test(t)) return "hardware write (GPIO)";
    if (/^(HAL_UART_Transmit\w*|uart_write_bytes|uart_tx_chars|UART_Send|USART_SendData|uart_putc\w*|uart_write_blocking)$|(^|\.)Serial\d?\.(write|print|println|printf)$/.test(t)) return "hardware write (serial)";
    if (/^(HAL_I2C_\w*Transmit\w*|HAL_I2C_Mem_Write\w*|i2c_master_write\w*|i2c_master_transmit\w*|i2c_write_blocking|i2c_master_cmd_begin)$|(^|\.)Wire\d?\.(write|endTransmission)$/.test(t)) return "hardware write (I2C)";
    if (/^(HAL_SPI_Transmit\w*|spi_device_(polling_)?transmit|spi_write_blocking|SPI_Transmit)$|(^|\.)SPI\d?\.transfer\d*$/.test(t)) return "hardware write (SPI)";
    if (/^(HAL_CAN_AddTxMessage|twai_transmit|can_send|CAN_Transmit)$/.test(t)) return "hardware write (CAN)";
    return null;
  }
  if (L === "go") {
    if (/^os\.(WriteFile|Create|OpenFile|Remove|RemoveAll|Rename|Mkdir|MkdirAll)$|^ioutil\.WriteFile$/.test(t)) return "file write";
    if (/^exec\.Command(Context)?$|^syscall\.Exec$/.test(t)) return "subprocess";
    return null;
  }
  if (L === "java" || L === "kotlin" || L === "scala") {
    if (/^Files\.(write|writeString|newBufferedWriter|delete|move|copy|createFile)$/.test(t) || (/^(FileWriter|FileOutputStream)$/.test(t) && r.form === "construct")) return "file write";
    if (/^ProcessBuilder$|(^|\.)getRuntime\.exec$|^Runtime\.getRuntime\.exec$/.test(t)) return "subprocess";
    return null;
  }
  if (L === "rust") {
    if (/^(fs|std::fs)(\.|::)(write|create_dir\w*|remove_\w+|rename|copy)$|^File(\.|::)create$/.test(t)) return "file write";
    if (/^(Command|process::Command|std::process::Command)(\.|::)new$/.test(t)) return "subprocess";
    return null;
  }
  if (L === "ruby") { if (/^(File\.write|FileUtils\.\w+|system|exec|spawn|Open3\.\w+|IO\.popen)$/.test(t)) return /^File|FileUtils/.test(t) ? "file write" : "subprocess"; return null; }
  if (L === "php") { if (/^(file_put_contents|fwrite|unlink|rename|mkdir)$/.test(t)) return "file write"; if (/^(exec|shell_exec|system|passthru|proc_open|popen)$/.test(t)) return "subprocess"; return null; }
  return null;
}

function unitLine(f: FileRecord, r: RawReference): number {
  const n = f.result.nodes.find((x) => x.qualifiedName === r.fromQualifiedName);
  return n && n.kind !== "module_code" ? n.startLine : r.line;
}
function lineOf(text: string, offset: number): number { let n = 1; for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) n++; return n; }
function normJoin(dir: string, rel: string): string {
  const out = dir ? dir.split("/") : [];
  for (const seg of rel.split("/")) { if (seg === "." || seg === "") continue; if (seg === "..") out.pop(); else out.push(seg); }
  return out.join("/");
}
