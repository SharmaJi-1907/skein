// Theme: CSS custom properties are the single source. In a VS Code webview they follow --vscode-* variables (see
// style.css); in the browser, light or dark follows the system unless the user picks one. The 3D scene reads the
// resolved values from here so canvas colours match the surrounding UI.
const KIND_VAR = { folder: "--k-folder", file: "--k-file", library_wall: "--k-wall", class: "--k-class", function: "--k-function", method: "--k-method", module_code: "--k-module", global: "--k-global", endpoint: "--k-endpoint", entry_point: "--k-entry", unknown: "--c-unknown" };

/**
 * Sets html.theme-light / html.theme-dark. Inside VS Code the body class decides (vscode-light, vscode-dark,
 * vscode-high-contrast[-light]); in the browser the user's choice ("light" | "dark") or else the system setting.
 */
export function applyThemeClass(choice) {
  const b = document.body.classList;
  let light;
  if (b.contains("vscode-light") || b.contains("vscode-high-contrast-light")) light = true;
  else if (b.contains("vscode-dark") || b.contains("vscode-high-contrast")) light = false;
  else if (choice === "light" || choice === "dark") light = choice === "light";
  else light = matchMedia("(prefers-color-scheme: light)").matches;
  document.documentElement.classList.toggle("theme-light", light);
  document.documentElement.classList.toggle("theme-dark", !light);
  return light ? "light" : "dark";
}

export function readTheme() {
  const cs = getComputedStyle(document.body);
  const v = (name, fb) => (cs.getPropertyValue(name) || "").trim() || fb;
  const kinds = {}; for (const [k, name] of Object.entries(KIND_VAR)) kinds[k] = v(name, "#888888");
  const bg = v("--c-canvas-flat", "#14161b");
  return {
    bg, fog: v("--c-canvas-fog", bg), grid: v("--c-grid", "#888888"), fg: v("--c-text", "#e2e5eb"), muted: v("--c-text-muted", "#9aa2b1"), accent: v("--c-accent", "#7ea6ff"),
    certain: v("--c-certain", "#6cbf8f"), probable: v("--c-probable", "#e3b354"), unknown: v("--c-unknown", "#ef7a82"), structure: v("--c-structure", "#4a5161"),
    entry: v("--k-entry", "#f5cf62"), kinds, guide: { folder: v("--g-folder", "#2a94a8"), function: v("--g-function", "#2f9e58") }, dark: document.documentElement.classList.contains("theme-light") ? false : isDark(bg),
  };
}
export function isDark(color) { const [r, g, b] = rgb(color); return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 0.5; }
/** Parses #rgb, #rrggbb, rgb(), rgba() to [0..1]^3. */
export function rgb(color) {
  const c = String(color).trim();
  if (c.startsWith("#")) {
    let hx = c.slice(1); if (hx.length === 3 || hx.length === 4) hx = [...hx.slice(0, 3)].map((x) => x + x).join("");
    const n = parseInt(hx.slice(0, 6), 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  }
  const m = c.match(/rgba?\(([^)]+)\)/); if (m) { const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [p[0] / 255, p[1] / 255, p[2] / 255]; }
  return [0.5, 0.5, 0.5];
}

// Language colours: well-known hues, adjusted for contrast against the current background. Unknown languages get a
// stable hue from their name, so the ~20 languages being added need no change here.
// Python is teal rather than its usual blue so that it stays distinct from TypeScript in full-stack projects.
const LANG_HUE = { python: "#2e9e8a", c: "#8e9fc7", cpp: "#f34b7d", javascript: "#e8d44d", typescript: "#3178c6", java: "#c07a35", kotlin: "#a97bff", go: "#00add8", rust: "#dea584", csharp: "#239120", ruby: "#cc342d", php: "#777bb4", swift: "#f05138", scala: "#dc322f", lua: "#5a7fd6", dart: "#00b4ab", shell: "#89e051", yaml: "#cb4b4b", json: "#9a9a9a", toml: "#9c4221", xml: "#0060ac", markdown: "#6e8fa6", html: "#e34c26", css: "#7d5bbf", sql: "#e38c00", dockerfile: "#4d8fac", cmake: "#3fa34d", make: "#6d8b3a", proto: "#5c7cfa", launch: "#22a6b3", unknown: "#8a8a8a" };
export function languageColor(lang, dark) {
  let [r, g, b] = rgb(LANG_HUE[lang] ?? hslHex(hashHue(lang), 0.55, 0.55));
  let [h, s, l] = toHsl(r, g, b);
  l = dark ? Math.max(0.58, Math.min(0.78, l)) : Math.min(0.42, Math.max(0.3, l));
  s = s < 0.08 ? 0 : Math.min(0.75, Math.max(0.35, s)); // greys (json, files of no known language) stay grey
  return hslHex(h, s, l);
}
function hashHue(s) { let x = 2166136261; for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619); } return ((x >>> 0) % 360) / 360; }
function toHsl(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b); const l = (mx + mn) / 2; if (mx === mn) return [0, 0, l];
  const d = mx - mn; const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}
function hslHex(h, s, l) {
  const f = (n) => { const k = (n + h * 12) % 12; const a = s * Math.min(l, 1 - l); return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  const to = (x) => Math.round(x * 255).toString(16).padStart(2, "0");
  return "#" + to(f(0)) + to(f(8)) + to(f(4));
}
