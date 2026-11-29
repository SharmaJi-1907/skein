import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";
import type { GraphStore } from "../../src/graph/store.js";

/** QA pass 2a: bridge regressions found on real multi-language repositories (linorobot2 + linorobot2_hardware + turtlebot3). */

function bridges(store: GraphStore): string[] {
  const rows = store.db.prepare(`SELECT e.confidence c, s.path sp, s.qualified_name s, t.path tp, t.qualified_name t, e.raw_target raw FROM edges e
    JOIN nodes s ON s.id = e.source_id LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'bridges_to'`).all() as { c: string; sp: string; s: string; tp: string | null; t: string | null; raw: string }[];
  return rows.map((r) => `${r.sp}:${r.s} -> ${r.t ? `${r.tp}:${r.t}` : "?"} [${r.raw}] ${r.c}`).sort();
}

describe("qa2a: micro-ROS firmware (rclc) ↔ rclpy nodes", () => {
  it("reads the rclc topic from the fourth argument (C and C++), and attributes a multi-line rclpy subscription to its callback", async () => {
    const { store } = await indexFixture("f70_microros");
    try {
      expect(bridges(store)).toEqual([
        "fw/src/main.cpp:setup_ros -> ros/teleop.py:Teleop.__init__ [cmd_vel] probable",           // firmware subscribes, the node publishes
        "ros/teleop.py:Teleop.on_battery -> fw_c/node.c:init_battery [battery] probable",           // C (deep adapter), topic on the 5th line of the call
        "ros/teleop.py:Teleop.on_odom -> fw/src/main.cpp:setup_ros [odom/unfiltered] probable",    // callback named on its own line
      ]);
      // `TOPIC_PREFIX "imu/data"`: a macro that a build flag may redefine, concatenated with a literal: listed, never matched
      const dyn = store.listFacts("dynamic_identifiers").map((f) => `${f.path}:${f.line}`);
      expect(dyn).toEqual(["fw/src/main.cpp:19"]);
    } finally { store.close(); }
  });
});
