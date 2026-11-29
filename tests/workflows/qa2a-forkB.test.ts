import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";
import type { GraphStore } from "../../src/graph/store.js";

/** QA pass 2a (fork B): regressions found on OpenBot (Android Java + aiohttp policy server) and Tandoor (Django + Vue). */

function bridges(store: GraphStore): string[] {
  const rows = store.db.prepare(`SELECT e.confidence c, s.path sp, s.qualified_name s, t.path tp, t.qualified_name t, e.raw_target raw FROM edges e
    JOIN nodes s ON s.id = e.source_id LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'bridges_to'`).all() as { c: string; sp: string; s: string; tp: string | null; t: string | null; raw: string }[];
  return rows.map((r) => `${r.sp}:${r.s} -> ${r.t ? `${r.tp}:${r.t}` : "?"} [${r.raw}] ${r.c}`).sort();
}

describe("qa2a-forkB: a source package named `env` is own code; a virtualenv named `env` is still a wall", () => {
  it("indexes org/demo/env/*.java and links the call into it; walls env/ only through its pyvenv.cfg", async () => {
    const { store } = await indexFixture("f75_env_package");
    try {
      expect(store.findNodes({ path: "app/src/main/java/org/demo/env/Config.java" }).map((n) => n.kind)).toContain("file");
      const call = store.db.prepare(`SELECT e.confidence c FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
        WHERE e.kind = 'calls' AND s.qualified_name = 'Screen.connect' AND t.qualified_name = 'Config.serverUrl'`).all() as { c: string }[];
      expect(call.length).toBe(1);
      expect(store.findNodes({ path: "env/lib/python3.12/site-packages/pkg/__init__.py" })).toEqual([]);
      expect(store.db.prepare("SELECT count(*) c FROM nodes WHERE kind = 'library_wall' AND path = 'env'").get()).toEqual({ c: 1 });
    } finally { store.close(); }
  });
});

describe("qa2a-forkB: aiohttp routes", () => {
  it("reads add_get/add_post paths and add_route(method, path, handler), attributed to the handler", async () => {
    const { store } = await indexFixture("f76_aiohttp");
    try {
      expect(bridges(store)).toEqual([
        "tools/client.py:list_models -> server/api.py:handle_models [/models] probable",
        "tools/client.py:push -> server/api.py:handle_upload [/upload] probable",
        "tools/client.py:socket -> server/api.py:handle_ws [/ws] probable", // add_route("*", ...): any method
      ]);
    } finally { store.close(); }
  });
});

describe("qa2a-forkB: source languages with no adapter are named in the coverage report", () => {
  it("lists vue and swift instead of filing them as 'unknown'", async () => {
    const os = await import("node:os"); const fs = await import("node:fs/promises"); const path = await import("node:path");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qa2a-vue-"));
    await fs.writeFile(path.join(dir, "App.vue"), "<template><div/></template>\n<script setup lang=\"ts\">\nfetch('/api/x')\n</script>\n");
    await fs.writeFile(path.join(dir, "View.swift"), "import UIKit\nclass View {}\n");
    await fs.writeFile(path.join(dir, "notes.m"), "x = 1;\n"); // Objective-C or MATLAB: not claimed
    const { store, report } = await indexFixture("x", { root: dir });
    try {
      expect(report.coverage.limitations.join(" ")).toMatch(/no adapter yet for: .*(swift.*vue|vue.*swift)/);
      expect(report.coverage.status).toBe("partial");
      expect(store.findNodes({ path: "notes.m" })[0]?.language).toBe("unknown");
    } finally { store.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });
});

describe("qa2a-forkB: fetch method from the options object", () => {
  it("fetch(url, { method: 'POST' }) with the URL in a constant is a POST, not a GET", async () => {
    const { store } = await indexFixture("f77_fetch_method");
    try {
      expect(bridges(store)).toEqual([
        "web/client.js:load -> api/server.js:listItems [/api/items] probable",
        "web/client.js:loadWithOptions -> api/server.js:listItems [/api/items] probable", // options without `method`: GET
        "web/client.js:save -> api/server.js:createItem [/api/items] probable",           // was attributed to listItems (GET)
      ]);
    } finally { store.close(); }
  });
});

describe("qa2a-forkB: a field inherited from a project base class keeps its declared type (Android fragments)", () => {
  it("vehicle.getDriveMode() in a grandchild class resolves through ControlsFragment's `protected Vehicle vehicle`", async () => {
    const { store } = await indexFixture("f78_inherited_field");
    try {
      const rows = store.db.prepare(`SELECT s.qualified_name s, e.raw_target raw, e.confidence c, t.path tp FROM edges e JOIN nodes s ON s.id = e.source_id
        LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'calls' AND e.raw_target LIKE '%.getDriveMode' ORDER BY s.qualified_name`).all() as { s: string; raw: string; c: string; tp: string | null }[];
      expect(rows.map((r) => `${r.s} ${r.raw} ${r.c} ${r.tp ?? "?"}`)).toEqual([
        "ControlsFragment.mode vehicle.getDriveMode probable src/main/java/org/demo/vehicle/Vehicle.java",
        "FreeRoamFragment.shadowed vehicle.getDriveMode probable src/main/java/org/demo/vehicle/Sonar.java",  // the parameter wins
        "FreeRoamFragment.toggle vehicle.getDriveMode probable src/main/java/org/demo/vehicle/Vehicle.java",  // was unknown
        "FreeRoamFragment.unknownField gamepad.getDriveMode unknown ?",                                         // no such field anywhere
      ]);
    } finally { store.close(); }
  });
});
