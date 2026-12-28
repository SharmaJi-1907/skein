import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { guide, type GuideMap } from "../../src/application/guide.js";
import { changesSinceReview } from "../../src/application/changes.js";
import { indexWorkspace } from "../../src/application/index.js";
import { namedFiles } from "../../src/bridges/names.js";
import { rosLinks, rosParameters } from "../../src/bridges/ros.js";
import { tidyDefines } from "../../src/domain/defines.js";
import { builtFolder } from "../../src/domain/classify.js";
import { GraphStore } from "../../src/graph/store.js";
import { walkWorkspace } from "../../src/intake/walk.js";
// @ts-expect-error plain JS module of the viewer
import { withoutLibraries } from "../../viewer/src/town-plan.js";

async function project(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-mine-")); const root = path.join(dir, "p");
  for (const [p, t] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true }); await fs.writeFile(path.join(root, p), t); }
  return root;
}
const read = async (root: string) => { const indexFile = path.join(root, "..", "index.db"); await indexWorkspace(root, { indexFile }); return GraphStore.open(indexFile); };
const named = (texts: Record<string, string>) => namedFiles(new Map(Object.entries(texts))).map((l) => `${l.from}:${l.line} ${l.how} ${l.to[0]!.file}${l.to[0]!.func ? "#" + l.to[0]!.func : ""}`);
const bridges = (s: GraphStore) => (s.db.prepare("SELECT a.path f, b.path t, e.confidence c FROM edges e JOIN nodes a ON a.id = e.source_id JOIN nodes b ON b.id = e.target_id WHERE e.kind = 'bridges_to' ORDER BY 1, 2").all() as { f: string; t: string; c: string }[]).map((r) => `${r.f} -> ${r.t} ${r.c}`);

const NODE = (topic: string, how: "publisher" | "subscription") => `import rclpy\nfrom rclpy.node import Node\n\nclass N(Node):\n    def __init__(self):\n        super().__init__('n')\n        self.x = self.create_${how}(String, ${topic}${how === "publisher" ? ", 10)" : ", self.cb, 10)"}\n    def cb(self, m):\n        pass\n\ndef main():\n    N()\n`;
const ROS: Record<string, string> = {
  "src/brain/package.xml": "<package><name>brain</name></package>", "src/brain/setup.py": "setup(name='brain', entry_points={'console_scripts': [\n  'follow = brain.follow:main',\n]})\n",
  "src/brain/brain/__init__.py": "", "src/brain/brain/follow.py": NODE("'/cmd_vel'", "publisher"), "src/brain/config/params.yaml": "a: 1\n",
  "src/brain/launch/all.launch.py": "from launch_ros.actions import Node\nimport os\n# os.path.join('config', 'old.yaml')\ndef generate_launch_description():\n    p = os.path.join(get_package_share_directory('brain'), 'config', 'params.yaml')\n    b = os.path.join(get_package_share_directory('base'), 'launch', 'base.launch.py')\n    return [Node(package='brain', executable='follow', parameters=[p]), IncludeLaunchDescription(b)]\n",
  "src/base/package.xml": "<package><name>base</name></package>", "src/base/CMakeLists.txt": "project(base)\nadd_executable(${PROJECT_NAME}_node src/base.cpp)\ninstall(PROGRAMS\n  base/drive.py\n  RENAME drive\n  DESTINATION lib/${PROJECT_NAME})\n",
  "src/base/src/base.cpp": "#include <rclcpp/rclcpp.hpp>\nint main() { return 0; }\n", "src/base/base/drive.py": NODE("'cmd_vel'", "subscription"),
  "src/base/launch/base.launch.py": "def generate_launch_description():\n    return [Node(package='base', executable='base_node'), Node(package='base', executable='drive'), Node(package='rviz2', executable='rviz2')]\n",
};

describe("only the person's own code", () => {
  it("leaves out what a build wrote, whatever the folder is called, and keeps a folder that only shares the name", async () => {
    const root = await project({ ...ROS, "install/.colcon_install_layout": "isolated", "install/COLCON_IGNORE": "", "install/_local_setup_util_sh.py": "x = 1\n", "install/brain/share/brain/launch/all.launch.py": ROS["src/brain/launch/all.launch.py"]!, "install/brain/share/brain/package.xml": ROS["src/brain/package.xml"]!,
      "build_arm/CMakeCache.txt": "", "build_arm/gen.c": "int g(void) { return 1; }\n", "my_python/pyvenv.cfg": "", "my_python/lib/x.py": "x = 1\n", "app.egg-info/x.py": "x = 1\n", "src/install/steps.py": "def go():\n    pass\n", "src/quiet/COLCON_IGNORE": "", "src/quiet/mine.py": "def m():\n    pass\n" });
    const w = await walkWorkspace(root); const files = w.files.map((f) => f.relPath);
    expect(files.filter((f) => !f.startsWith("src/"))).toEqual([]); expect(files).toContain("src/install/steps.py"); expect(files).toContain("src/quiet/mine.py");
    expect(w.noise.find((n) => n.relPath === "install")?.reason).toMatch(/ROS/); expect(w.walls.map((x) => x.relPath)).toEqual(["my_python"]);
    // CMake run inside the source folder leaves its cache beside the project's own CMakeLists.txt
    const has = (...xs: string[]) => (x: string) => xs.includes(x); expect(builtFolder("fw", has("CMakeCache.txt", "CMakeLists.txt"))).toBeNull(); expect(builtFolder("fw", has("CMakeCache.txt"))).toMatch(/CMake/); expect(builtFolder("Library", has("books.py"))).toBeNull();
  });
  it("a folder that is left out from now on is not listed as removed code", async () => {
    const root = await project({ "a.py": "def a():\n    pass\n", "out_arm/b.py": "def b():\n    pass\n", "gone.py": "x = 1\n" }); let s = await read(root); expect(s.fileNode("out_arm/b.py")).toBeTruthy(); s.close();
    await fs.writeFile(path.join(root, "out_arm", "CMakeCache.txt"), ""); await fs.rm(path.join(root, "gone.py")); s = await read(root);
    try { expect(s.fileNode("out_arm/b.py")).toBeNull(); expect(changesSinceReview(s).files.map((f) => `${f.path} ${f.change}`)).toEqual(["gone.py removed"]); } finally { s.close(); }
  });
  it("the picture without libraries keeps every other part and link", () => {
    const n = (ref: string, place: string) => ({ ref, place }); const map = { at: "", select: "lib:x", nodes: [n("f:a", "inner"), n("f:b", "after"), n("lib:x", "library"), n("more:library", "library")], links: [{ from: "f:a", to: "f:b" }, { from: "f:a", to: "lib:x" }, { from: "f:b", to: "more:library" }] };
    const m = withoutLibraries(map); expect(m.nodes.map((x: { ref: string }) => x.ref)).toEqual(["f:a", "f:b"]); expect(m.links).toEqual([{ from: "f:a", to: "f:b" }]); expect(m.select).toBeNull(); expect(map.nodes.length).toBe(4);
  });
});

describe("links that no import shows", () => {
  it("ROS: a launch file leads to its programs, settings and other launch files; one topic written two ways is one topic", async () => {
    const s = await read(await project(ROS));
    try {
      expect(bridges(s)).toEqual([
        "src/base/base/drive.py -> src/brain/brain/follow.py probable", // subscribes cmd_vel, published as /cmd_vel
        "src/base/launch/base.launch.py -> src/base/base/drive.py probable", "src/base/launch/base.launch.py -> src/base/src/base.cpp probable",
        "src/brain/launch/all.launch.py -> src/base/launch/base.launch.py probable", "src/brain/launch/all.launch.py -> src/brain/brain/follow.py probable", "src/brain/launch/all.launch.py -> src/brain/config/params.yaml probable",
        "src/brain/setup.py -> src/brain/brain/follow.py probable",
      ]);
      const m = guide(s, new Set(["python", "cpp"]), { ask: "map", ref: "" }) as GuideMap; expect(m.links.length).toBeGreaterThan(0); expect(m.links.filter((l) => !l.to.startsWith("lib:")).every((l) => !l.sure)).toBe(true); // a guess is drawn as one, also between folders
    } finally { s.close(); }
  });
  it("ROS: two files of one name are told apart by the folder, or reported and not guessed", () => {
    const t = (body: string) => new Map(Object.entries({ "p/package.xml": "<name>p</name>", "p/a/x.yaml": "", "p/b/x.yaml": "", "p/launch/r.launch.py": body, "p/m.xacro": "<!-- <include filename=\"$(find p)/a/x.yaml\"/> -->\n<i filename=\"$(find other)/a/x.yaml\"/>" }));
    const got = (body: string) => rosLinks(t(body)).map((l) => l.to.map((x) => x.file)); expect(got("os.path.join(d, 'b', 'x.yaml')")).toEqual([["p/b/x.yaml"]]); expect(got("'x.yaml'")).toEqual([["p/a/x.yaml", "p/b/x.yaml"]]);
  });
  it("ROS: a topic name that comes from a parameter uses its default, and only when there is one answer", () => {
    const p = rosParameters("n.py", "self.declare_parameter('scan', '/scan')\nself.declare_parameter(\n  'out', 'cmd')\na = self.get_parameter('scan').value\nself.b = self.get_parameter('out').value\nc = self.get_parameter('scan').value\nc = 'other'\nd = self.get_parameter('nope').value\n");
    expect([p("a")?.value, p("self.b")?.value, p("c"), p("d"), p("e")]).toEqual(["/scan", "cmd", null, null, null]);
    const c = rosParameters("n.cpp", "this->declare_parameter<std::string>(\"t\", \"/odom\");\nstd::string t = this->get_parameter(\"t\").as_string();\nnh.param<std::string>(\"u\", u_, \"/imu\");\n"); expect([c("t")?.value, c("u_")?.value]).toEqual(["/odom", "/imu"]);
  });
  it("any project: manifests, containers, web pages, shell and CI files lead to the files they start or load", () => {
    expect(named({ "web/package.json": '{\n "name": "w",\n "bin": "./cli.js",\n "main": "dist/no.js",\n "scripts": {\n  "dev": "tsx watch src/main.ts --port 3",\n  "x": "eslint src"\n }\n}', "web/cli.js": "", "web/src/main.ts": "" })).toEqual(["web/package.json:3 starts web/cli.js", "web/package.json:6 starts web/src/main.ts"]);
    expect(named({ "pyproject.toml": '[project]\nname = "a"\n[project.scripts]\nrun = "app.cli:main"\n[tool.x]\ny = "app.other:main"\n', "src/app/cli.py": "", "src/app/other.py": "" })).toEqual(["pyproject.toml:4 starts src/app/cli.py#main"]);
    expect(named({ "api/Dockerfile": 'FROM python\n# CMD ["python", "old.py"]\nCOPY a.py .\nCMD ["python", "-m", "svc.main"]\n', "api/svc/main.py": "", "api/a.py": "", "api/old.py": "", "docker-compose.yml": "services:\n  api:\n    build: ./api\n    command: uvicorn api.svc.main:app --port 1\n" })).toEqual(["api/Dockerfile:4 starts api/svc/main.py", "docker-compose.yml:3 starts api/Dockerfile", "docker-compose.yml:4 starts api/svc/main.py#app"]);
    expect(named({ "index.html": '<link rel="x" href="css/a.css?v=1">\n<script type="module" src="/src/main.js"></script>\n<script src="https://cdn.example/x.js"></script>\n<script src="gone.js"></script>', "css/a.css": "", "src/main.js": "", "x.js": "" })).toEqual(["index.html:1 uses css/a.css", "index.html:2 uses src/main.js"]);
    expect(named({ ".github/workflows/ci.yml": "jobs:\n  t:\n    steps:\n      - run: node scripts/check.mjs\n", "scripts/check.mjs": "", "Makefile": "run:\n\tpython3 -u tools/go.py\n\techo ../../../etc/passwd.py\n", "tools/go.py": "", "scripts/all.sh": "#!/bin/sh\nnode ../../../outside.js\nnode check.mjs\n" })).toEqual([".github/workflows/ci.yml:4 starts scripts/check.mjs", "Makefile:2 starts tools/go.py", "scripts/all.sh:3 starts scripts/check.mjs"]);
  });
  it("C and C++: a blank after `#define NAME` does not swallow the next line", async () => {
    const files: Record<string, string> = { "b.h": "int q(void);\n" }; const forms: Record<string, string> = { space: "#define A \n", tab: "#define A\t\r\n", call: "#define F(x) \n", plain: "#define A\n", value: "#define A 1 \n" };
    for (const [k, d] of Object.entries(forms)) for (const e of ["c", "cpp"]) files[`${k}.${e}`] = `${d}#include "b.h"\n${d.replace(/A|F/, "Z")}int f_${k}(void) { return 1; }\n`;
    const s = await read(await project(files));
    try {
      for (const f of Object.keys(files)) if (f !== "b.h") { expect(s.db.prepare("SELECT t.path p FROM edges e JOIN nodes t ON t.id = e.target_id JOIN nodes a ON a.id = e.source_id WHERE e.kind = 'imports' AND a.path = ?").all(f).map((r) => r.p), f).toEqual(["b.h"]); expect(s.nodesInFile(f).find((n) => n.name === `f_${f.split(".")[0]}`)?.anchor?.startLine, f).toBe(4); }
    } finally { s.close(); }
  });
  it("stays fast on hostile text", () => {
    const at = performance.now(); const n = 200_000;
    for (const bad of ["a/".repeat(n / 2), "node ".repeat(n / 5), "<script ".repeat(n / 8), "<!--".repeat(n / 4), "'" + "x.".repeat(n / 2), "get_parameter(".repeat(n / 14), "install(".repeat(n / 8), "$(find ".repeat(n / 7), "['".repeat(n / 2), "#define a" + " ".repeat(n) + "b", "#define a(".repeat(n / 10)]) {
      tidyDefines(bad);
      namedFiles(new Map([["a.html", bad], ["Dockerfile", bad], ["Makefile", bad], ["setup.py", "console_scripts" + bad], ["pyproject.toml", "[project.scripts]\n" + bad], ["package.json", JSON.stringify({ scripts: { a: bad } })]]));
      rosLinks(new Map([["p/package.xml", "<name>p</name>"], ["p/CMakeLists.txt", bad], ["p/r.launch.py", "Node(package='p', executable='q')" + bad], ["p/r.launch", "<launch>" + bad], ["p/r.xacro", bad]])); rosParameters("a.py", bad + "\nget_parameter");
    }
    expect(performance.now() - at).toBeLessThan(6000);
  }, 60_000);
});
