import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";

/** QA pass 2a: C++/Arduino regressions found on linorobot2_hardware firmware. */

describe("qa2a: Arduino globals built from macros (C++ most vexing parse)", () => {
  it("reads `T obj(MACRO_A, MACRO_B);` used as `obj.m()` as a global of type T, and leaves real prototypes alone", async () => {
    const { store } = await indexFixture("f79_arduino_globals");
    try {
      const globals = (store.db.prepare("SELECT qualified_name q FROM nodes WHERE kind = 'global' AND path = 'src/main.ino' ORDER BY q").all() as { q: string }[]).map((r) => r.q);
      expect(globals).toEqual(["kinematics", "qual"]);
      const calls = store.db.prepare(`SELECT s.qualified_name s, t.qualified_name t, t.path tp, e.confidence c, e.raw_target raw, json_extract(e.meta, '$.form') form FROM edges e
        JOIN nodes s ON s.id = e.source_id LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'calls' AND e.path = 'src/main.ino' ORDER BY e.start_line, t.path`).all() as { s: string; t: string | null; tp: string | null; c: string; raw: string; form: string | null }[];
      const getRpm = calls.filter((c) => c.raw.endsWith("getRPM"));
      expect(getRpm.every((c) => c.c === "probable" && c.t === "Kinematics.getRPM")).toBe(true);
      expect(getRpm.map((c) => c.raw)).toEqual(["kinematics.getRPM", "qual.getRPM"]); // was unknown ("'kinematics::getRPM' is not defined")
      // the declarations construct their objects
      expect(calls.some((c) => c.form === "construct" && c.t === "Kinematics")).toBe(true);
      // a prototype with unnamed parameters is still a function declaration
      expect(store.db.prepare("SELECT count(*) c FROM nodes WHERE qualified_name = 'never_used' AND kind = 'global'").get()).toEqual({ c: 0 });
    } finally { store.close(); }
  });
});

describe("qa2a: #include with directories never resolves on the file name alone (turtlebot3_node)", () => {
  it("leaves <sensor_msgs/msg/battery_state.hpp> external although a project header is also called battery_state.hpp", async () => {
    const { store } = await indexFixture("f79c_include_dirs");
    try {
      const inc = (store.db.prepare(`SELECT s.path sp, t.path tp, e.confidence c FROM edges e JOIN nodes s ON s.id = e.source_id LEFT JOIN nodes t ON t.id = e.target_id
        WHERE e.kind IN ('imports', 'uses_library') ORDER BY sp, tp`).all() as { sp: string; tp: string | null; c: string }[]).map((r) => `${r.sp} -> ${r.tp} ${r.c}`);
      // was: "include/robot_node/robot.hpp -> include/robot_node/sensors/battery_state.hpp certain" (same file name, other directories)
      expect(inc.filter((x) => x.startsWith("include/robot_node/robot.hpp -> include/"))).toEqual([]);
      // a directory-qualified include whose path suffix matches one project file still resolves (no -I flags are known)
      expect(inc).toContain("src/node.cpp -> lib/util/clamp.h certain");
      expect(inc).toContain("src/node.cpp -> include/robot_node/sensors/battery_state.hpp certain");
    } finally { store.close(); }
  });
});
