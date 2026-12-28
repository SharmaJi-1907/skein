// Draws the icon, the README banner and the link preview into images/, in the colours and fonts of the town map.
//   node scripts/build-brand.mjs        needs google-chrome on PATH (it turns the drawings into PNG files)
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { dirname, join } from "node:path"; import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), ".."); const images = join(root, "images");
const font = (f) => readFileSync(join(root, "viewer", "src", "fonts", f)).toString("base64");

// ---------- icon: a street in the shape of an S that joins two blocks ----------
const STREET = "M45 17H24.5a7.5 7.5 0 0 0 0 15h15a7.5 7.5 0 0 1 0 15H19";
const block = (x, y, fill) => `<rect x="${x}" y="${y}" width="14" height="14" rx="2.5" fill="${fill}"/>`;
const mark = (street, a, b) => `<path d="${STREET}" fill="none" stroke="${street}" stroke-width="5.5" stroke-linecap="butt"/>${block(40, 10, a)}${block(10, 40, b)}`;
const svg = (body, size = 64) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}">${body}</svg>`;
const icon = (size) => svg(`<rect width="64" height="64" rx="13" fill="#174d39"/>${mark("#f7f9f5", "#f2b705", "#8fd3b3")}`, size);
const mono = (c) => svg(`<g transform="translate(32 32) scale(1.22) translate(-32 -32)">${mark(c, c, c)}</g>`);

// ---------- the map drawing used by the banner ----------
const LOOK = {
  light: { land: "#dde6df", plate: "#f7f9f5", water: "#d2e2ec", ink: "#17262b", ink2: "#4b5d62", road: "#b9c6bd", own: ["#63b08b", "#2f7d5b", "#1d5840"], lib: ["#8fb0c8", "#4f7089", "#38536a"], pick: ["#4a5b61", "#17262b", "#0c1619"], hit: "#c8321f", tag: "#ffffff" },
  dark: { land: "#16252a", plate: "#1f3238", water: "#17384a", ink: "#eaf1ee", ink2: "#a9bab8", road: "#41585e", own: ["#7ccba6", "#4a9b78", "#2f6f55"], lib: ["#a6c4d9", "#6a8fa9", "#4a6b83"], pick: ["#ffffff", "#d5dfdb", "#a9bab8"], hit: "#ff8a73", tag: "#0e1f1a" },
};
/** One building seen a little from above: top, front and right side. x, y is the bottom left corner of its front. */
const cube = (x, y, w, h, [top, front, side], d = 9) => `<path d="M${x} ${y - h}l${d} ${-d}h${w}l${-d} ${d}z" fill="${top}"/><path d="M${x + w} ${y - h}l${d} ${-d}v${h}l${-d} ${d}z" fill="${side}"/><path d="M${x} ${y - h}h${w}v${h}h${-w}z" fill="${front}"/>`;
const row = (x, y, hs, c, w = 17) => hs.map((h, i) => cube(x + i * (w + 5), y, w, h, c)).join("");
const name = (x, y, t, fill, weight = 600) => `<text x="${x}" y="${y}" text-anchor="middle" font-family="Overpass" font-weight="${weight}" font-size="15" fill="${fill}">${t}</text>`;
const tag = (x, y, t, bg, fg) => `<rect x="${x - t.length * 4 - 9}" y="${y - 15}" width="${t.length * 8 + 18}" height="21" rx="3" fill="${bg}"/>${name(x, y, t, fg, 700)}`;
function town(c) {
  const quiet = (d) => `<path d="${d}" fill="none" stroke="${c.road}" stroke-width="4"/>`;
  const hot = (d) => `<path d="${d}" fill="none" stroke="${c.hit}" stroke-width="6" stroke-linejoin="round"/>`;
  const arrow = (x, y) => `<path d="M${x} ${y}l-13 -8v16z" fill="${c.hit}"/>`;
  return `<rect x="0" y="0" width="560" height="330" rx="10" fill="${c.plate}"/><rect x="584" y="0" width="150" height="330" rx="10" fill="${c.water}"/>
  ${quiet("M92 78H190M280 78H380M330 78V212M470 78H618M480 212H618")}
  ${hot("M118 212H190M284 212H330V90a12 12 0 0 1 12 -12H376M284 212H376")}${arrow(200, 212)}${arrow(386, 78)}${arrow(386, 212)}
  ${row(34, 96, [30, 44], c.own)}${name(62, 122, "launch", c.ink)}
  ${row(204, 96, [38, 26, 34], c.own)}${name(238, 122, "camera", c.ink)}
  ${row(392, 96, [48, 34, 40], c.own)}${name(428, 122, "planner", c.ink)}${tag(428, 148, "could break", c.hit, c.tag)}
  ${row(40, 230, [40, 28, 34], c.pick)}${name(76, 256, "motor", c.ink, 800)}${tag(76, 282, "you change this", "#f2b705", "#17262b")}
  ${row(208, 230, [32, 46, 26], c.own)}${name(242, 256, "driver", c.ink)}${tag(242, 282, "could break", c.hit, c.tag)}
  ${row(392, 230, [28, 44, 36], c.own)}${name(428, 256, "web page", c.ink)}${tag(428, 282, "could break", c.hit, c.tag)}
  ${cube(630, 94, 46, 22, c.lib)}${name(656, 122, "numpy", c.ink2)}${cube(630, 228, 46, 22, c.lib)}${name(656, 256, "flask", c.ink2)}`;
}
const words = (c, x, y, k) => `<g transform="translate(${x} ${y})"><g transform="scale(${k})">${icon(64)}</g>
  <text x="${80 * k}" y="${49 * k}" font-family="Overpass" font-weight="800" font-size="${58 * k}" letter-spacing="${-1 * k}" fill="${c.ink}">Skein</text></g>`;
const lines = (c, x, y, size, list, weight = 500, fill = c.ink) => list.map((t, i) => `<text x="${x}" y="${y + i * size * 1.3}" font-family="Atkinson" font-weight="${weight}" font-size="${size}" fill="${fill}">${t}</text>`).join("");
const banner = (c) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 430" width="1280" height="430"><rect width="1280" height="430" fill="${c.land}"/>
  ${words(c, 56, 92, 1.1)}${lines(c, 56, 222, 29, ["See how your code is", "connected, and what", "breaks if you change it."], 600)}${lines(c, 56, 352, 18, ["On your computer. No AI. No setup."], 400, c.ink2)}
  <g transform="translate(496 50)">${town(c)}</g></svg>`;
/** GitHub and chat programs show this one when someone shares the link: the banner in their 2:1 shape. */
const social = (c) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 640" width="1280" height="640"><rect width="1280" height="640" fill="${c.land}"/><svg y="105" width="1280" height="430">${banner(c)}</svg></svg>`;

// ---------- write ----------
const work = mkdtempSync(join(tmpdir(), "skein-brand-"));
function png(body, w, h, file) {
  const page = join(work, "p.html");
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>@font-face{font-family:Overpass;src:url(data:font/woff2;base64,${font("overpass.woff2")});font-weight:100 900}@font-face{font-family:Atkinson;src:url(data:font/woff2;base64,${font("atkinson-hyperlegible-next.woff2")});font-weight:200 800}html,body{margin:0;background:transparent}svg{display:block}</style>${body}`);
  execFileSync("google-chrome", ["--headless=new", "--no-sandbox", "--hide-scrollbars", "--default-background-color=00000000", `--user-data-dir=${join(work, "u")}`, `--window-size=${w},${h}`, "--virtual-time-budget=1500", `--screenshot=${join(images, file)}`, `file://${page}`], { stdio: "ignore" });
}
try {
  writeFileSync(join(images, "icon.svg"), icon(64) + "\n");
  writeFileSync(join(images, "icon-mono.svg"), mono("#c5c5c5") + "\n"); writeFileSync(join(images, "icon-mono-light.svg"), mono("#424242") + "\n");
  png(icon(256), 256, 256, "icon.png");
  png(banner(LOOK.light), 1280, 430, "banner-light.png"); png(banner(LOOK.dark), 1280, 430, "banner-dark.png");
  png(social(LOOK.light), 1280, 640, "social-preview.png");
} finally { rmSync(work, { recursive: true, force: true }); }
