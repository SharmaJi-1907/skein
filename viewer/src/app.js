// Entry point: the guide is the first screen; the expert graph (main.js) starts only when it is asked for, because it
// lays out the whole project. Links that name an expert screen open it directly.
import { hostScope, onHost, postReady } from "./api.js";
import { startGuide, openGuide, leaveGuide } from "./guide.js";

const q = new URLSearchParams(location.search);
const EXPERT = ["scope", "file", "folder", "node", "impact", "deps", "entry", "inspect", "search", "sheet", "filters", "tab", "hover", "links", "mode", "colour", "unit", "inside"];
let expert = null;
const show = (name) => { document.body.classList.toggle("in-guide", name === "guide"); document.getElementById("guide").hidden = name !== "guide"; hostScope(name); };

async function openExpert(o = {}) {
  leaveGuide(); show("expert"); expert ??= import("./main.js"); await expert;
  const b = document.getElementById("guide-btn"); b.hidden = false; b.onclick = toGuide; if (o.unit) window.__skein.openUnit(o.unit);
}
async function toGuide(first) { show("guide"); if (!window.__guide) startGuide({ expert: openExpert }); await openGuide(first instanceof Event ? { quiet: true } : first); }
window.__skeinExpert = openExpert; // for headless checks

// asked for by the editor whatever is on screen
hostScope("*");
onHost("explain", async (m) => { if (typeof m.path !== "string") return; await toGuide({ quiet: true }); await window.__guide.find(`at:${m.path}:${Number(m.line) || 0}`); });
onHost("changes", async () => { await toGuide({ quiet: true }); await window.__guide.showChanges(); });
onHost("expert", () => openExpert());

if (q.get("view") === "expert" || (q.get("view") !== "guide" && EXPERT.some((k) => q.has(k)))) openExpert();
else { toGuide({ show: q.get("show"), changes: q.get("changes") === "1", quiet: q.get("tour") === "0" }); postReady(); }
